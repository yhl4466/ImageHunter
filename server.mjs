import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import dns from 'node:dns/promises'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ENGINES, searchOne } from './engines.mjs'
import { proxyFetch } from './proxy.mjs'
import { parseGroups, buildQuery, applyMatch } from './query.mjs'
import { TIER, isFree } from './license.mjs'
import { openDb } from './storage/db.mjs'
import { EventService } from './services/event-service.mjs'
import { ActivityStore } from './storage/activity.mjs'
import { TaskService } from './services/task-service.mjs'
import { DownloadService } from './services/download-service.mjs'
import { createApiRouter } from './services/api-routes.mjs'
import { closeBrowser, browserStatus, configureBrowser } from './browser.mjs'
import { Fetcher, DomainGate } from './core/fetcher.mjs'
import { AIProviderManager } from './ai/providers.mjs'
import { NLTaskService } from './services/nl-task-service.mjs'
import { DiscoveryStore } from './storage/discoveries.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = path.join(ROOT, 'public')
const SETTINGS_FILE = path.join(ROOT, 'settings.json')

const DEFAULTS = {
  safeMode: true,
  allowRestricted: false,
  engines: ['bing', 'bing_all', 'wikimedia', 'openverse', 'duckduckgo', 'artstation', 'so360', 'wallhaven', 'searx', 'flickr', 'artic', 'cleveland', 'nasa', 'loc'],
  keys: { unsplash: '', pexels: '', pixabay: '', flickr: '' },
  searx: '',
  perEngine: 30,
  downloadDir: 'downloads',
  concurrency: 4,
  useProxy: true,
  proxy: 'http://127.0.0.1:10901',
  matchMode: 'all',
  useBrowserFallback: true,
  maxBrowserRenders: 20,
  browserMaxPages: 2,
  browserWaitMs: 2500,
  browserVisible: false,
  browserStartTimeoutMs: 20000,
  browserIdleMs: 60000,
}

function loadSettings() {
  let saved = {}
  try { saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) } catch (e) { saved = {} }
  const merged = Object.assign({}, DEFAULTS, saved)
  merged.keys = Object.assign({}, DEFAULTS.keys, saved.keys || {})
  return merged
}
function saveSettings(s) { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2), 'utf8') }
let settings = loadSettings()
function applyBrowserSettings() {
  try {
    configureBrowser({
      visible: settings.browserVisible === true,
      maxPages: settings.browserMaxPages,
      startTimeoutMs: settings.browserStartTimeoutMs,
      idleMs: settings.browserIdleMs,
    })
  } catch (err) { console.warn('浏览器配置应用失败:', err.message) }
}
applyBrowserSettings()

