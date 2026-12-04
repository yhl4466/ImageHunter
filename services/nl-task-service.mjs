import { IntentService } from '../ai/intent.mjs'
import { expandQueries, buildMatchTerms } from '../ai/expand.mjs'
import { findSources } from '../discovery/source-finder.mjs'
import { DiscoveryStore } from '../storage/discoveries.mjs'
import { normalizeUrl, hostOf } from '../core/url-utils.mjs'

/**
 * 自然语言任务编排:
 *   需求解析 → 查询扩展 → 来源发现 → 生成爬虫任务 → 评分/下载
 * 这是 3.0 的主链路,但所有实际抓取仍由 2.0 的爬虫内核完成。
 */

function clamp(n, lo, hi, def) {
  const v = Number(n)
  if (!Number.isFinite(v)) return def
  return Math.max(lo, Math.min(hi, v))
}

export function normalizeDomainScore(raw) {
  // 来源发现阶段的分数是开放式的,这里压到 0~1 供相关性评分使用
  return +Math.max(0.2, Math.min(1, 0.35 + Number(raw || 0) / 12)).toFixed(3)
}

export function buildCrawlConfig(intent, discovery, overrides) {
  const o = overrides || {}
  const seeds = (discovery.seeds || []).map((s) => s.url).filter(Boolean)
  const domains = Array.from(new Set((discovery.seeds || []).map((s) => s.domain || hostOf(s.url)).filter(Boolean)))
  const domainScores = {}
  for (const s of discovery.sources || []) domainScores[s.domain] = normalizeDomainScore(s.score)

  const target = clamp(intent.maxImages, 1, 500, 40)
  // 候选上限是安全阀,不是停止条件;有效结果数由 downloadLimit 控制
  const maxCandidates = clamp(o.maxCandidates || target * 10, 40, 5000, 400)
  // 图流社区站:只抓种子页,不递归(否则一个用户主页会灌进几百张无关图)
  const STREAM = /(^|\.)(flickr\.com|pinterest\.[a-z.]+|500px\.com|behance\.net|deviantart\.com|tumblr\.com|weheartit\.com)$/i
  const noRecurseDomains = Array.from(new Set(domains.filter((d) => STREAM.test(d))))
  return {
    seedUrls: seeds,
    allowedDomains: Array.isArray(o.allowedDomains) && o.allowedDomains.length ? o.allowedDomains : domains,
    allowSubdomains: true,
    maxDepth: clamp(o.maxDepth, 0, 5, 2),
    maxPages: clamp(o.maxPages, 5, 500, Math.min(200, 20 + target * 6)),
    maxImages: maxCandidates,
    maxCandidates,
    concurrency: clamp(o.concurrency, 1, 8, 4),
    perDomainConcurrency: 2,
    minIntervalMs: clamp(o.minIntervalMs, 0, 10000, 600),
    maxRetries: 2,
    pageTimeoutMs: 20000,
    respectRobots: true,
    autoDownload: o.autoDownload !== false,
    useSitemap: false,
    useProxy: !!o.useProxy,
    useBrowserFallback: o.useBrowserFallback !== false,
    maxBrowserRenders: clamp(o.maxBrowserRenders, 0, 200, 20),
    browserWaitMs: clamp(o.browserWaitMs, 500, 20000, 2500),
    domainFailureLimit: clamp(o.domainFailureLimit, 1, 10, 3),
    noRecurseDomains,
    keepFiltered: !!o.keepFiltered,
    pageRelevanceThreshold: clamp(o.pageRelevanceThreshold == null ? 0.12 : o.pageRelevanceThreshold, 0, 1, 0.12),
    minWidth: clamp(o.minWidth != null ? o.minWidth : intent.minWidth, 0, 8000, 0),
    minHeight: clamp(o.minHeight != null ? o.minHeight : intent.minHeight, 0, 8000, 0),
    formats: Array.isArray(o.formats) ? o.formats : (intent.formats || []),
    noAnimated: !!o.noAnimated,
    domainScores,
    // 用户说"要 N 张",下载队列就不要无限膨胀;超出部分只入库不下载
    downloadLimit: target,
    relevanceThreshold: clamp(o.relevanceThreshold != null ? o.relevanceThreshold : intent.relevanceThreshold, 0, 1, 0.35),
    intent: intent,
  }
}

export class NLTaskService {
  constructor(opts) {
    const o = opts || {}
    this.tasks = o.tasks
    this.db = o.db
    this.events = o.events || null
    this.discoveries = o.discoveries || new DiscoveryStore(o.db)
    this.intentService = o.intentService || new IntentService({ providers: o.providers, events: o.events })
    this.ctxProvider = o.ctxProvider || (() => ({}))
    this.searchFn = o.searchFn || null
    this.enginesProvider = o.enginesProvider || (() => ['bing', 'wikimedia', 'openverse'])
    this.finder = o.finder || findSources
    this.downloadLimit = o.downloadLimit || 60
  }

