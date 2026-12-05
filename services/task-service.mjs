import crypto from 'node:crypto'
import { Crawler, DEFAULT_CRAWL_CONFIG } from '../core/crawler.mjs'
import { Frontier } from '../core/frontier.mjs'
import { Fetcher, DomainGate } from '../core/fetcher.mjs'
import { RobotsCache } from '../core/robots.mjs'
import { TASK_STATUS, TaskStore } from '../storage/tasks.mjs'
import { UrlStore } from '../storage/urls.mjs'
import { AssetStore } from '../storage/assets.mjs'
import { LogStore } from '../storage/logs.mjs'
import { SourceStore } from '../storage/sources.mjs'
import { normalizeUrl, hostOf, withinScope } from '../core/url-utils.mjs'
import { scoreAsset } from '../core/relevance.mjs'
import { TASK_STAGE, STAGE_STATUS, stageLabel, CRAWL_STAGES, TERMINAL_STAGES } from './task-stages.mjs'

/** 低置信 + 明显的站点装饰资源(头像/图标/logo/占位/字体)不进入待复核 */
export function isUiChromeAsset(asset) {
  const hay = [asset && asset.imageUrl, asset && asset.alt, asset && asset.imgTitle].join(' ').toLowerCase()
  return /(buddyicon|avatar|logo|sprite|placeholder|spacer|fontawesome|proxima-nova|\/ap\/build\/)/.test(hay)
}

const TASK_MODES = ['search', 'site', 'multi', 'monitor', 'auto']

function clamp(n, lo, hi, fallback) {
  const v = Number(n)
  if (!Number.isFinite(v)) return fallback
  return Math.max(lo, Math.min(hi, v))
}

/** 校验并归一任务配置;非法输入直接抛错,不让坏配置进队列 */
export function normalizeConfig(raw, mode) {
  const c = Object.assign({}, DEFAULT_CRAWL_CONFIG, raw || {})
  const seeds = Array.isArray(c.seedUrls) ? c.seedUrls : String(c.seedUrls || '').split(/[\s,]+/)
  const cleaned = []
  for (const s of seeds) {
    const abs = normalizeUrl(String(s || '').trim())
    if (abs) cleaned.push(abs)
  }
  c.seedUrls = Array.from(new Set(cleaned))
  c.mode = mode || c.mode || 'site'

  // auto 任务允许"先建任务、后由 AI 搜索补种子";手动任务仍要求种子
  const needsSeeds = c.mode === 'site' || c.mode === 'multi' || c.mode === 'monitor'
  if ((needsSeeds || (c.mode === 'auto' && !c.pendingSources)) && !c.seedUrls.length) {
    throw new Error('至少需要一个合法的种子 URL(http/https)')
  }
  if (c.seedUrls.length > 50) throw new Error('种子 URL 最多 50 个')

  let domains = Array.isArray(c.allowedDomains) ? c.allowedDomains : String(c.allowedDomains || '').split(/[\s,]+/)
  domains = Array.from(new Set(domains.map((d) => hostOf(String(d || '').trim())).filter(Boolean)))
  if (!domains.length) domains = Array.from(new Set(c.seedUrls.map((u) => hostOf(u)).filter(Boolean)))
  c.allowedDomains = domains
  c.allowSubdomains = c.allowSubdomains !== false

  // 种子必须落在允许域内,否则配置自相矛盾
  for (const u of c.seedUrls) {
    if (!withinScope(u, c.allowedDomains, { subdomains: c.allowSubdomains })) {
      throw new Error('种子 URL 不在允许的域名范围内: ' + u)
    }
  }

  c.maxDepth = clamp(c.maxDepth, 0, 10, 3)
  c.maxPages = clamp(c.maxPages, 1, 5000, 300)
  c.maxImages = clamp(c.maxImages, 1, 100000, 3000)
  c.maxCandidates = clamp(c.maxCandidates || c.maxImages * 2, 10, 200000, 6000)
  c.concurrency = clamp(c.concurrency, 1, 16, 4)
  c.perDomainConcurrency = clamp(c.perDomainConcurrency, 1, 8, 2)
  c.minIntervalMs = clamp(c.minIntervalMs, 0, 30000, 800)
  c.maxRetries = clamp(c.maxRetries, 0, 5, 2)
  c.pageTimeoutMs = clamp(c.pageTimeoutMs, 1000, 60000, 20000)
  c.maxResponseBytes = clamp(c.maxResponseBytes, 64 * 1024, 32 * 1024 * 1024, 8 * 1024 * 1024)
  c.respectRobots = c.respectRobots !== false
  c.autoDownload = !!c.autoDownload
  c.useSitemap = c.useSitemap !== false
  c.noRecurseDomains = Array.isArray(c.noRecurseDomains) ? c.noRecurseDomains.map((d) => String(d).toLowerCase()) : []
  c.keepFiltered = !!c.keepFiltered
  c.pageRelevanceThreshold = clamp(c.pageRelevanceThreshold == null ? 0.12 : c.pageRelevanceThreshold, 0, 1, 0.12)
  c.useProxy = !!c.useProxy
  c.useBrowserFallback = !!c.useBrowserFallback
  c.maxBrowserRenders = clamp(c.maxBrowserRenders == null ? 20 : c.maxBrowserRenders, 0, 200, 20)
  c.browserWaitMs = clamp(c.browserWaitMs || 2500, 500, 20000, 2500)
  c.thinMinText = clamp(c.thinMinText || 160, 0, 5000, 160)
  c.minWidth = clamp(c.minWidth || 0, 0, 100000, 0)
  c.minHeight = clamp(c.minHeight || 0, 0, 100000, 0)
  c.maxFileSize = clamp(c.maxFileSize || 0, 0, 200 * 1024 * 1024, 0)
  c.minFileSize = clamp(c.minFileSize || 0, 0, 200 * 1024 * 1024, 0)
  c.noAnimated = !!c.noAnimated
  c.formats = Array.isArray(c.formats) ? c.formats.map((f) => String(f).toUpperCase()) : String(c.formats || '').split(/[,\s]+/).filter(Boolean).map((f) => f.toUpperCase())
  if (c.monitorIntervalMs) c.monitorIntervalMs = clamp(c.monitorIntervalMs, 5 * 60 * 1000, 30 * 24 * 3600 * 1000, 24 * 3600 * 1000)
  return c
}

