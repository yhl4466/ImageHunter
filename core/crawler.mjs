import { Frontier, URL_STATUS } from './frontier.mjs'
import { parseHtml } from './parser.mjs'
import { extractImages, dedupeAssets } from './image-extractor.mjs'
import { discoverLinks, isHtmlResponse } from './discovery.mjs'
import { RobotsCache } from './robots.mjs'
import { discoverSitemaps } from './sitemap.mjs'
import { isThinHtml, renderHtml } from './browser-fallback.mjs'
import { cancelTaskPages } from '../browser-manager.mjs'
import { scorePageRelevance } from './relevance.mjs'
import { normalizeUrl, hostOf, withinScope } from './url-utils.mjs'

export const DEFAULT_CRAWL_CONFIG = {
  seedUrls: [],
  allowedDomains: [],
  allowSubdomains: true,
  maxDepth: 3,
  maxPages: 300,
  maxImages: 3000,
  // 候选图片上限(安全阀)。任务是否结束看有效结果数,不看候选数
  maxCandidates: 3000,
  concurrency: 4,
  perDomainConcurrency: 2,
  minIntervalMs: 800,
  maxRetries: 2,
  pageTimeoutMs: 20000,
  maxResponseBytes: 8 * 1024 * 1024,
  respectRobots: true,
  autoDownload: false,
  useSitemap: true,
  sitemapMaxUrls: 200,
  useBrowserFallback: false,
  maxBrowserRenders: 20,
  // 非种子页面低于该相关度就不提取图片、不继续发现链接
  pageRelevanceThreshold: 0.12,
  matchTerms: [],
  browserWaitMs: 2500,
  thinMinText: 160,
  includePatterns: [],
  excludePatterns: [],
  // 这些域名只抓种子页,不顺着链接递归(图流站会把整条照片流灌进来)
  noRecurseDomains: [],
}