  _emit(type, data) {
    if (this.events) this.events.publish(type, data)
  }

  /** 只解析,不创建任务(用于前端预览) */
  async parse(prompt, opts) {
    const o = opts || {}
    const { intent, meta } = await this.intentService.parse(prompt, { useAI: o.useAI !== false })
    const queryList = expandQueries(intent, { maxQueries: o.maxQueries || 5 })
    // 多语言同义词进入评分词表,否则中文需求匹配不到英文页面
    Object.assign(intent, buildMatchTerms(intent))
    return { intent, queries: queryList, meta, aiAvailable: this.intentService.aiAvailable }
  }

  /**
   * 创建并(可选)启动采集任务。
   * 返回 {task, intent, queries, discovery, meta}
   */
  async create({ prompt, overrides, autoStart, useAI }) {
    const o = overrides || {}
    const parsed = await this.parse(prompt, { useAI })
    const intent = Object.assign({}, parsed.intent)
    // 前端允许在预览阶段修正理解结果
    if (o.intent && typeof o.intent === 'object') {
      const ov = o.intent
      if (ov.subject) intent.subject = String(ov.subject).slice(0, 80)
      if (Array.isArray(ov.keywords)) intent.keywords = ov.keywords.map((x) => String(x).slice(0, 40)).filter(Boolean).slice(0, 10)
      if (Array.isArray(ov.exclude)) intent.exclude = ov.exclude.map((x) => String(x).slice(0, 40)).filter(Boolean).slice(0, 12)
      if (ov.minWidth != null) intent.minWidth = clamp(ov.minWidth, 0, 8000, intent.minWidth)
      if (ov.minHeight != null) intent.minHeight = clamp(ov.minHeight, 0, 8000, intent.minHeight)
      if (Array.isArray(ov.formats)) intent.formats = ov.formats.map((f) => String(f).toUpperCase()).slice(0, 6)
      if (ov.relevanceThreshold != null) intent.relevanceThreshold = clamp(ov.relevanceThreshold, 0, 1, intent.relevanceThreshold)
      if (ov.styles && Array.isArray(ov.styles)) intent.styles = ov.styles.map((x) => String(x).slice(0, 30)).slice(0, 8)
      if (ov.mediaType) intent.mediaType = ['photo', 'illustration', 'wallpaper', 'icon', 'screenshot', 'any'].includes(ov.mediaType) ? ov.mediaType : intent.mediaType
      Object.assign(intent, buildMatchTerms(intent))
    }
    if (o.maxImages) intent.maxImages = clamp(o.maxImages, 1, 500, intent.maxImages)

    const ctx = this.ctxProvider()
    const discovery = await this.finder(intent, parsed.queries, {
      engines: Array.isArray(o.engines) && o.engines.length ? o.engines : this.enginesProvider(),
      perQuery: clamp(o.perQuery, 3, 30, 10),
      maxQueries: 4,
      maxSeeds: clamp(o.maxSeeds, 1, 20, 8),
      ctx,
      searchFn: this.searchFn || undefined,
    })

    if (!discovery.seeds.length) {
      const err = Object.assign(new Error('没有发现可用来源:搜索没有返回带来源页的结果,可稍后重试或改用手动 URL 采集'), { statusCode: 422 })
      err.details = { queries: parsed.queries, errors: discovery.errors }
      throw err
    }

    const config = buildCrawlConfig(intent, discovery, o)
    const task = this.tasks.createTask({
      name: '智能采集:' + (intent.subject || String(prompt).slice(0, 18)),
      mode: 'auto',
      config,
      prompt: String(prompt).slice(0, 2000),
      intent: Object.assign({}, intent, { relevanceThreshold: config.relevanceThreshold }),
    })

    for (const s of discovery.sources.slice(0, 20)) {
      try {
        this.discoveries.add({
          taskId: task.id, prompt: String(prompt).slice(0, 500), domain: s.domain,
          url: s.seeds[0] || null, kind: 'search', score: s.score, reason: s.reason,
        })
      } catch { /* 来源记录失败不影响任务 */ }
    }

    this._emit('source:discovered', {
      taskId: task.id, queries: discovery.queries, sources: discovery.sources.slice(0, 10),
      seeds: discovery.seeds.length, results: discovery.results,
    })
    this._emit('nl:task-created', { taskId: task.id, intent, source: parsed.meta.source })

    if (autoStart !== false) this.tasks.start(task.id).catch(() => {})
    return {
      task: this.tasks.getTask(task.id),
      intent,
      queries: parsed.queries,
      discovery: {
        queries: discovery.queries,
        engines: discovery.engines,
        results: discovery.results,
        sources: discovery.sources.slice(0, 10),
        seeds: discovery.seeds,
        errors: discovery.errors,
      },
      meta: parsed.meta,
      aiAvailable: parsed.aiAvailable,
    }
  }

  sources(taskId) {
    return this.discoveries.listByTask(taskId)
  }
}