export class TaskService {
  constructor(opts) {
    const o = opts || {}
    this.db = o.db
    this.events = o.events
    this.fetcher = o.fetcher || new Fetcher({ gate: new DomainGate({ concurrency: 2, minIntervalMs: 800 }) })
    this.robots = new RobotsCache(this.fetcher, { userAgent: 'ImageHunter/2.0' })
    this.tasks = new TaskStore(this.db)
    this.urls = new UrlStore(this.db)
    this.assets = new AssetStore(this.db)
    this.logs = new LogStore(this.db)
    this.sources = new SourceStore(this.db)
    this.runners = new Map()
    this.lastSave = new Map()
    this.onDownload = o.onDownload || null
    this.proxyProvider = o.proxyProvider || null
    this._stageOf = new Map()
    this.externalWorker = o.externalWorker || null
    this.downloadStats = o.downloadStats || null
  }

  createTask({ name, mode, config, autoStart, prompt, intent }) {
    const m = TASK_MODES.includes(mode) ? mode : 'site'
    const cfg = normalizeConfig(Object.assign({}, config, { mode: m }), m)
    const task = this.tasks.create({ name, mode: m, config: cfg, status: TASK_STATUS.CREATED, prompt, intent })
    this.tasks.setStage(task.id, TASK_STAGE.CREATED, { stageStatus: STAGE_STATUS.DONE })
    this._stageOf.set(task.id, TASK_STAGE.CREATED)
    this._emit('task:created', { taskId: task.id, task: this.publicTask(this.tasks.get(task.id)), stage: TASK_STAGE.CREATED, message: '任务已创建' })
    if (autoStart) this.start(task.id).catch(() => {})
    return this.publicTask(this.tasks.get(task.id))
  }

  publicTask(task) {
    if (!task) return null
    return {
      id: task.id, name: task.name, mode: task.mode, status: task.status,
      config: task.config, stats: task.stats, prompt: task.prompt || null, intent: task.intent || null,
      createdAt: task.createdAt,
      startedAt: task.startedAt, completedAt: task.completedAt,
      updatedAt: task.updatedAt, errorMessage: task.errorMessage,
      stage: task.stage || null, stageLabel: task.stage ? stageLabel(task.stage) : null,
      stageStatus: task.stageStatus || null, stageStartedAt: task.stageStartedAt || null,
      stageUpdatedAt: task.stageUpdatedAt || null, runId: task.runId || null,
      fallbackReason: task.fallbackReason || null,
      running: this.runners.has(task.id),
    }
  }

  listTasks(opts) {
    return this.tasks.list(opts).map((t) => this.publicTask(t))
  }

  /** 更新任务元数据(名称/意图/配置/runId);阶段更新走 setStage */
  update(id, patch) {
    return this.publicTask(this.tasks.update(id, patch || {}))
  }

  getTask(id) {
    return this.publicTask(this.tasks.get(id))
  }

  _emit(type, data, opts) {
    if (this.events) this.events.publish(type, data, opts)
  }

  _log(entry) {
    try { this.logs.add(entry) } catch { /* 日志失败不影响任务 */ }
  }