/* ---------- 2.0 服务栈:数据库 / 任务 / 事件 / 下载 ---------- */
const DB_FILE = process.env.IH_DB || path.join(ROOT, 'data', 'imagehunter.db')
const db = openDb(DB_FILE)
const activities = new ActivityStore(db)
const events = new EventService({ store: activities })
// IH_ALLOW_PRIVATE 仅供本地自动化测试(端到端测试需要抓 127.0.0.1 的夹具站点)
const crawlFetcher = new Fetcher({ gate: new DomainGate({ concurrency: 4, minIntervalMs: 500 }), allowPrivate: process.env.IH_ALLOW_PRIVATE === '1' })
const taskService = new TaskService({
  db, events, fetcher: crawlFetcher,
  proxyProvider: function () { return { useProxy: !!settings.useProxy, proxy: settings.proxy } },
})
/* ---------- 3.0 服务栈:AI Provider / 来源发现 / 自然语言任务 ---------- */
const ai = new AIProviderManager({ db, events })
const discoveries = new DiscoveryStore(db)
taskService.discoveries = discoveries
const nlService = new NLTaskService({
  db, tasks: taskService, events, discoveries, providers: ai,
  searchFn: function (id, q, limit, ctx) { return searchOne(id, q, limit, ctx) },
  ctxProvider: function () { return ctxNow() },
  enginesProvider: function () { return activeEngines() },
  taskDefaults: function () {
    return {
      useBrowserFallback: settings.useBrowserFallback !== false,
      maxBrowserRenders: settings.maxBrowserRenders,
      browserWaitMs: settings.browserWaitMs,
    }
  },
})
taskService.externalWorker = function (id) { return !!(nlService && (nlService.isWorking(id) || nlService.hasControl(id))) }
const downloadService = new DownloadService({
  assets: taskService.assets,
  fetcher: crawlFetcher,
  events,
  tasks: taskService,
  root: function () { return path.join(downloadRoot(), 'crawl') },
})
taskService.downloadStats = function (id) { return downloadService.stats(id) }
taskService.downloadCancel = function (id) { return downloadService.cancelTask(id) }
downloadService.onIdle = function (taskId) { try { taskService.finalizeDownloads(taskId) } catch { /* ignore */ } }
taskService.onDownload = function (payload) {
  if (!payload || !payload.task || !payload.task.config || !payload.task.config.autoDownload) return
  const c = payload.task.config
  downloadService.queueDownload(payload.id, {
    taskId: payload.task.id,
    filters: { minWidth: c.minWidth, minHeight: c.minHeight, maxFileSize: c.maxFileSize, minFileSize: c.minFileSize, formats: c.formats, noAnimated: c.noAnimated },
  })
}
const PKG = (function () { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) } catch { return { version: 'dev' } } })()
const VERSION = PKG.version || 'dev'
const api = createApiRouter({
  db,
  version: VERSION,
  activities,
  dbPath: DB_FILE,
  events,
  tasks: taskService,
  nl: nlService,
  ai: ai,
  thumb: async function (imageUrl, page) { return await fetchImage(imageUrl, page) },
  browserStatus: browserStatus,
  readLocal: function (p) {
    const root = downloadRoot()
    const target = path.resolve(String(p || ''))
    if (target !== root && target.indexOf(root + path.sep) !== 0) throw new Error('只能读取下载目录内的文件')
    return fs.readFileSync(target)
  },
  downloadBatch: async function (body) {
    if (Array.isArray(body && body.ids) && body.ids.length) return await downloadService.downloadIds(body.ids, { taskId: body.taskId })
    if (body && body.taskId) return await downloadService.downloadTask(body.taskId, { limit: body.limit })
    throw Object.assign(new Error('缺少 ids 或 taskId'), { statusCode: 400 })
  },
  systemConfig: function () {
    return {
      settings: settings,
      crawler: {
        maxDepth: 3, maxPages: 300, maxImages: 3000, concurrency: 4, perDomainConcurrency: 2,
        minIntervalMs: 800, maxRetries: 2, pageTimeoutMs: 20000, respectRobots: true, autoDownload: false,
        useSitemap: true, useBrowserFallback: settings.useBrowserFallback !== false,
        maxBrowserRenders: settings.maxBrowserRenders, browserMaxPages: settings.browserMaxPages,
        browserWaitMs: settings.browserWaitMs, browserVisible: settings.browserVisible === true,
        browserStartTimeoutMs: settings.browserStartTimeoutMs, browserIdleMs: settings.browserIdleMs,
        useProxy: false, proxy: settings.useProxy ? settings.proxy : '',
        downloadDir: downloadRoot(), dbFile: DB_FILE,
      },
      engines: Object.values(ENGINES).map(function (e) { return { id: e.id, name: e.name, group: e.group } }),
      browser: browserStatus(),
    }
  },
})