function looksDynamic(html) {
  const s = String(html || '')
  const scripts = (s.match(/<script\b/gi) || []).length
  const lazy = (s.match(/data-src|data-srcset|data-original|loading=|data-lazy/gi) || []).length
  const emptyRoot = /<div[^>]+id=["'](app|root|__next|__nuxt)["'][^>]*>\s*<\/div>/i.test(s)
  return emptyRoot || scripts >= 6 || (lazy >= 4 && htmlToText(s).length < 600)
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
}

function emptyStats() {
  return {
    pagesDiscovered: 0, pagesFetched: 0, pagesFailed: 0, pagesSkippedByRobots: 0,
    imagesDiscovered: 0, imagesDuplicated: 0, imagesDownloaded: 0,
    bytes: 0, startedAt: 0, elapsedMs: 0, pagesPerSecond: 0,
    browserRenders: 0, browserFailures: 0, pagesSkippedIrrelevant: 0,
  }
}

/**
 * 单任务递归爬虫。
 * 依赖全部注入,便于测试(本地站点、假 fetcher)。
 */
export class Crawler {
  constructor(opts) {
    const o = opts || {}
    this.taskId = o.taskId || 'task'
    this.config = Object.assign({}, DEFAULT_CRAWL_CONFIG, o.config || {})
    this.frontier = o.frontier || new Frontier({ taskId: this.taskId, maxRetries: this.config.maxRetries })
    this.fetcher = o.fetcher
    this.robots = o.robots || new RobotsCache(this.fetcher, { userAgent: 'ImageHunter/2.0' })
    this.onEvent = o.onEvent || (() => {})
    this.onImage = o.onImage || (() => {})
    this.onPage = o.onPage || (() => {})
    this.state = 'idle' // idle | running | paused | stopping | done | cancelled
    this.stopReason = null
    this.domainFailures = new Map()
    this.stats = emptyStats()
    this.seenImages = new Set()
    this.inflight = new Set()
    this.activeByDomain = new Map()
    this.domainDelay = new Map()
    this._waiters = []
    this._loopPromise = null
  }

  emit(type, data) {
    try { this.onEvent(type, Object.assign({ taskId: this.taskId, at: new Date().toISOString() }, data || {})) } catch { /* 事件监听器异常不影响爬取 */ }
  }

  canClaim(row) {
    if ((row.depth || 0) > this.config.maxDepth) return false
    const d = row.domain || '-'
    const active = this.activeByDomain.get(d) || 0
    if (active >= this.config.perDomainConcurrency) return false
    const delay = Math.max(this.config.minIntervalMs, this.domainDelay.get(d) || 0)
    const last = this.lastStartByDomain ? this.lastStartByDomain.get(d) || 0 : 0
    if (last && Date.now() - last < delay) return false
    if (this.stats.pagesFetched + this.inflight.size >= this.config.maxPages) return false
    return true
  }

  async seed() {
    const seeds = (this.config.seedUrls || []).map((u) => String(u).trim()).filter(Boolean)
    if (!this.config.allowedDomains || !this.config.allowedDomains.length) {
      this.config.allowedDomains = Array.from(new Set(seeds.map((u) => hostOf(normalizeUrl(u) || u)).filter(Boolean)))
    }
    for (const raw of seeds) {
      const abs = normalizeUrl(raw)
      if (!abs) continue
      const res = await this.frontier.add({ url: abs, normalizedUrl: abs, parentUrl: null, depth: 0, priority: 100, domain: hostOf(abs) })
      if (res.inserted) this.emit('crawl:page-discovered', { url: abs, depth: 0, parentUrl: null, seed: true })
    }
    if (this.config.useSitemap) await this._seedSitemaps()
    return this.frontier.size
  }

  async _seedSitemaps() {
    const seed = (this.config.seedUrls || [])[0]
    if (!seed) return
    try {
      const urls = await discoverSitemaps(this.fetcher, seed, {
        allowedHosts: this.config.allowedDomains,
        maxUrls: this.config.sitemapMaxUrls || 200,
        subdomains: this.config.allowSubdomains !== false,
      })
      let added = 0
      for (const u of urls) {
        if (this.frontier.size >= this.frontier.maxQueue) break
        const r = await this.frontier.add({ url: u, normalizedUrl: u, parentUrl: seed, depth: 1, priority: 70, domain: hostOf(u) })
        if (r.inserted) { added += 1; this.emit('crawl:page-discovered', { url: u, depth: 1, parentUrl: seed, reason: 'sitemap' }) }
      }
      if (added) this.emit('crawler:sitemap', { added })
    } catch { /* sitemap 只是补充,失败不影响抓取 */ }
  }

  async start() {
    if (this.state === 'running') return this._loopPromise
    await this.seed()
    if (this._wantCancel) { this.state = 'cancelled'; this.emit('crawl:done', { cancelled: true, stats: this.stats }); return this.stats }
    this.state = this._wantPause ? 'paused' : 'running'
    this.stats.startedAt = Date.now()
    this.emit('task:started', { config: this.publicConfig() })
    this._loopPromise = this._loop().catch((err) => {
      this.state = 'done'
      this.stopReason = 'error: ' + String(err.message || err)
      this.emit('task:failed', { error: String(err.message || err) })
    })
    return this._loopPromise
  }

  publicConfig() {
    const c = this.config
    return {
      seedUrls: c.seedUrls, allowedDomains: c.allowedDomains, maxDepth: c.maxDepth,
      maxPages: c.maxPages, maxImages: c.maxImages, maxCandidates: c.maxCandidates, concurrency: c.concurrency,
      perDomainConcurrency: c.perDomainConcurrency, minIntervalMs: c.minIntervalMs,
    }
  }

  async _loop() {
    this.lastStartByDomain = this.lastStartByDomain || new Map()
    while (true) {
      if (this.state === 'cancelled') { this.stopReason = 'cancelled'; break }
      if (this.state === 'paused') { await this._waitResume(); continue }
      if (this._stopRequested) break
      if (this.stats.pagesFetched >= this.config.maxPages) { this.stopReason = 'max-pages'; break }
      if (this.stats.imagesDiscovered >= (this.config.maxCandidates || this.config.maxImages || 3000)) { this.stopReason = 'max-candidates'; break }
    if (this.stopReason === 'stalled') break

      const slots = this.config.concurrency - this.inflight.size
      if (slots <= 0) { await this._waitAny(); continue }

      const batch = this.frontier.claim(slots, (row) => this.canClaim(row))
      if (!batch.length) {
        if (this.inflight.size === 0) {
          const pending = this.frontier.stats().pending
          if (pending === 0) { this.stopReason = this.stopReason || 'drained'; break }
          // 还有待抓 URL,但都卡在退避/域名间隔上:等最短的间隔,并设卡死保护
          this._idleRounds = (this._idleRounds || 0) + 1
          // 只有在长时间既没有新请求、也没有可重试项时才判定卡死
          if (this._idleRounds > 1200) { this.stopReason = 'stalled'; break }
          await new Promise((r) => setTimeout(r, this._nextWakeDelay()))
          continue
        }
        await this._waitAny()
        continue
      }
      this._idleRounds = 0
      for (const row of batch) {
        const p = this._process(row).finally(() => { this.inflight.delete(p) })
        this.inflight.add(p)
      }
      await this._waitAny()
    }

    await Promise.allSettled([...this.inflight])
    this.state = this.state === 'cancelled' ? 'cancelled' : 'done'
    this.stats.elapsedMs = Date.now() - this.stats.startedAt
    this.stats.pagesPerSecond = this.stats.elapsedMs > 0 ? +(this.stats.pagesFetched / (this.stats.elapsedMs / 1000)).toFixed(2) : 0
    // 任务级事件由 services/task-service 统一发出,这里只发爬虫级事件,避免重复
    const finalStats = this.snapshot()
    this.emit('crawl:done', { stats: finalStats, reason: this.stopReason, cancelled: this.state === 'cancelled' })
    return finalStats
  }

  _wake() {
    const waiters = this._waiters
    this._waiters = []
    for (const w of waiters) w()
  }

  _nextWakeDelay() {
    const now = Date.now()
    let min = 300
    for (const row of this.frontier.rows.values()) {
      if (row.status !== 'pending') continue
      if (row.nextAt && row.nextAt > now) min = Math.min(min, row.nextAt - now)
      const d = row.domain || '-'
      const last = (this.lastStartByDomain && this.lastStartByDomain.get(d)) || 0
      const need = Math.max(this.config.minIntervalMs, this.domainDelay.get(d) || 0) - (now - last)
      if (need > 0) min = Math.min(min, need)
    }
    return Math.max(10, Math.min(400, min))
  }

  _waitAny() {
    return new Promise((resolve) => {
      this._waiters.push(resolve)
      // 没有活跃请求时用定时器兜底,避免等待重试退避时死等;unref 让空闲爬虫不阻塞进程退出
      const timer = setTimeout(() => { const i = this._waiters.indexOf(resolve); if (i >= 0) { this._waiters.splice(i, 1); resolve() } }, 300)
      if (timer.unref) timer.unref()
    })
  }

  _waitResume() {
    return new Promise((resolve) => { this._resumeWaiter = resolve })
  }

  pause() {
    if (this.state === 'done' || this.state === 'cancelled') return false
    this._wantPause = true
    if (this.state === 'running') {
      this.state = 'paused'
      this.emit('task:paused', { stats: this.stats })
    }
    return true
  }

  resume() {
    if (this.state === 'done' || this.state === 'cancelled') return false
    this._wantPause = false
    if (this.state === 'paused') {
      this.state = 'running'
      this.emit('task:resumed', {})
      if (this._resumeWaiter) { const r = this._resumeWaiter; this._resumeWaiter = null; r() }
    }
    return true
  }

  /** 外部(如任务服务)在达到目标后请求停止,正常收尾而不是取消 */
  requestStop(reason) {
    if (this.state === 'done' || this.state === 'cancelled') return false
    this.stopReason = reason || 'stopped'
    this._stopRequested = true
    this._wake()
    return true
  }

  cancel() {
    if (this.state === 'done' || this.state === 'cancelled') return false
    this._wantCancel = true
    this.state = 'cancelled'
    this.emit('task:cancelling', {})
    try { cancelTaskPages(this.taskId) } catch (err) { this.emit('crawl:browser-cleanup-failed', { error: String(err.message || err).slice(0, 200) }) }
    if (this._resumeWaiter) { const r = this._resumeWaiter; this._resumeWaiter = null; r() }
    this._wake()
    return true
  }

  async _process(row) {
    const domain = row.domain || '-'
    this.activeByDomain.set(domain, (this.activeByDomain.get(domain) || 0) + 1)
    this.lastStartByDomain.set(domain, Date.now())
    try {
      if (this.config.respectRobots && this.robots) {
        const verdict = await this.robots.check(row.url)
        if (verdict.crawlDelayMs) this.domainDelay.set(domain, verdict.crawlDelayMs)
        if (!verdict.allowed) {
          this.stats.pagesSkippedByRobots += 1
          await this.frontier.filter(row.id, verdict.reason)
          this.emit('crawl:page-failed', { url: row.url, reason: 'robots', error: verdict.reason })
          return
        }
      }

      let res
      try {
        res = await this.fetcher.fetch(row.url, {
          timeoutMs: this.config.pageTimeoutMs,
          maxBytes: this.config.maxResponseBytes,
          retries: this.config.maxRetries == null ? 2 : this.config.maxRetries,
          proxy: this.config.proxy || null,
          viaProxy: !!(this.config.proxy && this.config.useProxy),
        })
      } catch (err) {
        // 代理故障时回退直连,避免一个坏代理卡死整个任务
        if (this.config.useProxy) {
          try {
            res = await this.fetcher.fetch(row.url, {
              timeoutMs: this.config.pageTimeoutMs, maxBytes: this.config.maxResponseBytes, retries: this.config.maxRetries, viaProxy: false, proxy: null,
            })
            this.emit('crawl:proxy-fallback', { url: row.url, error: String(err.message || err).slice(0, 160) })
          } catch (err2) { res = null; err = err2 }
        }
        if (!res) {
          this.stats.pagesFailed += 1
          await this.frontier.fail(row.id, err.message || err)
          this.emit('crawl:page-failed', { url: row.url, error: String(err.message || err), depth: row.depth })
          await this._noteDomainFailure(domain, err.message || err)
          return
        }
      }

      this.stats.bytes += res.bytes || 0
      this.domainFailures.set(domain, 0)
      if (!res.ok) {
        this.stats.pagesFailed += 1
        await this.frontier.fail(row.id, 'HTTP ' + res.status)
        this.emit('crawl:page-failed', { url: row.url, status: res.status, depth: row.depth })
        await this._noteDomainFailure(domain, 'HTTP ' + res.status)
        return
      }

      if (!isHtmlResponse(res)) {
        this.stats.pagesFailed += 1
        await this.frontier.skip(row.id, '非 HTML 响应: ' + res.contentType)
        this.emit('crawl:page-failed', { url: row.url, reason: 'content-type', contentType: res.contentType })
        return
      }

      const pageText = String(htmlToText(res.text)).slice(0, 4000)
      const qTitle = (function () { const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(res.text); return m ? htmlToText(m[1]).trim() : '' })()
      const qH1 = (function () { const m = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(res.text); return m ? htmlToText(m[1]).trim() : '' })()
      const qDesc = (function () { const m = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)/i.exec(res.text); return m ? m[1] : '' })()
      const pageRel = scorePageRelevance({ title: qTitle, h1: qH1, description: qDesc, text: pageText, url: res.finalUrl }, this.config.matchTerms)
      // 正文太少(可能是 JS 页)时不判定,交给浏览器兜底或正常解析
      if ((row.depth || 0) > 0 && pageText.length > 200 && this.config.matchTerms && this.config.matchTerms.length && pageRel < (this.config.pageRelevanceThreshold || 0.12)) {
        this.stats.pagesFetched += 1
        this.stats.pagesSkippedIrrelevant += 1
        try { this.onPage({ url: res.finalUrl, depth: row.depth, parentUrl: row.parentUrl, status: 200, images: 0, skipped: 'irrelevant' }) } catch { /* ignore */ }
        this.emit('crawl:page-skipped', { url: res.finalUrl, depth: row.depth, relevance: pageRel, reason: 'irrelevant' })
        await this.frontier.done(row.id)
        return
      }
      this.stats.pagesFetched += 1
      let pageHtml = res.text
      const canRender = this.config.useBrowserFallback && this.stats.browserRenders < (this.config.maxBrowserRenders || 20)
      const thin = isThinHtml(pageHtml, { minText: this.config.thinMinText })
      const dynamic = looksDynamic(pageHtml)
      if (canRender && (thin || dynamic)) {
        const html = await this._renderPage(res.finalUrl)
        if (html && html.length > pageHtml.length) pageHtml = html
      }
      let parsed = parseHtml(pageHtml, res.finalUrl)
      let assets = dedupeAssets(extractImages(parsed, res.finalUrl))
      // 静态抓取没拿到图片、但页面明显依赖 JS:再用浏览器试一次
      if (assets.length === 0 && canRender && !thin && looksDynamic(pageHtml)) {
        const html = await this._renderPage(res.finalUrl)
        if (html && html !== pageHtml) {
          pageHtml = html
          parsed = parseHtml(pageHtml, res.finalUrl)
          assets = dedupeAssets(extractImages(parsed, res.finalUrl))
        }
      }
      const fresh = []
      for (const a of assets) {
        if (this.seenImages.has(a.imageUrl)) { this.stats.imagesDuplicated += 1; continue }
        this.seenImages.add(a.imageUrl)
        this.stats.imagesDiscovered += 1
        fresh.push(a)
        this.emit('image:discovered', { asset: a, page: res.finalUrl })
        try { this.onImage(a) } catch { /* 入库失败不阻塞抓取 */ }
      }
      try { this.onPage({ url: res.finalUrl, depth: row.depth, parentUrl: row.parentUrl, status: 200, images: fresh.length }) } catch { /* ignore */ }
      this.emit('crawl:page-fetched', { url: res.finalUrl, status: res.status, depth: row.depth, images: fresh.length, bytes: res.bytes })

      if (row.depth < this.config.maxDepth && this.frontier.size < this.frontier.maxQueue) {
        const links = discoverLinks(parsed, res.finalUrl, row.depth, {
          allowedHosts: this.config.allowedDomains,
          maxDepth: this.config.maxDepth,
          scope: { subdomains: this.config.allowSubdomains !== false },
        })
        const noRecurse = new Set((this.config.noRecurseDomains || []).map((d) => String(d).toLowerCase()))
        for (const l of links) {
          if (!this._allowedByPatterns(l.url)) continue
          const lh = String(hostOf(l.url) || '').toLowerCase()
          if (noRecurse.has(lh) || [...noRecurse].some((d) => lh.endsWith('.' + d))) continue
          const add = await this.frontier.add({
            url: l.url, normalizedUrl: l.url, parentUrl: res.finalUrl,
            depth: l.depth, priority: l.priority, domain: hostOf(l.url),
          })
          if (add.inserted) this.emit('crawl:page-discovered', { url: l.url, depth: l.depth, parentUrl: res.finalUrl, reason: l.reason })
        }
      }
      await this.frontier.done(row.id)
      this.emit('crawler:stats', this.snapshot())
    } finally {
      this.activeByDomain.set(domain, Math.max(0, (this.activeByDomain.get(domain) || 1) - 1))
      this._wake()
    }
  }

  /** 同一域名连续失败后停止继续探索该域名,把预算让给其他来源 */
  async _noteDomainFailure(domain, reason) {
    const limit = this.config.domainFailureLimit || 3
    const n = (this.domainFailures.get(domain) || 0) + 1
    this.domainFailures.set(domain, n)
    if (n < limit) return
    let dropped = 0
    for (const row of this.frontier.rows.values()) {
      if (row.domain !== domain || row.status !== 'pending') continue
      await this.frontier.filter(row.id, '域名连续失败 ' + n + ' 次,停止探索: ' + String(reason || '').slice(0, 60))
      dropped += 1
    }
    if (dropped) this.emit('crawl:domain-dropped', { domain, failures: n, dropped, reason: String(reason || '') })
  }

  async _renderPage(url) {
    try {
      const rendered = await renderHtml(url, {
        waitMs: this.config.browserWaitMs,
        taskId: this.taskId,
        isCancelled: () => this.state === 'cancelled',
        onEvent: (type, data) => this.emit(type, data),
      })
      this.stats.browserRenders += 1
      this.emit('crawl:browser-rendered', { url, images: (rendered && rendered.images) || 0 })
      return (rendered && rendered.html) || ''
    } catch (err) {
      this.stats.browserFailures += 1
      this.emit('crawl:browser-failed', { url, error: String(err.message || err).slice(0, 200) })
      return ''
    }
  }

  _allowedByPatterns(url) {
    const inc = this.config.includePatterns || []
    const exc = this.config.excludePatterns || []
    for (const p of exc) { try { if (new RegExp(p).test(url)) return false } catch { /* 忽略非法正则 */ } }
    if (!inc.length) return true
    for (const p of inc) { try { if (new RegExp(p).test(url)) return true } catch { /* ignore */ } }
    return false
  }

  snapshot() {
    const fstats = this.frontier.stats()
    const elapsed = this.stats.startedAt ? Date.now() - this.stats.startedAt : 0
    return Object.assign({}, this.stats, fstats, {
      pagesDiscovered: fstats.discovered,
      state: this.state,
      elapsedMs: elapsed,
      pagesPerSecond: elapsed > 0 ? +(this.stats.pagesFetched / (elapsed / 1000)).toFixed(2) : 0,
      activeByDomain: Object.fromEntries(this.activeByDomain),
    })
  }
}