  _hookEvents(task, crawler) {
    const self = this
    return (type, data) => {
      const d = data || {}
      const now = Date.now()
      const stage = d.stage || (type.indexOf('image:') === 0 ? TASK_STAGE.EXTRACT : (type.indexOf('crawl:') === 0 ? TASK_STAGE.CRAWL : null))
      const payload = Object.assign({}, d, { taskId: task.id })
      if (stage) payload.stage = stage
      if (type === 'crawl:page-fetched') {
        payload.message = '抓取成功 ' + (d.url || '') + (d.depth == null ? '' : ' · 深度 ' + d.depth) + (d.images == null ? '' : ' · 新图片 ' + d.images)
        payload.ok = true
        this._log({ taskId: task.id, url: d.url, level: 'info', eventType: type, message: '抓取成功,发现图片 ' + (d.images || 0) + ' 张' })
      } else if (type === 'crawl:page-failed') {
        payload.message = '抓取失败 ' + (d.url || '') + ' · ' + (d.error || d.reason || ('HTTP ' + d.status))
        payload.ok = false
        payload.error = d.error || d.reason || (d.status ? 'HTTP ' + d.status : null)
        this._log({ taskId: task.id, url: d.url, level: 'warn', eventType: type, message: d.error || d.reason || ('HTTP ' + d.status) })
        try {
          const status = d.reason === 'robots' ? 'restricted'
            : (d.status === 401 || d.status === 403 ? 'restricted'
              : (d.status === 429 ? 'rate-limited' : 'unreachable'))
          this.discoveries && this.discoveries.updateStatus(task.id, d.url, status, d.error || d.reason || ('HTTP ' + d.status))
        } catch { /* 诊断信息失败不影响抓取 */ }
      } else if (type === 'crawl:page-discovered') {
        payload.message = '发现新页面 ' + (d.url || '') + (d.reason ? '(' + d.reason + ')' : '')
      } else if (type === 'crawl:page-skipped') {
        payload.message = '页面与主体无关,跳过 ' + (d.url || '')
        payload.status = 'skipped'
      } else if (type === 'image:discovered') {
        const a = d.asset || {}
        payload.message = '发现图片 ' + (a.imageUrl || '') + (d.page ? ' @ ' + d.page : '')
        payload.objectId = a.imageUrl || null
        payload.ok = true
        payload.status = 'ok'
        this._enterStage(task.id, TASK_STAGE.EXTRACT, '正在提取图片')
      } else if (type === 'image:filtered') {
        payload.message = '图片被过滤:' + (d.reason || '')
        payload.ok = false
        payload.status = 'filtered'
        this._enterStage(task.id, TASK_STAGE.FILTER, '正在筛选图片')
      } else if (type === 'image:review') {
        payload.message = '图片证据不足,进入待复核:' + (d.reason || '')
        payload.ok = null
        payload.status = 'pending'
        this._enterStage(task.id, TASK_STAGE.FILTER, '正在筛选图片')
      } else if (type === 'crawl:done') {
        payload.message = '抓取结束 ' + (d.reason || '')
      } else if (type.startsWith('task:')) {
        this._log({ taskId: task.id, level: 'info', eventType: type, message: type })
      }
      if (type === 'crawler:stats') {
        // 心跳事件:广播但不落库,避免活动表被统计快照淹没
        this._emit(type, payload, { persist: false })
      } else {
        this._emit(type, payload)
      }
      const last = this.lastSave.get(task.id) || 0
      if (now - last > 1500 || type.startsWith('task:')) {
        this.lastSave.set(task.id, now)
        try { this.tasks.update(task.id, { stats: crawler.snapshot() }) } catch { /* ignore */ }
      }
    }
  }

  /** 只在阶段还在爬虫早期时推进,避免完成后再被图片事件拉回 */
  _enterStage(taskId, stage, message) {
    const cur = this._stageOf.get(taskId)
    const order = [TASK_STAGE.CREATED, TASK_STAGE.INTAKE, TASK_STAGE.INTENT, TASK_STAGE.AGENT_PLANNING, TASK_STAGE.SEARCH,
      TASK_STAGE.CANDIDATES, TASK_STAGE.INSPECT, TASK_STAGE.REFINE, TASK_STAGE.SOURCE_REVIEW, TASK_STAGE.CRAWL,
      TASK_STAGE.EXTRACT, TASK_STAGE.FILTER, TASK_STAGE.DOWNLOAD]
    const ci = order.indexOf(cur)
    const ni = order.indexOf(stage)
    if (ci >= 0 && ni >= 0 && ni <= ci) return
    this.setStage(taskId, stage, { message: message || stageLabel(stage) })
  }

  /** 统一阶段入口:落库 + 发 task:stage 事件 */
  setStage(id, stage, opts) {
    const o = opts || {}
    const prev = this.tasks.get(id)
    if (!prev) return null
    const task = this.tasks.setStage(id, stage, o)
    this._stageOf.set(String(id), stage)
    const elapsed = prev.stageStartedAt ? Math.max(0, Date.now() - Date.parse(prev.stageStartedAt)) : null
    this._emit('task:stage', {
      taskId: String(id), stage, stageLabel: stageLabel(stage),
      status: o.stageStatus || STAGE_STATUS.RUNNING,
      message: o.message || ('进入阶段:' + stageLabel(stage)),
      previousStage: prev.stage || null,
      durationMs: elapsed,
      taskStatus: task ? task.status : undefined,
    })
    return task
  }

