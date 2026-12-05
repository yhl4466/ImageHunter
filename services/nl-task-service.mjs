import { IntentService } from '../ai/intent.mjs'
import { expandQueries, buildMatchTerms } from '../ai/expand.mjs'
import { rerankCandidates, applyRerank } from '../ai/rerank.mjs'
import { runSearchAgent, AGENT_DEFAULTS } from '../ai/search-agent.mjs'
import { AIRunStore } from '../storage/ai-runs.mjs'
import { webSearchOne, webProviderIds } from '../search/web-search.mjs'
import { searchOne, ENGINES } from '../engines.mjs'
import { parseHtml } from '../core/parser.mjs'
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
  const admitted = discovery.accepted || discovery.sources || []
  for (const s of admitted) {
    const d = s.domain
    const score = Math.max(domainScores[d] || 0, Number(s.relevance != null ? s.relevance * 0.9 : s.score) || 0)
    domainScores[d] = normalizeDomainScore(score)
  }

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
    this.providers = o.providers || null
    this.discoveries = o.discoveries || new DiscoveryStore(o.db)
    this.aiRuns = o.aiRuns || new AIRunStore(o.db)
    this.agentRunner = o.agentRunner || runSearchAgent
    this.agentTools = o.agentTools || null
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
    const queryList = expandQueries(intent, { maxQueries: o.maxQueries || 5, rawPrompt: prompt })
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
    const aiIntent = Object.assign({}, parsed.intent)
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
    // 条件优先级:人工修改 > AI 解析 > 默认;四份都留档,便于诊断
    const conditions = {
      original: String(prompt).slice(0, 2000),
      ai: aiIntent,
      manual: o.intent || null,
      effective: intent,
      priority: 'manual > ai > default',
    }

    // 关键顺序:先应用人工修改并重算匹配词,再基于最终条件重建查询(不能用修改前生成的列表)
    const queries = expandQueries(intent, { maxQueries: o.maxQueries || 6, rawPrompt: prompt })
    const ctx = this.ctxProvider()
    // 3.3:AI 主导多轮搜索;失败/未配置时退回规则来源发现
    const agentBudgets = this._agentBudgets(o.agent)
    const agentWanted = o.agent !== false && o.useAI !== false && !!(this.providers && this.providers.status().configured) && !this.searchFn
    let discovery = null
    let agentInfo = null
    if (agentWanted) {
      const pv = this.providers.status().defaultProvider
      const runId = this.aiRuns.create({ mode: 'agent', providerId: pv && pv.id, model: pv && pv.model })
      const t0 = Date.now()
      try {
        const res = await this.agentRunner({
          providers: this.providers, prompt, conditions, intent, budgets: agentBudgets,
          events: this.events, taskId: null, trace: { store: this.aiRuns, runId },
          tools: this.agentTools || this._agentTools(ctx),
        })
        this.aiRuns.finish(runId, {
          status: res.status === 'done' ? (res.accepted.length ? 'done' : 'no-sources') : res.status,
          rounds: res.rounds, searches: res.searches, inspects: res.inspects,
          promptTokens: res.usage.promptTokens, completionTokens: res.usage.completionTokens,
          summary: res.summary, limitations: res.limitations, error: res.error,
        })
        agentInfo = {
          enabled: true, runId, status: res.status, rounds: res.rounds, searches: res.searches, inspects: res.inspects,
          usage: res.usage, summary: res.summary, limitations: res.limitations, mode: res.mode,
          accepted: res.accepted.length, pending: res.pending.length, rejected: res.rejected.length,
          candidates: res.candidates.length, elapsedMs: Date.now() - t0,
        }
        if (res.accepted.length || res.pending.length) discovery = this._discoveryFromAgent(res, intent)
      } catch (err) {
        this.aiRuns.finish(runId, { status: 'error', error: String(err.message || err).slice(0, 400), rounds: 0 })
        agentInfo = { enabled: true, runId, status: 'error', error: String(err.message || err).slice(0, 300) }
      }
    }
    if (!discovery) {
      discovery = await this.finder(intent, queries, {
        engines: Array.isArray(o.engines) && o.engines.length ? o.engines : this.enginesProvider(),
        perQuery: clamp(o.perQuery, 3, 30, 10),
        maxQueries: 4,
        maxSeeds: clamp(o.maxSeeds, 1, 20, 8),
        ctx,
        searchFn: this.searchFn || undefined,
      })
      if (agentInfo) agentInfo.fallback = true
    }
    const execQueries = (discovery.queryDetails && discovery.queryDetails.length) ? discovery.queryDetails : queries

    // 文本型 AI 二次排序:只对规则接受的候选做重排,失败保留规则结果
    let rerank = { applied: false }
    if (this.providers && this.providers.status().configured) {
      try {
        const rr = await rerankCandidates({ providers: this.providers, intent, conditions, candidates: discovery.candidates })
        if (rr.applied) {
          applyRerank(discovery, rr.items, intent)
          rerank = { applied: true, provider: rr.provider, count: rr.items.length, fromCache: !!rr.fromCache }
        } else {
          rerank = { applied: false, error: rr.error }
        }
      } catch (err) {
        rerank = { applied: false, error: String(err.message || err) }
      }
    }

    if (!discovery.seeds.length) {
      const err = Object.assign(new Error('没有发现可用来源:候选网页都没有通过准入审查,不做凑数。可放宽条件、换关键词或改用手动 URL 采集'), { statusCode: 422 })
      err.details = {
        queries: execQueries,
        candidates: (discovery.candidates || []).length,
        accepted: discovery.seeds.length,
        pending: (discovery.pending || []).length,
        rejected: (discovery.rejected || []).length,
        errors: discovery.errors,
      }
      throw err
    }

    const config = buildCrawlConfig(intent, discovery, o)
    config.conditions = conditions
    config.queries = execQueries
    if (agentInfo) config.agent = agentInfo
    config.rerank = rerank
    config.pendingCandidates = (discovery.pending || []).slice(0, 20)
    const task = this.tasks.createTask({
      name: '智能采集:' + (intent.subject || String(prompt).slice(0, 18)),
      mode: 'auto',
      config,
      prompt: String(prompt).slice(0, 2000),
      intent: Object.assign({}, intent, { relevanceThreshold: config.relevanceThreshold }),
    })

    if (agentInfo && agentInfo.runId) { try { this.aiRuns.linkTask(agentInfo.runId, task.id) } catch { /* ignore */ } }
    const allCandidates = discovery.candidates || []
    for (const c of allCandidates.slice(0, 80)) {
      try {
        this.discoveries.add({
          taskId: task.id, prompt: String(prompt).slice(0, 500), domain: c.domain,
          url: c.url, kind: 'search', score: c.relevance, reason: { reasons: c.reasons },
          engine: c.engine, query: c.query, rank: c.rank, title: c.title, snippet: c.snippet,
          status: c.status, relevance: c.relevance,
        })
      } catch { /* 来源记录失败不影响任务 */ }
    }

    this._emit('source:discovered', {
      taskId: task.id, queries: discovery.queries,
      sources: (discovery.accepted || []).slice(0, 10),
      seeds: discovery.seeds.length, results: discovery.results,
      admitted: discovery.seeds.length,
      pending: (discovery.pending || []).length,
      rejected: (discovery.rejected || []).length,
    })
    this._emit('nl:task-created', { taskId: task.id, intent, source: parsed.meta.source })

    if (autoStart !== false) this.tasks.start(task.id).catch(() => {})
    return {
      task: this.tasks.getTask(task.id),
      intent,
      queries: execQueries,
      conditions,
      rerank,
      discovery: {
        queries: discovery.queries,
        engines: discovery.engines,
        results: discovery.results,
        candidates: allCandidates.length,
        accepted: (discovery.accepted || []).length,
        pending: (discovery.pending || []).length,
        rejected: (discovery.rejected || []).length,
        sources: (discovery.accepted || []).slice(0, 10),
        pendingItems: (discovery.pending || []).slice(0, 10),
        rejectedItems: (discovery.rejected || []).slice(0, 10),
        seeds: discovery.seeds,
        errors: discovery.errors,
      },
      meta: parsed.meta,
      aiAvailable: parsed.aiAvailable,
    }
  }

  _agentBudgets(raw) {
    const o = raw && typeof raw === 'object' ? raw : {}
    const num = (v, min, max, def) => {
      const n = Number(v)
      if (!Number.isFinite(n)) return def
      return Math.max(min, Math.min(max, n))
    }
    return {
      maxRounds: num(o.maxRounds, 1, 8, AGENT_DEFAULTS.maxRounds),
      maxSearches: num(o.maxSearches, 1, 40, AGENT_DEFAULTS.maxSearches),
      maxInspects: num(o.maxInspects, 0, 20, AGENT_DEFAULTS.maxInspects),
      maxQueriesPerRound: num(o.maxQueriesPerRound, 1, 6, AGENT_DEFAULTS.maxQueriesPerRound),
      perSearch: num(o.perSearch, 3, 20, AGENT_DEFAULTS.perSearch),
      tokenBudget: num(o.tokenBudget, 5000, 500000, AGENT_DEFAULTS.tokenBudget),
      timeoutMs: num(o.timeoutMs, 30000, 600000, AGENT_DEFAULTS.timeoutMs),
      allowInspect: o.allowInspect !== false,
    }
  }

  _agentTools(ctx) {
    const self = this
    const imageEngines = this.enginesProvider().filter((id) => !!ENGINES[id])
    return {
      engines: { web: webProviderIds(), image: imageEngines },
      search: async (mode, engine, query, limit) => {
        if (mode === 'web') return webSearchOne(engine, query, limit, ctx)
        return searchOne(engine, query, limit, ctx)
      },
      inspect: async (url) => {
        try {
          if (self.tasks && self.tasks.robots) {
            const verdict = await self.tasks.robots.check(url)
            if (!verdict.allowed) return { ok: false, error: 'robots 限制: ' + String(verdict.reason || '').slice(0, 120) }
          }
          const res = await self.tasks.fetcher.fetch(url, {
            timeoutMs: 15000, maxBytes: 2 * 1024 * 1024, retries: 1,
            proxy: ctx.proxy || null, viaProxy: !!(ctx.proxy && ctx.useProxy),
          })
          if (!res.ok) return { ok: false, error: 'HTTP ' + res.status }
          const parsed = parseHtml(res.text, res.finalUrl)
          return {
            ok: true, title: parsed.title, description: parsed.description || '',
            text: String(parsed.text || '').slice(0, 2000),
            images: (parsed.images || []).length, links: (parsed.links || []).length,
          }
        } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 160) } }
      },
    }
  }

  _discoveryFromAgent(res, intent) {
    const mk = (x, status) => {
      const src = (x.sources && x.sources[0]) || {}
      return {
        url: x.url, domain: x.domain, title: x.title || '', snippet: x.snippet || '',
        status, relevance: status === 'accept' ? 0.65 : (status === 'pending' ? 0.3 : 0.05),
        reasons: [x.reason].filter(Boolean), engine: src.engine, query: src.query, rank: src.rank,
        evidence: x.evidence || [], sources: x.sources || [],
      }
    }
    const candidates = []
      .concat((res.accepted || []).map((x) => mk(x, 'accept')))
      .concat((res.pending || []).map((x) => mk(x, 'pending')))
      .concat((res.rejected || []).map((x) => mk(x, 'reject')))
    const seeds = (res.accepted || []).map((x) => ({
      url: x.url, domain: x.domain, score: 0.65, status: 'accept',
      provenance: {
        query: (x.sources && x.sources[0] && x.sources[0].query) || '',
        engine: (x.sources && x.sources[0] && x.sources[0].engine) || '',
        rank: (x.sources && x.sources[0] && x.sources[0].rank) || null,
        title: x.title, snippet: x.snippet, relevance: 0.65,
        reasons: [x.reason].filter(Boolean), sources: x.sources || [], decidedBy: 'ai-agent',
      },
    }))
    const queryDetails = (res.queries || []).map((q) => ({
      q: q.q, kind: 'agent', mode: q.mode, engines: q.engines, reason: q.reason,
      includesSubject: true, subject: intent.subject, createdAt: q.createdAt,
    }))
    return {
      queries: queryDetails.map((q) => q.q),
      queryDetails,
      engines: Array.from(new Set((res.queries || []).flatMap((q) => q.engines || []))),
      results: (res.candidates || []).length,
      candidates,
      seeds,
      pending: candidates.filter((c) => c.status === 'pending'),
      rejected: candidates.filter((c) => c.status === 'reject'),
      accepted: candidates.filter((c) => c.status === 'accept'),
      errors: [],
      agent: { runId: res.runId, status: res.status, summary: res.summary, limitations: res.limitations, usage: res.usage },
    }
  }

  sources(taskId) {
    return this.discoveries.listByTask(taskId)
  }

  /** 检索诊断:条件来源、查询、候选准入、访问状态、漏斗 */
  diagnostics(taskId) {
    const task = this.tasks.getTask(taskId)
    if (!task) return null
    const items = this.discoveries.listByTask(taskId)
    const cfg = task.config || {}
    const counts = {}
    for (const it of items) counts[it.status || 'unknown'] = (counts[it.status || 'unknown'] || 0) + 1
    const st = this.tasks.stats(taskId) || {}
    return {
      taskId,
      conditions: cfg.conditions || { original: task.prompt, ai: null, manual: null, effective: task.intent },
      queries: cfg.queries || [],
      candidates: items.slice(0, 120),
      counts,
      funnel: {
        candidates: items.length,
        accepted: counts.accept || 0,
        pending: counts.pending || 0,
        rejected: counts.reject || 0,
        rateLimited: counts['rate-limited'] || 0,
        restricted: counts.restricted || 0,
        unreachable: counts.unreachable || 0,
        seeds: (cfg.seedUrls || []).length,
        pagesFetched: (st.live || st.stored || {}).pagesFetched || 0,
        imagesStored: (st.assets || {}).total || 0,
      },
      agent: cfg.agent || null,
      aiRuns: this.aiRuns.byTask(taskId).map((r) => ({
        id: r.id, status: r.status, rounds: r.rounds, searches: r.searches, inspects: r.inspects,
        promptTokens: r.promptTokens, completionTokens: r.completionTokens, totalTokens: r.totalTokens,
        summary: r.summary, limitations: r.limitations, error: r.error, startedAt: r.startedAt, finishedAt: r.finishedAt,
      })),
      discoveryStats: this.discoveries.stats(taskId),
    }
  }
}
