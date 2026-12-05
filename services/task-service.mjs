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

  if ((c.mode === 'site' || c.mode === 'multi' || c.mode === 'monitor' || c.mode === 'auto') && !c.seedUrls.length) {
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
  }

  createTask({ name, mode, config, autoStart, prompt, intent }) {
    const m = TASK_MODES.includes(mode) ? mode : 'site'
    const cfg = normalizeConfig(Object.assign({}, config, { mode: m }), m)
    const task = this.tasks.create({ name, mode: m, config: cfg, status: TASK_STATUS.CREATED, prompt, intent })
    this._emit('task:created', { taskId: task.id, task: this.publicTask(task) })
    if (autoStart) this.start(task.id).catch(() => {})
    return this.publicTask(task)
  }

  publicTask(task) {
    if (!task) return null
    return {
      id: task.id, name: task.name, mode: task.mode, status: task.status,
      config: task.config, stats: task.stats, prompt: task.prompt || null, intent: task.intent || null,
      createdAt: task.createdAt,
      startedAt: task.startedAt, completedAt: task.completedAt,
      updatedAt: task.updatedAt, errorMessage: task.errorMessage,
      running: this.runners.has(task.id),
    }
  }

  listTasks(opts) {
    return this.tasks.list(opts).map((t) => this.publicTask(t))
  }

  getTask(id) {
    return this.publicTask(this.tasks.get(id))
  }

  _emit(type, data) {
    if (this.events) this.events.publish(type, data)
  }

  _log(entry) {
    try { this.logs.add(entry) } catch { /* 日志失败不影响任务 */ }
  }

  _hookEvents(task, crawler) {
    return (type, data) => {
      this._emit(type, data)
      if (type === 'crawl:page-failed') {
        this._log({ taskId: task.id, url: data.url, level: 'warn', eventType: type, message: data.error || data.reason || ('HTTP ' + data.status) })
        try {
          const status = data.reason === 'robots' ? 'restricted'
            : (data.status === 401 || data.status === 403 ? 'restricted'
              : (data.status === 429 ? 'rate-limited' : 'unreachable'))
          this.discoveries && this.discoveries.updateStatus(task.id, data.url, status, data.error || data.reason || ('HTTP ' + data.status))
        } catch { /* 诊断信息失败不影响抓取 */ }
      } else if (type === 'crawl:page-fetched') {
        this._log({ taskId: task.id, url: data.url, level: 'info', eventType: type, message: '抓取成功,发现图片 ' + (data.images || 0) + ' 张' })
      } else if (type.startsWith('task:')) {
        this._log({ taskId: task.id, level: 'info', eventType: type, message: type })
      }
      const now = Date.now()
      const last = this.lastSave.get(task.id) || 0
      if (now - last > 1500 || type.startsWith('task:')) {
        this.lastSave.set(task.id, now)
        try { this.tasks.update(task.id, { stats: crawler.snapshot() }) } catch { /* ignore */ }
      }
    }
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
    this._starting = this._starting || new Set()
    if (this._starting.has(id)) return this.getTask(id)
    this._starting.add(id)

    let crawler
    try {
      crawler = await this._buildCrawler(task)
    } finally {
      this._starting.delete(id)
    }
    this.tasks.setStatus(id, TASK_STATUS.RUNNING)
    this._emit('task:running', { taskId: id })

    const promise = crawler.start()
      .then((stats) => {
        const cancelled = crawler.state === 'cancelled'
        const failed = crawler.stopReason && String(crawler.stopReason).startsWith('error:')
        const status = cancelled ? TASK_STATUS.CANCELLED : failed ? TASK_STATUS.FAILED : TASK_STATUS.COMPLETED
        try {
          this.tasks.update(id, {
            status,
            stats: Object.assign({}, stats, { stopReason: crawler.stopReason }),
            errorMessage: failed ? String(crawler.stopReason).slice(0, 300) : undefined,
          })
        } catch { /* 数据库可能已关闭,不影响收尾 */ }
        this._emit(failed ? 'task:failed' : cancelled ? 'task:cancelled' : 'task:completed', { taskId: id, stats })
        return stats
      })
      .catch((err) => {
        try { this.tasks.update(id, { status: TASK_STATUS.FAILED, errorMessage: String(err.message || err).slice(0, 300) }) } catch { /* ignore */ }
        this._emit('task:failed', { taskId: id, error: String(err.message || err) })
        return null
      })
      .finally(() => { this.runners.delete(id) })

    this.runners.set(id, { crawler, promise })
    return this.getTask(id)
  }

  pause(id) {
    const r = this.runners.get(id)
    if (!r) throw Object.assign(new Error('任务未在运行'), { statusCode: 409 })
    r.crawler.pause()
    this.tasks.setStatus(id, TASK_STATUS.PAUSED)
    this._emit('task:paused', { taskId: id })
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
      this.tasks.setStatus(id, TASK_STATUS.RUNNING)
      return this.getTask(id)
    }
    return this.start(id)
  }

  cancel(id) {
    const r = this.runners.get(id)
    if (!r) {
      this.tasks.setStatus(id, TASK_STATUS.CANCELLED)
      this._emit('task:cancelled', { taskId: id })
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
    return {
      taskId: id,
      status: task.status,
      live,
      queue,
      assets,
      stored: task.stats || {},
    }
  }

  queue(id, opts) {
    return this.urls.queuePage(id, opts || {})
  }

  /** 启动时恢复:崩溃遗留的 running URL 退回 pending;RUNNING/QUEUED 自动续跑 */
  async recoverOnBoot() {
    const list = this.tasks.recoverable()
    const report = { resumed: [], paused: [], drained: [] }
    for (const t of list) {
      const reset = this.urls.resetRunning(t.id)
      if (t.status === TASK_STATUS.PAUSED) {
        report.paused.push({ id: t.id, reset })
        this.tasks.setStatus(t.id, TASK_STATUS.PAUSED)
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

  /** 持续监控:定期把 monitor 任务的已抓页面重置为待抓,做增量检查 */
  startScheduler(intervalMs) {
    if (this._sched) return
    this._sched = setInterval(() => { this.tickMonitors().catch(() => {}) }, intervalMs || 30000)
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