  /** 下载/去重等图片事件由下载服务回调进来,保证阶段与活动一致 */
  noteImageEvent(type, data) {
    const d = data || {}
    if (!d.taskId) return
    const t = this.tasks.get(d.taskId)
    if (!t) return
    if (t.status === TASK_STATUS.COMPLETED || t.status === TASK_STATUS.FAILED || t.status === TASK_STATUS.CANCELLED) return
    if (type === 'image:downloaded' || type === 'image:duplicate') this._enterStage(d.taskId, TASK_STAGE.DOWNLOAD, '正在下载图片')
  }

  cancelTask(id) {
    const r = this.runners.get(id)
    if (r) { r.crawler.cancel(); return this.getTask(id) }
    this.tasks.setStage(id, TASK_STAGE.CANCELLED, { status: TASK_STATUS.CANCELLED, stageStatus: STAGE_STATUS.SKIPPED, errorMessage: '用户取消' })
    this._emit('task:cancelled', { taskId: id, stage: TASK_STAGE.CANCELLED })
    return this.getTask(id)
  }

  /** 服务关闭/崩溃恢复辅助:标记所有仍在执行的任务为中断,保留最后阶段 */
  markInterrupted(reason) {
    const out = []
    for (const [id, r] of this.runners) {
      try {
        const t = this.tasks.get(id)
        if (!t || t.status === TASK_STATUS.COMPLETED || t.status === TASK_STATUS.CANCELLED) continue
        this.tasks.setStage(id, t.stage || TASK_STAGE.INTERRUPTED, {
          status: TASK_STATUS.INTERRUPTED, stageStatus: STAGE_STATUS.INTERRUPTED,
          errorMessage: String(reason || '服务停止时任务仍在执行') + '(最后阶段:' + stageLabel(t.stage) + ')',
        })
        this._emit('task:interrupted', { taskId: id, stage: t.stage, reason: String(reason || '服务停止') })
        out.push(id)
      } catch { /* ignore */ }
    }
    return out
  }

  async _buildCrawler(task) {
    const cfg = Object.assign({}, task.config || {})
    // 代理是任务级开关:只有显式 useProxy 的任务才走代理,避免影响本地/内网可达性测试
    if (cfg.useProxy && this.proxyProvider && !cfg.proxy) {
      const p = this.proxyProvider()
      if (p && p.proxy) cfg.proxy = p.proxy
      else cfg.useProxy = false
    }
    const frontier = new Frontier({
      taskId: task.id,
      persist: this.urls,
      maxRetries: cfg.maxRetries == null ? 2 : cfg.maxRetries,
    })
    const rows = this.urls.loadByTask(task.id)
    if (rows.length) await frontier.hydrate(rows)
    const downloadLimit = Number(cfg.downloadLimit) || 0
    let queuedDownloads = 0

    const crawler = new Crawler({
      taskId: task.id,
      config: Object.assign({}, cfg, {
        seedUrls: rows.length ? [] : (cfg.seedUrls || []),
        matchTerms: (task.intent && task.intent.matchTerms) || cfg.matchTerms || [],
        pageRelevanceThreshold: cfg.pageRelevanceThreshold == null ? 0.12 : cfg.pageRelevanceThreshold,
      }),
      frontier,
      fetcher: this.fetcher,
      robots: this.robots,
      onEvent: null,
      onImage: (asset) => {
        let scored = null
        const keepFiltered = !!(task.config && task.config.keepFiltered)
        const row = Object.assign({}, asset, { taskId: task.id })
        if (task.intent) {
          try {
            const scores = (task.config && task.config.domainScores) || {}
            const domainScore = scores[asset.sourceDomain] != null
              ? scores[asset.sourceDomain]
              : (scores[hostOf(asset.imageUrl)] != null ? scores[hostOf(asset.imageUrl)] : undefined)
            scored = scoreAsset(row, task.intent, {
              sourceScore: domainScore,
              threshold: (task.config && task.config.relevanceThreshold) || task.intent.relevanceThreshold,
            })
          } catch { scored = null }
        }

        if (scored) {
          row.relevance = scored.relevance
          row.quality = scored.quality
          row.sourceScore = scored.sourceScore
          row.confidence = scored.confidence
          row.reviewFlag = scored.reviewFlag || null
          row.scoreBreakdown = { dimensions: scored.dimensions, evidence: scored.evidence, missing: scored.missing, threshold: scored.threshold, method: scored.method }
          row.intentMatch = { matched: scored.matched, excluded: scored.excluded, reasons: scored.reasons, threshold: scored.threshold }
          row.filteredReason = scored.pass ? null : scored.filteredReason
        }

        const isReview = !!(scored && scored.reviewFlag === 'low-confidence')
        if (isReview && isUiChromeAsset(asset)) {
          this._emit('image:filtered', { taskId: task.id, url: asset.imageUrl, reason: '站点装饰资源(头像/图标/字体),不进入待复核', dropped: true })
          return
        }
        // 明确不相关:默认不落库;低置信(缺文本证据)保留待复核,但不下载
        if (scored && !scored.pass && !isReview && !keepFiltered) {
          this._emit('image:filtered', { taskId: task.id, url: asset.imageUrl, reason: scored.filteredReason, relevance: scored.relevance, dropped: true })
          this._log({ taskId: task.id, url: asset.sourcePage, level: 'info', eventType: 'image:filtered', message: '丢弃不相关图片: ' + (scored.filteredReason || '') })
          return
        }

        let id = null
        try { id = this.assets.upsert(row) } catch { /* 单条入库失败不阻塞 */ }
        if (!id) return

        if (isReview) {
          this._emit('image:review', { taskId: task.id, assetId: id, url: asset.imageUrl, reason: scored.filteredReason })
          return
        }
        if (scored && !scored.pass) return

        if (this.onDownload && (!downloadLimit || queuedDownloads < downloadLimit)) {
          queuedDownloads += 1
          try { this.onDownload({ task, asset, id, score: scored }) } catch { /* ignore */ }
          if (downloadLimit && queuedDownloads >= downloadLimit && crawler) {
            crawler.requestStop('target-reached')
          }
        }
      },
      onPage: (page) => {
        try { this.sources.touch(page.domain || hostOf(page.url), { pages: 1 }) } catch { /* ignore */ }
      },
    })
    crawler.onEvent = this._hookEvents(task, crawler)
    return crawler
  }