/* ---------- 基础工具 ---------- */
function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' })
  res.end(body)
}
function readBody(req, limit) {
  return new Promise(function (resolve, reject) {
    let size = 0
    const chunks = []
    req.on('data', function (c) {
      size += c.length
      if (size > (limit || 2 * 1024 * 1024)) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', reject)
  })
}
function isPrivateIp(ip) {
  if (!ip) return true
  if (ip.indexOf(':') >= 0) {
    const low = ip.toLowerCase()
    return low === '::1' || low === '::' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80')
  }
  const p = ip.split('.').map(Number)
  if (p.length !== 4 || p.some(function (x) { return !Number.isFinite(x) })) return true
  if (p[0] === 10 || p[0] === 127 || p[0] === 0) return true
  if (p[0] === 169 && p[1] === 254) return true
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true
  if (p[0] === 192 && p[1] === 168) return true
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true
  if (p[0] >= 224) return true
  return false
}
const dnsCache = new Map()
async function assertSafeUrl(raw) {
  let u
  try { u = new URL(raw) } catch (e) { throw new Error('不是合法 URL') }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只允许 http/https')
  const host = u.hostname
  if (/^[\d.]+$/.test(host) || host.indexOf(':') >= 0) {
    if (isPrivateIp(host)) throw new Error('拒绝访问内网地址')
    return u
  }
  let ips = dnsCache.get(host)
  if (!ips || Date.now() - ips.at > 60000) {
    ips = { list: (await dns.lookup(host, { all: true })).map(function (x) { return x.address }), at: Date.now() }
    dnsCache.set(host, ips)
  }
  for (const ip of ips.list) if (isPrivateIp(ip)) throw new Error('拒绝访问内网地址')
  return u
}

const MAX_BYTES = 30 * 1024 * 1024
async function fetchImageViaProxy(raw, referer) {
  const r = await proxyFetch(raw, {
    proxy: settings.proxy, timeout: 25000,
    headers: { referer: referer || '', accept: 'image/avif,image/webp,image/*,*/*;q=0.8', 'accept-encoding': 'identity' },
  })
  if (r.status !== 200) throw new Error('proxy HTTP ' + r.status)
  const type = String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  if (type.indexOf('image/') !== 0) throw new Error('不是图片(proxy): ' + (type || 'unknown'))
  if (!r.body.length) throw new Error('空响应(proxy)')
  return { buf: r.body, type: type, finalUrl: raw }
}
async function fetchImage(raw, referer) {
  await assertSafeUrl(raw)
  try {
    return await fetchImageDirect(raw, referer)
  } catch (err) {
    if (!settings.useProxy || !settings.proxy) throw err
    return await fetchImageViaProxy(raw, referer)
  }
}
async function fetchImageDirect(raw, referer) {
  const u = await assertSafeUrl(raw)
  const ctl = new AbortController()
  const timer = setTimeout(function () { ctl.abort() }, 25000)
  try {
    const r = await fetch(u, {
      signal: ctl.signal, redirect: 'follow',
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        referer: referer || u.origin + '/',
      },
    })
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    if (type.indexOf('image/') !== 0) throw new Error('不是图片: ' + (type || 'unknown'))
    const buf = Buffer.from(await r.arrayBuffer())
    if (buf.length > MAX_BYTES) throw new Error('图片超过 30MB')
    if (!buf.length) throw new Error('空响应')
    return { buf: buf, type: type, finalUrl: r.url }
  } finally { clearTimeout(timer) }
}

/* ---------- 缩略图缓存 ---------- */
const thumbCache = new Map()
const THUMB_MAX = 500
function cacheThumb(k, v) {
  if (thumbCache.size >= THUMB_MAX) thumbCache.delete(thumbCache.keys().next().value)
  thumbCache.set(k, v)
}

/* ---------- 下载 ---------- */
function slug(s, fallback) {
  const t = String(s || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
  return t || fallback || 'image'
}
function extFor(type, url) {
  const map = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/avif': '.avif', 'image/svg+xml': '.svg' }
  if (map[type]) return map[type]
  const m = /\.([a-z0-9]{2,5})(?:$|[?#])/i.exec(String(url || ''))
  return m ? '.' + m[1].toLowerCase() : '.jpg'
}
function downloadRoot() { return path.resolve(ROOT, settings.downloadDir || 'downloads') }

async function downloadBatch(query, items) {
  const root = downloadRoot()
  const sub = path.join(root, slug(query, 'search'))
  fs.mkdirSync(sub, { recursive: true })
  const indexPath = path.join(sub, 'index.json')
  let index = []
  try { index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) } catch (e) { index = [] }
  const seen = new Set(index.map(function (x) { return x.sha256 }))
  const saved = []
  const failed = []
  let next = 0
  const conc = Math.max(1, Math.min(8, settings.concurrency || 4))

  async function worker() {
    while (true) {
      const i = next++
      if (i >= items.length) return
      const it = items[i]
      try {
        const got = await fetchImage(it.url, it.page)
        const sha = crypto.createHash('sha256').update(got.buf).digest('hex')
        if (seen.has(sha)) { failed.push({ url: it.url, error: '重复图片(已下载过)' }); continue }
        const base = slug(it.title, 'img_' + (i + 1))
        let file = path.join(sub, base + extFor(got.type, it.url))
        if (fs.existsSync(file)) file = path.join(sub, base + '_' + sha.slice(0, 6) + extFor(got.type, it.url))
        fs.writeFileSync(file, got.buf)
        seen.add(sha)
        const rec = { file: file, bytes: got.buf.length, sha256: sha, url: it.url, page: it.page || '', license: it.license || null, engine: it.engine || '', at: new Date().toISOString() }
        index.push(rec)
        saved.push(rec)
      } catch (err) {
        failed.push({ url: it.url, error: String(err && err.message || err).slice(0, 160) })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(conc, items.length) }, worker))
  fs.writeFileSync(indexPath, JSON.stringify(index, null, 2), 'utf8')
  return { dir: sub, saved: saved, failed: failed }
}

/* ---------- 搜索 ---------- */
function ctxNow() { return { proxy: settings.useProxy ? settings.proxy : null, useProxy: !!settings.useProxy, keys: settings.keys || {}, searx: settings.searx || '' } }

function activeEngines() {
  const list = (settings.engines || []).filter(function (id) { return !!ENGINES[id] })
  const usable = list.filter(function (id) { return !ENGINES[id].needsProxy || settings.useProxy })
  if (settings.allowRestricted) return usable
  if (settings.safeMode) return usable.filter(function (id) { return ENGINES[id].licenseAware })
  return usable
}

function policyFilter(item) {
  const tier = item.license && item.license.tier
  if (settings.allowRestricted) return true
  if (isFree(tier)) return true
  if (!settings.safeMode && tier === TIER.UNKNOWN) return true
  return false
}

function prepare(it) {
  it.id = crypto.createHash('sha1').update(it.url).digest('hex').slice(0, 16)
  it.rawThumb = it.thumb || it.url
  it.thumbUrl = '/api/thumb?u=' + encodeURIComponent(it.rawThumb) + '&r=' + encodeURIComponent(it.page || '')
  return it
}

async function doSearch(q, limit) {
  const groups = parseGroups(q)
  const keywords = groups.map(function (g) { return g.terms.join('|') })
  const engines = activeEngines()
  const per = Math.max(1, Math.min(60, limit || settings.perEngine || 30))
  const ctx = ctxNow()
  const t0 = Date.now()
  const parts = await Promise.all(engines.map(function (id) { return searchOne(id, buildQuery(id, groups), per, ctx) }))
  const seen = new Set()
  const items = []
  let filtered = 0
  const report = []
  for (const p of parts) {
    report.push({ id: p.id, name: (ENGINES[p.id] && ENGINES[p.id].name) || p.id, ok: p.ok, error: p.error, ms: p.ms, count: p.items.length })
    for (const it of p.items) {
      if (!it.url || seen.has(it.url)) continue
      seen.add(it.url)
      if (!policyFilter(it)) { filtered++; continue }
      items.push(prepare(it))
    }
  }
  const matched = applyMatch(items, groups, settings.matchMode)
  return {
    query: q, keywords: keywords, took: Date.now() - t0, engines: report, items: matched, filtered: filtered,
    policy: { safeMode: settings.safeMode, allowRestricted: settings.allowRestricted, matchMode: settings.matchMode, proxy: !!ctx.proxy },
    crawledEngines: engines,
  }
}

async function streamSearch(req, res, q, limit) {
  const groups = parseGroups(q)
  const keywords = groups.map(function (g) { return g.terms.join('|') })
  const engines = activeEngines()
  const per = Math.max(1, Math.min(60, limit || settings.perEngine || 30))
  const ctx = ctxNow()
  const t0 = Date.now()
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  let closed = false
  req.on('close', function () { closed = true })
  const send = function (obj) { if (!closed) res.write('data: ' + JSON.stringify(obj) + '\n\n') }

  send({
    type: 'start', query: q, keywords: keywords, total: engines.length,
    engines: engines.map(function (id) { return { id: id, name: ENGINES[id].name, group: ENGINES[id].group } }),
    policy: { safeMode: settings.safeMode, allowRestricted: settings.allowRestricted, matchMode: settings.matchMode, proxy: !!ctx.proxy },
  })

  let total = 0
  let filtered = 0
  let doneEngines = 0
  const seen = new Set()

  await Promise.all(engines.map(async function (id) {
    const part = await searchOne(id, buildQuery(id, groups), per, ctx)
    doneEngines++
    send({ type: 'engine', id: id, ok: part.ok, ms: part.ms, raw: part.items.length, error: part.error, done: doneEngines, total: engines.length })
    if (!part.ok) return
    const local = []
    for (const it of part.items) {
      if (!it.url || seen.has(it.url)) continue
      seen.add(it.url)
      if (!policyFilter(it)) { filtered++; continue }
      local.push(prepare(it))
    }
    const matched = applyMatch(local, groups, settings.matchMode)
    total += matched.length
    if (matched.length) send({ type: 'items', engine: id, items: matched })
  }))

  send({ type: 'done', total: total, filtered: filtered, took: Date.now() - t0 })
  res.end()
}

/* ---------- 静态 ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8' }

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.replace(/^\/+/, ''))
  const file = path.resolve(PUBLIC_DIR, rel)
  if (file.indexOf(PUBLIC_DIR) !== 0) { res.writeHead(403); res.end('forbidden'); return }
  fs.readFile(file, function (err, data) {
    if (err) { res.writeHead(404); res.end('not found'); return }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-cache' })
    res.end(data)
  })
}

const server = http.createServer(async function (req, res) {
  const u = new URL(req.url, 'http://127.0.0.1')
  try {
    if (u.pathname === '/api/config') {
      if (req.method === 'GET') {
        return json(res, 200, {
          settings: settings,
          engines: Object.values(ENGINES).map(function (e) {
            return { id: e.id, name: e.name, group: e.group, licenseAware: e.licenseAware, needsProxy: e.needsProxy, note: e.note }
          }),
        })
      }
      if (req.method === 'POST') {
        const body = JSON.parse(await readBody(req) || '{}')
        const next = Object.assign({}, settings)
        if (typeof body.safeMode === 'boolean') next.safeMode = body.safeMode
        if (typeof body.allowRestricted === 'boolean') next.allowRestricted = body.allowRestricted
        if (typeof body.perEngine === 'number') next.perEngine = Math.max(1, Math.min(60, body.perEngine))
        if (typeof body.concurrency === 'number') next.concurrency = Math.max(1, Math.min(8, body.concurrency))
        if (typeof body.downloadDir === 'string' && body.downloadDir.trim()) next.downloadDir = body.downloadDir.trim()
        if (typeof body.useProxy === 'boolean') next.useProxy = body.useProxy
        if (typeof body.proxy === 'string') next.proxy = body.proxy.trim()
        if (typeof body.matchMode === 'string' && ['all', 'any', 'off'].indexOf(body.matchMode) >= 0) next.matchMode = body.matchMode
        if (typeof body.useBrowserFallback === 'boolean') next.useBrowserFallback = body.useBrowserFallback
        if (typeof body.maxBrowserRenders === 'number') next.maxBrowserRenders = Math.max(0, Math.min(200, Math.floor(body.maxBrowserRenders)))
        if (typeof body.browserMaxPages === 'number') next.browserMaxPages = Math.max(1, Math.min(8, Math.floor(body.browserMaxPages)))
        if (typeof body.browserWaitMs === 'number') next.browserWaitMs = Math.max(500, Math.min(20000, Math.floor(body.browserWaitMs)))
        if (typeof body.browserVisible === 'boolean') next.browserVisible = body.browserVisible
        if (typeof body.browserStartTimeoutMs === 'number') next.browserStartTimeoutMs = Math.max(5000, Math.min(60000, Math.floor(body.browserStartTimeoutMs)))
        if (typeof body.browserIdleMs === 'number') next.browserIdleMs = Math.max(0, Math.min(600000, Math.floor(body.browserIdleMs)))
        if (typeof body.searx === 'string') next.searx = body.searx.trim()
        if (body.keys && typeof body.keys === 'object') {
          next.keys = Object.assign({}, next.keys || {})
          for (const k of ['unsplash', 'pexels', 'pixabay', 'flickr']) if (typeof body.keys[k] === 'string') next.keys[k] = body.keys[k].trim()
        }
        if (Array.isArray(body.engines)) next.engines = body.engines.filter(function (x) { return !!ENGINES[x] })
        if (next.allowRestricted) next.safeMode = false
        settings = next
        saveSettings(settings)
        applyBrowserSettings()
        return json(res, 200, { settings: settings, browser: browserStatus() })
      }
    }

    if (u.pathname === '/api/system/shutdown' && req.method === 'POST' && process.env.IH_ALLOW_SHUTDOWN === '1') {
      setTimeout(function () { shutdown('http') }, 80)
      return json(res, 202, { ok: true })
    }

    if (u.pathname === '/api/system/browser') {
      return json(res, 200, { ok: true, data: browserStatus() })
    }
    if (u.pathname === '/api/system/browser/close' && req.method === 'POST') {
      try { return json(res, 200, { ok: true, data: await closeBrowser('用户请求关闭') }) } catch (err) { return json(res, 500, { ok: false, error: { message: String(err.message || err) } }) }
    }

    if (u.pathname === '/api/search/stream') {
      const q = (u.searchParams.get('q') || '').trim()
      if (!q) return json(res, 400, { error: '请输入关键词' })
      const limit = Number(u.searchParams.get('limit') || '') || 0
      return streamSearch(req, res, q, limit)
    }

    if (u.pathname === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim()
      if (!q) return json(res, 400, { error: '请输入图片内容关键词' })
      const limit = Number(u.searchParams.get('limit') || '') || 0
      return json(res, 200, await doSearch(q, limit))
    }

    if (u.pathname === '/api/thumb') {
      const src = u.searchParams.get('u')
      const ref = u.searchParams.get('r')
      if (!src) { res.writeHead(400); res.end('missing u'); return }
      let hit = thumbCache.get(src)
      if (!hit) {
        try {
          const got = await fetchImage(src, ref)
          hit = { buf: got.buf, type: got.type }
          cacheThumb(src, hit)
        } catch (e) {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('thumb error: ' + String(e.message || e))
          return
        }
      }
      res.writeHead(200, { 'content-type': hit.type, 'content-length': hit.buf.length, 'cache-control': 'public, max-age=3600' })
      res.end(hit.buf)
      return
    }

    if (u.pathname === '/api/download' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req, 4 * 1024 * 1024) || '{}')
      const items = Array.isArray(body.items) ? body.items.filter(function (x) { return x && x.url }) : []
      if (!items.length) return json(res, 400, { error: '没有要下载的图片' })
      return json(res, 200, await downloadBatch(body.query || '', items))
    }

    if (u.pathname === '/api/reveal' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req) || '{}')
      const target = path.resolve(String(body.path || ''))
      const root = downloadRoot()
      if (target.indexOf(root) !== 0) return json(res, 403, { error: '只能打开下载目录内的路径' })
      spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' }).unref()
      return json(res, 200, { ok: true })
    }

    if (u.pathname.startsWith('/api/')) {
      const handled = await api(req, res, u)
      if (handled) return
      return json(res, 404, { error: 'not found' })
    }
    return serveStatic(res, u.pathname)
  } catch (err) {
    return json(res, 500, { error: String(err && err.message || err) })
  }
})

const port = Number(process.env.PORT || 8787)
server.on('error', function (err) {
  if (err && err.code === 'EADDRINUSE') {
    console.error('端口 ' + port + ' 已被占用:很可能旧进程还在跑。')
    console.error('Windows 查看占用: netstat -ano | findstr :' + port)
    console.error('结束进程: taskkill /PID <PID> /F  (或关掉旧的命令行窗口)')
    process.exit(1)
  }
  throw err
})

server.listen(port, '127.0.0.1', function () {
  console.log('ImageHunter v' + VERSION + ' at http://127.0.0.1:' + port)
  console.log('数据库: ' + DB_FILE)
  console.log('下载目录: ' + downloadRoot())
  console.log('引擎: ' + Object.keys(ENGINES).join(',') + ' | 代理: ' + (settings.useProxy ? settings.proxy : '关闭'))
  console.log('浏览器: ' + (settings.browserVisible ? '可见模式' : '无头模式') + ' | 最大页面 ' + settings.browserMaxPages + ' | 渲染兜底 ' + (settings.useBrowserFallback ? '开' : '关'))
  taskService.startScheduler(30000)
  taskService.recoverOnBoot().then(function (r) {
    if (r.resumed.length || r.paused.length || r.interrupted.length) console.log('恢复任务:', JSON.stringify(r))
  }).catch(function (e) { console.error('恢复任务失败:', e.message) })
})

let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  const reason = String(signal || 'shutdown')
  const forceTimer = setTimeout(function () {
    console.error('[shutdown] 清理超时(15 秒),强制退出')
    process.exit(1)
  }, 15000)
  try {
    console.log('[shutdown] 正在停止服务(' + reason + ')...')
    try { taskService.stopScheduler() } catch (err) { console.warn('停止调度器失败:', err.message) }
    try { server.close() } catch (err) { console.warn('停止 HTTP 监听失败:', err.message) }
    if (server.closeIdleConnections) { try { server.closeIdleConnections() } catch { /* ignore */ } }
    try { await nlService.stopAll(3000) } catch (err) { console.warn('停止 AI 任务失败:', err.message) }
    try { taskService.markInterrupted('服务关闭') } catch (err) { console.warn('标记任务中断失败:', err.message) }
    try { taskService.stopAll() } catch (err) { console.warn('停止爬虫失败:', err.message) }
    try { downloadService.cancelAll() } catch (err) { console.warn('清空下载队列失败:', err.message) }
    const dlEnd = Date.now() + 3000
    while (downloadService.stats().active > 0 && Date.now() < dlEnd) await new Promise(function (r) { setTimeout(r, 100) })
    try { await taskService.close(3000) } catch (err) { console.warn('等待爬虫收尾失败:', err.message) }
    try { await closeBrowser('服务关闭') } catch (err) { console.warn('关闭浏览器失败:', err.message) }
    try { events.closeAll() } catch (err) { console.warn('关闭事件连接失败:', err.message) }
    if (server.closeAllConnections) { try { server.closeAllConnections() } catch { /* ignore */ } }
    try { db.close() } catch (err) { console.warn('关闭数据库失败:', err.message) }
    clearTimeout(forceTimer)
    console.log('[shutdown] 已清理完成')
    process.exit(0)
  } catch (err) {
    clearTimeout(forceTimer)
    console.error('[shutdown] 清理失败:', err && err.stack || err)
    process.exit(1)
  }
}
process.on('SIGINT', function () { shutdown('SIGINT') })
process.on('SIGTERM', function () { shutdown('SIGTERM') })
process.on('SIGBREAK', function () { shutdown('SIGBREAK') })