  async start(id) {
    const task = this.tasks.get(id)
    if (!task) throw Object.assign(new Error('任务不存在'), { statusCode: 404 })
    if (this.runners.has(id)) return this.getTask(id)
    if (!(task.config.seedUrls || []).length && !this.urls.loadByTask(id).length) {
      throw Object.assign(new Error('任务还没有通过准入的来源,无法开始抓取'), { statusCode: 409 })
    }
    this._starting = this._starting || new Set()
    if (this._starting.has(id)) return this.getTask(id)
    this._starting.add(id)

    let crawler
    try {
      crawler = await this._buildCrawler(task)
    } finally {
      this._starting.delete(id)
    }
    this._stageOf.set(id, TASK_STAGE.CRAWL)
    this.setStage(id, TASK_STAGE.CRAWL, {
      status: TASK_STATUS.RUNNING,
      message: '开始采集 ' + (task.config.seedUrls || []).length + ' 个已准入来源',
    })
    this._emit('task:running', { taskId: id, stage: TASK_STAGE.CRAWL, message: '任务开始执行' })

    const promise = crawler.start()
      .then((stats) => {
        const cancelled = crawler.state === 'cancelled'
        const failed = crawler.stopReason && String(crawler.stopReason).startsWith('error:')
        const current = this.tasks.get(id)
        if (current && current.status === TASK_STATUS.INTERRUPTED) {
          // 服务关闭时已标记中断,不能被收尾逻辑覆盖成"已取消"
          this._emit('task:interrupted', { taskId: id, stage: current.stage, message: '服务关闭,任务保持中断状态' })
          return stats
        }
        const counts = (() => { try { return this.assets.statusCounts({ taskId: id }) } catch { return { total: 0, passed: 0, review: 0, filtered: 0 } } })()
        let status = cancelled ? TASK_STATUS.CANCELLED : failed ? TASK_STATUS.FAILED : TASK_STATUS.COMPLETED
        let stage = TASK_STAGE.DONE
        let message = '任务完成'
        let downloadInfo = null
        if (cancelled) { stage = TASK_STAGE.CANCELLED; message = '任务已取消' }
        else if (failed) { stage = TASK_STAGE.FAILED; message = '任务失败:' + String(crawler.stopReason).slice(0, 200) }
        else if (counts.total === 0) { stage = TASK_STAGE.NO_IMAGES; message = '抓取结束,但没有提取到任何图片' }
        else if (counts.passed === 0 && counts.review > 0) { stage = TASK_STAGE.REVIEW; message = '没有通过筛选的图片,' + counts.review + ' 张等待人工复核' }
        else if (counts.passed === 0) { stage = TASK_STAGE.NO_IMAGES; message = '有 ' + counts.total + ' 张候选,但全部未通过相关性/质量筛选' }
        else {
          try { downloadInfo = this.downloadStats ? this.downloadStats(id) : null } catch { downloadInfo = null }
          const pendingDownload = !!(downloadInfo && (downloadInfo.active > 0 || downloadInfo.queued > 0)) && !!(task.config && task.config.autoDownload)
          if (pendingDownload) {
            // 爬虫结束但下载队列仍在运行:保持 RUNNING,下载全部结束后再 finalize
            status = TASK_STATUS.RUNNING
            stage = TASK_STAGE.DOWNLOAD
            message = '爬取完成,正在下载图片(进行 ' + downloadInfo.active + ' · 排队 ' + downloadInfo.queued + ')'
          } else {
            let downloaded = 0
            try { downloaded = this.assets.stats(id).downloaded || 0 } catch { downloaded = 0 }
            const target = Number((task.config && task.config.downloadLimit) || 0) || 0
            downloadInfo = { downloaded, target }
            message = '任务完成:通过筛选 ' + counts.passed + ' 张,待复核 ' + counts.review + ' 张,被过滤 ' + counts.filtered + ' 张;已下载 ' + downloaded + ' 张' + (target ? '(目标 ' + target + ')' : '')
          }
        }
        try {
          this.tasks.update(id, {
            stats: Object.assign({}, stats, { stopReason: crawler.stopReason, assetCounts: counts }),
            errorMessage: failed ? String(crawler.stopReason).slice(0, 300) : undefined,
          })
          this.tasks.setStage(id, stage, {
            status,
            stageStatus: cancelled || failed ? STAGE_STATUS.FAILED : (status === TASK_STATUS.RUNNING ? STAGE_STATUS.RUNNING : STAGE_STATUS.DONE),
            message,
          })
        } catch { /* 数据库可能已关闭,不影响收尾 */ }
        this._stageOf.set(id, stage)
        if (status === TASK_STATUS.RUNNING && stage === TASK_STAGE.DOWNLOAD) {
          this._emit('task:downloading', { taskId: id, stats, stage, status, counts, downloads: downloadInfo, message })
          // 竞态兜底:下载可能恰好在"检查队列"和"进入下载阶段"之间完成
          try {
            const again = this.downloadStats ? this.downloadStats(id) : null
            if (again && !again.active && !again.queued) setTimeout(() => this.finalizeDownloads(id), 50)
          } catch { /* ignore */ }
        } else {
          this._emit(failed ? 'task:failed' : cancelled ? 'task:cancelled' : 'task:completed', {
            taskId: id, stats, stage, status,
            counts, message, downloads: downloadInfo, error: failed ? String(crawler.stopReason).slice(0, 300) : undefined,
          })
        }
        return stats
      })
      .catch((err) => {
        try { this.tasks.update(id, { status: TASK_STATUS.FAILED, errorMessage: String(err.message || err).slice(0, 300) }) } catch { /* ignore */ }
        this._emit('task:failed', { taskId: id, error: String(err.message || err) })
        return null
      })
      .finally(() => {
        this.runners.delete(id)
        // 爬虫结束后,如果下载队列已空且仍停在 download 阶段,补一次收尾。
        const t = this.tasks.get(id)
        if (t && t.status === TASK_STATUS.RUNNING && t.stage === TASK_STAGE.DOWNLOAD) {
          try {
            const dl = this.downloadStats ? this.downloadStats(id) : null
            if (dl && !dl.active && !dl.queued) this.finalizeDownloads(id)
          } catch { /* ignore */ }
        }
      })

    this.runners.set(id, { crawler, promise })
    return this.getTask(id)
  }

  pause(id) {
    const r = this.runners.get(id)
    if (!r) throw Object.assign(new Error('任务未在运行'), { statusCode: 409 })
    r.crawler.pause()
    const cur = this.tasks.get(id)
    this.tasks.setStage(id, (cur && cur.stage) || TASK_STAGE.CRAWL, {
      status: TASK_STATUS.PAUSED, stageStatus: STAGE_STATUS.PAUSED, message: '用户暂停',
    })
    this._emit('task:paused', { taskId: id, stage: cur && cur.stage, message: '任务已暂停' })
    return this.getTask(id)
  }

  _scheduleFinalize(id) {
    this._finalizeTimers = this._finalizeTimers || new Map()
    if (this._finalizeTimers.has(id)) return
    const timer = setTimeout(() => {
      this._finalizeTimers.delete(id)
      this.finalizeDownloads(id)
    }, 500)
    if (timer && timer.unref) timer.unref()
    this._finalizeTimers.set(id, timer)
  }

  /** 下载队列排空:补齐最终任务状态与"已下载 X/目标 N",避免完成消息停在 0 */
  finalizeDownloads(id) {
    const task = this.tasks.get(id)
    if (!task) return null
    if (task.status === TASK_STATUS.CANCELLED || task.status === TASK_STATUS.FAILED || task.status === TASK_STATUS.INTERRUPTED) return null
    // 下载队列可能只是"暂时"空了,爬虫仍在发现新图片;此时不能提前收尾。
    if (this.runners.has(id)) {
      this._scheduleFinalize(id)
      return null
    }
    if (task.stage !== TASK_STAGE.DOWNLOAD && !(task.status === TASK_STATUS.COMPLETED && task.stage === TASK_STAGE.DONE)) return null
    let counts
    try { counts = this.assets.statusCounts({ taskId: id }) } catch { counts = { total: 0, passed: 0, review: 0, filtered: 0 } }
    let downloaded = 0
    try { downloaded = this.assets.stats(id).downloaded || 0 } catch { downloaded = 0 }
    const target = Number((task.config && task.config.downloadLimit) || 0) || 0
    let stage = TASK_STAGE.DONE
    let message = '任务完成:通过筛选 ' + counts.passed + ' 张,待复核 ' + counts.review + ' 张;已下载 ' + downloaded + ' 张' + (target ? '(目标 ' + target + ')' : '')
    if (downloaded === 0) {
      if (counts.review > 0) { stage = TASK_STAGE.REVIEW; message = '下载结束,但没有通过质量筛选的图片;' + counts.review + ' 张待人工复核' }
      else { stage = TASK_STAGE.NO_IMAGES; message = '下载结束,但没有得到有效图片(通过 ' + counts.passed + ' 张,下载失败或被过滤)' }
    }
    const wasCompleted = task.status === TASK_STATUS.COMPLETED
    try {
      this.tasks.update(id, {
        stats: Object.assign({}, task.stats || {}, { downloadSummary: { downloaded, target }, assetCounts: counts }),
        errorMessage: undefined,
      })
      this.tasks.setStage(id, stage, {
        status: TASK_STATUS.COMPLETED,
        stageStatus: downloaded > 0 ? STAGE_STATUS.DONE : STAGE_STATUS.FAILED,
        message,
      })
    } catch { /* ignore */ }
    this._stageOf.set(id, stage)
    this._emit(wasCompleted ? 'task:download-summary' : 'task:completed', {
      taskId: id, stage, status: TASK_STATUS.COMPLETED, counts, downloaded, target,
      downloads: { downloaded, target }, message, final: true,
    })
    return this.getTask(id)
  }

  async resume(id) {
    const task = this.tasks.get(id)
    if (!task) throw Object.assign(new Error('任务不存在'), { statusCode: 404 })
    const r = this.runners.get(id)
    if (r) {
      this.tasks.setStatus(id, TASK_STATUS.RESUMING)
      this._emit('task:resuming', { taskId: id })
      r.crawler.resume()
      const cur = this.tasks.get(id)
      this.tasks.setStage(id, (cur && cur.stage) || this._stageOf.get(id) || TASK_STAGE.CRAWL, {
        status: TASK_STATUS.RUNNING, stageStatus: STAGE_STATUS.RUNNING, message: '任务继续执行', errorMessage: undefined,
      })
      this._emit('task:resumed', { taskId: id, stage: cur && cur.stage, message: '任务继续执行' })
      return this.getTask(id)
    }
    return this.start(id)
  }

  cancel(id) {
    const r = this.runners.get(id)
    try { if (this.downloadCancel) this.downloadCancel(id) } catch { /* ignore */ }
    if (!r) {
      const cur = this.tasks.get(id)
      this.tasks.setStage(id, TASK_STAGE.CANCELLED, {
        status: TASK_STATUS.CANCELLED, stageStatus: STAGE_STATUS.SKIPPED, message: '用户取消',
      })
      this._emit('task:cancelled', { taskId: id, stage: cur && cur.stage, message: '任务已取消' })
      return this.getTask(id)
    }
    r.crawler.cancel()
    return this.getTask(id)
  }

  retryFailed(id) {
    const changed = this.db.prepare("UPDATE urls SET status = 'pending', retry_count = 0, error_message = NULL, next_at = 0 WHERE task_id = ? AND status IN ('failed','filtered')")
      .run(String(id)).changes
    this._log({ taskId: id, level: 'info', eventType: 'task:retry', message: '重置失败/过滤 URL ' + changed + ' 条' })
    return { reset: changed, task: this.getTask(id) }
  }

  async retry(id) {
    this.retryFailed(id)
    return this.start(id)
  }

  remove(id) {
    const r = this.runners.get(id)
    if (r) r.crawler.cancel()
    this.runners.delete(id)
    this.tasks.delete(id)
    this.urls.db && null
    this.db.prepare('DELETE FROM urls WHERE task_id = ?').run(String(id))
    this.db.prepare('DELETE FROM assets WHERE task_id = ?').run(String(id))
    this.db.prepare('DELETE FROM crawl_logs WHERE task_id = ?').run(String(id))
    try { this.db.prepare('DELETE FROM task_activities WHERE task_id = ?').run(String(id)) } catch { /* 旧库没有活动表 */ }
    this._stageOf.delete(id)
    this._emit('task:deleted', { taskId: id })
    return { deleted: true }
  }

  stats(id) {
    const task = this.tasks.get(id)
    if (!task) return null
    const r = this.runners.get(id)
    const live = r ? r.crawler.snapshot() : null
    const queue = this.urls.stats(id)
    const assets = Object.assign(this.assets.stats(id), this.assets.statusCounts({ taskId: id }))
    let downloads = null
    try { if (this.downloadStats) downloads = this.downloadStats(id) } catch { downloads = null }
    return {
      taskId: id,
      status: task.status,
      stage: task.stage || null,
      stageLabel: task.stage ? stageLabel(task.stage) : null,
      stageStatus: task.stageStatus || null,
      stageStartedAt: task.stageStartedAt || null,
      stageUpdatedAt: task.stageUpdatedAt || null,
      live,
      queue,
      assets,
      downloads,
      stored: task.stats || {},
    }
  }

  queue(id, opts) {
    return this.urls.queuePage(id, opts || {})
  }

  /**
   * 启动时恢复:
   *  - 爬虫阶段:页面队列已持久化,重置 running URL 后可续跑;
   *  - AI 搜索阶段:无法从中间恢复,标记 INTERRUPTED 并保留最后阶段,等用户重新执行;
   *  - 绝不能把中断任务显示成 COMPLETED。
   */
  async recoverOnBoot() {
    const list = this.tasks.recoverable()
    const report = { resumed: [], paused: [], interrupted: [], drained: [] }
    for (const t of list) {
      const reset = this.urls.resetRunning(t.id)
      if (t.status === TASK_STATUS.PAUSED) {
        report.paused.push({ id: t.id, reset })
        continue
      }
      const stage = t.stage
      const hasSeeds = (t.config && (t.config.seedUrls || []).length > 0) || this.urls.loadByTask(t.id).length > 0
      if (!hasSeeds || (stage && !CRAWL_STAGES.has(stage) && !TERMINAL_STAGES.has(stage))) {
        try {
          this.tasks.setStage(t.id, stage || TASK_STAGE.INTAKE, {
            status: TASK_STATUS.INTERRUPTED, stageStatus: STAGE_STATUS.INTERRUPTED,
            errorMessage: '服务重启时任务停在' + stageLabel(stage || TASK_STAGE.INTAKE) + ',需要恢复或重新执行该阶段',
          })
          this._emit('task:interrupted', {
            taskId: t.id, stage, previousStatus: t.status,
            reason: 'restart', message: '服务重启,任务在' + stageLabel(stage || TASK_STAGE.INTAKE) + '阶段中断,请恢复或重新执行',
          })
          report.interrupted.push({ id: t.id, stage, reset })
        } catch (err) { report.drained.push({ id: t.id, error: String(err.message || err) }) }
        continue
      }
      try {
        await this.start(t.id)
        report.resumed.push({ id: t.id, reset })
      } catch (err) {
        report.drained.push({ id: t.id, error: String(err.message || err) })
      }
    }
    return report
  }

  stopAll() {
    for (const [, r] of this.runners) r.crawler.cancel()
  }

  /**
   * 后台 Worker 已退出但状态仍是 RUNNING(异常退出/数据库写入失败等)时,标记为中断,
   * 不让任务无限期显示"运行中"。
   */
  async tickStaleTasks() {
    const list = this.tasks.list({ limit: 300 })
    const now = Date.now()
    const out = []
    for (const t of list) {
      if (t.status !== TASK_STATUS.RUNNING && t.status !== TASK_STATUS.RESUMING) continue
      if (this.runners.has(t.id)) continue
      if (this.externalWorker && this.externalWorker(t.id)) continue
      const last = Date.parse(t.stageUpdatedAt || t.updatedAt || t.createdAt || '') || 0
      if (!last || now - last < 120000) continue
      try {
        // 保留最后执行阶段,只把 stageStatus 标记为 interrupted
        this.tasks.setStage(t.id, t.stage || TASK_STAGE.INTERRUPTED, {
          status: TASK_STATUS.INTERRUPTED, stageStatus: STAGE_STATUS.INTERRUPTED,
          errorMessage: '后台 Worker 已停止但任务未收尾,已标记中断(最后阶段:' + stageLabel(t.stage) + ')',
        })
        this._emit('task:interrupted', {
          taskId: t.id, stage: t.stage, reason: 'stale-worker',
          message: '后台执行已停止,任务标记为中断;可恢复或重新执行',
        })
        out.push(t.id)
      } catch { /* ignore */ }
    }
    return out
  }

  /** 持续监控:定期把 monitor 任务的已抓页面重置为待抓,做增量检查 */
  startScheduler(intervalMs) {
    if (this._sched) return
    this._sched = setInterval(() => { this.tickMonitors().catch(() => {}); this.tickStaleTasks().catch(() => {}) }, intervalMs || 30000)
    if (this._sched.unref) this._sched.unref()
  }

  stopScheduler() {
    if (this._sched) { clearInterval(this._sched); this._sched = null }
  }

  async tickMonitors() {
    const list = this.tasks.list({ limit: 200 }).filter((t) => t.mode === 'monitor' && t.config && t.config.monitorIntervalMs)
    const out = []
    for (const t of list) {
      if (this.runners.has(t.id)) continue
      const last = Date.parse(t.completedAt || t.updatedAt || t.createdAt || 0) || 0
      if (Date.now() - last < t.config.monitorIntervalMs) continue
      const reset = this.db.prepare("UPDATE urls SET status = 'pending', fetched_at = NULL, next_at = 0 WHERE task_id = ? AND status = 'done'").run(t.id).changes
      try {
        await this.start(t.id)
        out.push({ id: t.id, reset })
        this._emit('task:monitor-triggered', { taskId: t.id, reset })
      } catch (err) {
        out.push({ id: t.id, error: String(err.message || err) })
      }
    }
    return out
  }

  /** 关闭服务:停止所有爬虫并等待其收尾,避免关闭数据库后仍有写入 */
  async close(graceMs) {
    const runners = [...this.runners.values()]
    for (const r of runners) r.crawler.cancel()
    await Promise.race([
      Promise.allSettled(runners.map((r) => r.promise.catch(() => {}))),
      new Promise((res) => setTimeout(res, graceMs || 2000)),
    ])
    this.runners.clear()
  }
}
