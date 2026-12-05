import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import os from 'node:os'

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium',
]
const PROFILE_PREFIX = 'imagehunter-browser-'
const DEFAULT_MAX_PAGES = 2
const DEFAULT_START_TIMEOUT = 20000
const DEFAULT_IDLE_MS = 60000

let child = null
let port = 0
let profile = null
let stateName = 'stopped'
let startPromise = null
let closingPromise = null
let startedAt = 0
let lastError = ''
let browserCdp = null
let idleTimer = null
let activePages = 0
let visible = process.env.IH_VISIBLE === '1'
let maxPages = readInt(process.env.IH_BROWSER_MAX_PAGES, DEFAULT_MAX_PAGES, 1, 8)
let startTimeoutMs = readInt(process.env.IH_BROWSER_START_TIMEOUT_MS, DEFAULT_START_TIMEOUT, 5000, 60000)
let idleMs = readInt(process.env.IH_BROWSER_IDLE_MS, DEFAULT_IDLE_MS, 0, 600000)
const waiters = []
const pages = new Map()
const sockets = new Set()
const pageOps = new Set()
const configured = { visible, maxPages, startTimeoutMs, idleMs }

function readInt(value, fallback, lo, hi) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(lo, Math.min(hi, Math.floor(n)))
}
function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms) }) }
function nowIso() { return new Date().toISOString() }
function warn(message) { lastError = String(message || ''); console.warn('[browser] ' + lastError) }
function isPidAlive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true } catch { return false } }

function childPids(pid) {
  if (!pid || process.platform !== 'win32') return []
  try {
    const r = spawnSync('wmic', ['process', 'where', 'ParentProcessId=' + pid, 'get', 'ProcessId', '/format:csv'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
    const out = String((r && r.stdout) || '')
    return out.split(/\r?\n/).map(function (line) {
      const m = /(\d+)\s*$/.exec(line)
      return m ? Number(m[1]) : 0
    }).filter(function (x) { return x && x !== pid })
  } catch { return [] }
}

function killTree(pid) {
  if (!pid) return false
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 })
    else { try { process.kill(-pid, 'SIGKILL') } catch { process.kill(pid, 'SIGKILL') } }
    return true
  } catch (err) { warn('无法结束浏览器进程 ' + pid + ': ' + String(err.message || err)); return false }
}
async function waitPidGone(pid, timeoutMs) {
  const end = Date.now() + (timeoutMs == null ? 3000 : timeoutMs)
  while (pid && isPidAlive(pid) && Date.now() < end) await sleep(100)
  return !pid || !isPidAlive(pid)
}
function freePort() {
  return new Promise(function (resolve, reject) {
    const srv = net.createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', function () { const p = srv.address().port; srv.close(function () { resolve(p) }) })
  })
}
function findBrowser() { for (const p of EDGE_CANDIDATES) if (fs.existsSync(p)) return p; return null }
async function httpJson(url, method, timeoutMs) {
  const r = await fetch(url, { method: method || 'GET', signal: AbortSignal.timeout(timeoutMs || 5000) })
  const text = await r.text()
  if (!r.ok) throw new Error('HTTP ' + r.status)
  try { return JSON.parse(text) } catch { return null }
}
async function health() {
  if (!port) return false
  try { const v = await httpJson('http://127.0.0.1:' + port + '/json/version', 'GET', 1200); return !!(v && v.webSocketDebuggerUrl) } catch { return false }
}
async function listTargets() {
  if (!port) return []
  try { const list = await httpJson('http://127.0.0.1:' + port + '/json/list', 'GET', 3000); return Array.isArray(list) ? list : [] } catch { return [] }
}
function rejectWaiters(message) {
  while (waiters.length) {
    const w = waiters.shift()
    try { w.reject(Object.assign(new Error(message), { code: 'BROWSER_CLOSED' })) } catch { /* ignore */ }
  }
}
function drainWaiters() {
  while (activePages < maxPages && waiters.length) {
    const w = waiters.shift()
    if (w.isCancelled && w.isCancelled()) { try { w.reject(Object.assign(new Error('任务已取消,浏览器页面未执行'), { code: 'BROWSER_CANCELLED' })) } catch { /* ignore */ } ; continue }
    activePages += 1
    w.resolve()
  }
}
function acquirePage(taskId, isCancelled) {
  if (stateName === 'closing' || stateName === 'stopped') return Promise.reject(Object.assign(new Error('浏览器正在关闭'), { code: 'BROWSER_CLOSED' }))
  if (activePages < maxPages) { activePages += 1; return Promise.resolve() }
  return new Promise(function (resolve, reject) {
    if (isCancelled && isCancelled()) { reject(Object.assign(new Error('任务已取消,浏览器页面未执行'), { code: 'BROWSER_CANCELLED' })); return }
    waiters.push({ taskId: String(taskId || 'anonymous'), resolve, reject, isCancelled, enqueuedAt: Date.now() })
  })
}
function releasePage() { activePages = Math.max(0, activePages - 1); drainWaiters(); scheduleIdleClose() }
function clearIdleTimer() { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null } }
function scheduleIdleClose() {
  clearIdleTimer()
  if (!idleMs || stateName !== 'running' || activePages > 0 || waiters.length || pages.size) return
  idleTimer = setTimeout(function () {
    idleTimer = null
    if (activePages === 0 && !waiters.length && !pages.size && stateName === 'running') closeBrowser('空闲超时').catch(function (err) { warn('空闲关闭失败: ' + String(err.message || err)) })
  }, idleMs)
  if (idleTimer.unref) idleTimer.unref()
}
function cleanupStaleProfiles() {
  let entries = []
  try { entries = fs.readdirSync(os.tmpdir(), { withFileTypes: true }) } catch { return }
  for (const ent of entries) {
    if (!ent.isDirectory() || !ent.name.startsWith(PROFILE_PREFIX)) continue
    const m = new RegExp('^' + PROFILE_PREFIX + '(\\d+)-').exec(ent.name)
    if (!m) continue
    const owner = Number(m[1])
    if (owner === process.pid || isPidAlive(owner)) continue
    try { fs.rmSync(path.join(os.tmpdir(), ent.name), { recursive: true, force: true }) } catch { /* 下次再清 */ }
  }
}
function status() {
  return {
    state: stateName, ownerPid: process.pid, pid: child && child.pid ? child.pid : null, port: port || null,
    profile: profile || null, visible: !!visible, maxPages, activePages, queued: waiters.length,
    pages: Array.from(pages.values()).map(function (p) { return { targetId: p.targetId, taskId: p.taskId, createdAt: p.createdAt, closing: !!p.closing } }),
    startedAt: startedAt ? new Date(startedAt).toISOString() : null, lastError: lastError || null,
    configured: Object.assign({}, configured), idleMs,
  }
}
export function browserStatus() { return status() }
export function configureBrowser(opts) {
  const o = opts || {}
  if (process.env.IH_VISIBLE === '1') visible = true
  else if (typeof o.visible === 'boolean') visible = o.visible
  if (o.maxPages != null) maxPages = readInt(o.maxPages, maxPages, 1, 8)
  if (o.startTimeoutMs != null) startTimeoutMs = readInt(o.startTimeoutMs, startTimeoutMs, 5000, 60000)
  if (o.idleMs != null) idleMs = readInt(o.idleMs, idleMs, 0, 600000)
  configured.visible = visible; configured.maxPages = maxPages; configured.startTimeoutMs = startTimeoutMs; configured.idleMs = idleMs
  return status()
}
class CDP {
  constructor(ws, label) {
    this.ws = ws; this.label = label || 'page'; this.id = 0; this.pending = new Map(); this.closed = false; this.closeWaiters = []
    const self = this
    ws.addEventListener('message', function (ev) {
      let msg; try { msg = JSON.parse(ev.data) } catch { return }
      if (msg.id && self.pending.has(msg.id)) {
        const p = self.pending.get(msg.id); self.pending.delete(msg.id)
        if (msg.error) p.reject(new Error(self.label + ' ' + (msg.error.message || 'CDP 错误'))); else p.resolve(msg.result)
      }
    })
    ws.addEventListener('close', function () {
      self.closed = true
      for (const p of self.pending.values()) p.reject(new Error(self.label + ' 连接已关闭'))
      self.pending.clear()
      const list = self.closeWaiters.splice(0); list.forEach(function (fn) { try { fn() } catch { /* ignore */ } })
    })
    ws.addEventListener('error', function () {
      for (const p of self.pending.values()) p.reject(new Error(self.label + ' 连接错误'))
      self.pending.clear()
    })
  }
  static connect(url, label, timeoutMs) {
    return new Promise(function (resolve, reject) {
      let settled = false
      const ws = new WebSocket(url)
      const timer = setTimeout(function () { if (!settled) { settled = true; try { ws.close() } catch { /* ignore */ } ; reject(new Error('CDP 连接超时')) } }, timeoutMs || 10000)
      ws.addEventListener('open', function () { if (settled) return; settled = true; clearTimeout(timer); resolve(new CDP(ws, label)) })
      ws.addEventListener('error', function () { if (settled) return; settled = true; clearTimeout(timer); reject(new Error('CDP 连接失败')) })
    })
  }
  send(method, params, timeoutMs) {
    const self = this
    if (this.closed) return Promise.reject(new Error(this.label + ' 连接已关闭'))
    const id = ++this.id
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () { if (self.pending.has(id)) { self.pending.delete(id); reject(new Error(method + ' 超时')) } }, timeoutMs || 30000)
      self.pending.set(id, { resolve: function (v) { clearTimeout(timer); resolve(v) }, reject: function (e) { clearTimeout(timer); reject(e) } })
      try { self.ws.send(JSON.stringify({ id: id, method: method, params: params || {} })) } catch (err) { clearTimeout(timer); self.pending.delete(id); reject(new Error(method + ' 发送失败: ' + String(err.message || err))) }
    })
  }
  close() {
    const self = this
    if (this.closed) return Promise.resolve()
    return new Promise(function (resolve) {
      const timer = setTimeout(resolve, 1200)
      self.closeWaiters.push(function () { clearTimeout(timer); resolve() })
      try { self.ws.close() } catch { clearTimeout(timer); resolve() }
    })
  }
}
async function getBrowserCdp() {
  if (browserCdp && !browserCdp.closed) return browserCdp
  if (!port) throw new Error('浏览器未启动')
  const ver = await httpJson('http://127.0.0.1:' + port + '/json/version', 'GET', 3000)
  if (!ver || !ver.webSocketDebuggerUrl) throw new Error('无法连接浏览器调试接口')
  browserCdp = await CDP.connect(ver.webSocketDebuggerUrl, 'browser', 8000)
  return browserCdp
}
async function targetGone(id, timeoutMs) {
  const end = Date.now() + (timeoutMs || 2000)
  while (Date.now() < end) {
    const list = await listTargets()
    if (!list.some(function (t) { return t.id === id })) return true
    await sleep(120)
  }
  return false
}
async function closeTarget(target) {
  if (!target || !target.id) return
  const id = target.id
  let last = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await httpJson('http://127.0.0.1:' + port + '/json/close/' + encodeURIComponent(id), 'PUT', 3000) } catch (err) { last = err }
    if (await targetGone(id, 1200)) return
    try { const b = await getBrowserCdp(); await b.send('Target.closeTarget', { targetId: id }, 5000) } catch (err) { last = err }
    if (await targetGone(id, 1200)) return
  }
  throw new Error('页面 Target 关闭失败 ' + id + (last ? ': ' + String(last.message || last) : ''))
}
function spawnBrowser(exe, thisPort, thisProfile) {
  const args = ['--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--disable-features=Translate,BackForwardCache', '--disable-blink-features=AutomationControlled', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + thisPort, '--user-data-dir=' + thisProfile, '--window-size=1280,900']
  if (!visible) args.unshift('--headless=new')
  args.push('about:blank')
  const p = spawn(exe, args, { stdio: 'ignore', detached: false, windowsHide: !visible })
  if (p.unref) p.unref()
  return p
}
export async function ensureBrowser(timeoutMs) {
  if (stateName === 'running' && child && port) { if (await health()) return port; warn('浏览器调试接口失联,准备重启'); await closeBrowser('健康检查失败') }
  if (stateName === 'starting' && startPromise) return startPromise
  if (stateName === 'closing' && closingPromise) { try { await closingPromise } catch { /* ignore */ } }
  if (stateName === 'running') await closeBrowser('重启')
  stateName = 'starting'; clearIdleTimer(); lastError = ''
  startPromise = (async function () {
    cleanupStaleProfiles()
    const exe = findBrowser(); if (!exe) throw new Error('未找到 Edge 或 Chrome,无法启用浏览器渲染')
    const thisPort = await freePort()
    const thisProfile = path.join(os.tmpdir(), PROFILE_PREFIX + process.pid + '-' + thisPort)
    fs.mkdirSync(thisProfile, { recursive: true })
    port = thisPort; profile = thisProfile; startedAt = Date.now()
    const thisChild = spawnBrowser(exe, thisPort, thisProfile)
    child = thisChild
    thisChild.once('error', function (err) { if (child !== thisChild) return; warn('浏览器启动失败: ' + String(err.message || err)); stateName = 'error'; child = null; port = 0 })
    thisChild.once('exit', function (code, signal) {
      if (child !== thisChild) return
      child = null; port = 0
      if (stateName !== 'closing') {
        warn('浏览器进程意外退出 code=' + code + ' signal=' + signal); stateName = 'error'; rejectWaiters('浏览器进程已退出')
        for (const s of Array.from(sockets)) { s.close().catch(function () { /* ignore */ }) }
        sockets.clear()
      }
    })
    const deadline = Date.now() + readInt(timeoutMs, startTimeoutMs, 5000, 60000)
    while (Date.now() < deadline) {
      if (child !== thisChild) throw new Error(lastError || '浏览器进程已退出')
      if (await health()) { stateName = 'running'; return port }
      await sleep(250)
    }
    throw new Error('浏览器启动超时(' + Math.round((Date.now() - startedAt) / 1000) + ' 秒)')
  })()
  try { return await startPromise } catch (err) {
    stateName = 'error'; lastError = String(err.message || err)
    if (child && child.pid) killTree(child.pid)
    await waitPidGone(child && child.pid, 2500)
    child = null; port = 0
    if (profile) { try { fs.rmSync(profile, { recursive: true, force: true }) } catch { /* ignore */ } profile = null }
    throw err
  } finally { startPromise = null }
}
async function closeAllTargets() {
  const list = await listTargets()
  for (const t of list.filter(function (x) { return x.type === 'page' || x.type === 'webview' })) {
    try { await closeTarget(t) } catch (err) { warn('关闭页面失败 ' + t.id + ': ' + String(err.message || err)) }
  }
}
export async function closeBrowser(reason) {
  if (closingPromise) return closingPromise
  closingPromise = (async function () {
    clearIdleTimer(); stateName = 'closing'; rejectWaiters('浏览器正在关闭')
    const activeOps = Array.from(pageOps)
    if (activeOps.length) await Promise.race([Promise.allSettled(activeOps), sleep(3000)])
    await closeAllTargets()
    if (browserCdp && !browserCdp.closed) { try { await browserCdp.send('Browser.close', {}, 3000) } catch { /* 进程清理兜底 */ } }
    const pid = child && child.pid ? child.pid : null
    const kids = pid ? childPids(pid) : []
    if (pid) {
      // 给 Browser.close 一个很短的优雅窗口,然后清理根进程和已记录的子进程;
      // 如果等根进程先退出,crashpad/renderer 子进程可能变成孤儿并锁住 Profile。
      await sleep(300)
      if (isPidAlive(pid)) killTree(pid)
      for (const kid of kids) if (isPidAlive(kid)) killTree(kid)
      if (!(await waitPidGone(pid, 5000))) warn('浏览器进程未在超时内退出,已尝试进程树清理: ' + pid)
      for (const kid of kids) if (isPidAlive(kid)) warn('浏览器子进程未退出: ' + kid)
    }
    for (const s of Array.from(sockets)) { try { await s.close() } catch { /* ignore */ } }
    sockets.clear()
    if (browserCdp) { try { await browserCdp.close() } catch { /* ignore */ } browserCdp = null }
    child = null; port = 0
    const oldProfile = profile; profile = null
    if (oldProfile) {
      let removed = false
      for (let i = 0; i < 12 && !removed; i++) {
        try { fs.rmSync(oldProfile, { recursive: true, force: true }); removed = true } catch { await sleep(400) }
      }
      if (!removed) warn('临时浏览器 Profile 未能删除: ' + oldProfile)
    }
    stateName = 'stopped'; startedAt = 0
    if (reason) lastError = String(reason)
    return status()
  })()
  try { return await closingPromise } finally { closingPromise = null }
}
export function cancelTaskPages(taskId) {
  const id = String(taskId || '')
  if (!id) return
  for (let i = waiters.length - 1; i >= 0; i--) {
    if (waiters[i].taskId !== id) continue
    const w = waiters.splice(i, 1)[0]
    try { w.reject(Object.assign(new Error('任务已取消,浏览器页面未执行'), { code: 'BROWSER_CANCELLED' })) } catch { /* ignore */ }
  }
  for (const p of pages.values()) {
    if (p.taskId !== id || p.closing) continue
    p.closing = true
    closeTarget({ id: p.targetId }).catch(function (err) { warn('取消任务时关闭页面失败: ' + String(err.message || err)) })
  }
}
function cleanupSync() {
  if (child && child.pid) killTree(child.pid)
  if (profile) { try { fs.rmSync(profile, { recursive: true, force: true }) } catch { /* 退出时可能被占用 */ } }
}
process.once('exit', cleanupSync)
async function runPage(url, expression, opts) {
  const o = opts || {}
  const taskId = String(o.taskId || 'anonymous')
  const isCancelled = typeof o.isCancelled === 'function' ? o.isCancelled : null
  const onEvent = typeof o.onEvent === 'function' ? o.onEvent : null
  let target = null
  let cdp = null
  const cleanupErrors = []
  await ensureBrowser(o.startTimeoutMs)
  await acquirePage(taskId, isCancelled)
  try {
    if (isCancelled && isCancelled()) throw Object.assign(new Error('任务已取消'), { code: 'BROWSER_CANCELLED' })
    target = await httpJson('http://127.0.0.1:' + port + '/json/new?' + encodeURIComponent('about:blank'), 'PUT', 5000)
    if (!target || !target.id || !target.webSocketDebuggerUrl) throw new Error('无法创建浏览器标签页')
    pages.set(target.id, { targetId: target.id, taskId, createdAt: nowIso(), closing: false })
    cdp = await CDP.connect(target.webSocketDebuggerUrl, 'page', 10000)
    sockets.add(cdp)
    await cdp.send('Page.enable', {}, 8000)
    await cdp.send('Runtime.enable', {}, 8000)
    await cdp.send('Page.navigate', { url: url }, 20000)
    const waitMs = Math.max(0, Math.min(20000, Number(o.wait) || 3500))
    const end = Date.now() + waitMs
    while (Date.now() < end) {
      if (isCancelled && isCancelled()) throw Object.assign(new Error('任务已取消'), { code: 'BROWSER_CANCELLED' })
      await sleep(Math.min(150, Math.max(1, end - Date.now())))
    }
    if (isCancelled && isCancelled()) throw Object.assign(new Error('任务已取消'), { code: 'BROWSER_CANCELLED' })
    const res = await cdp.send('Runtime.evaluate', { expression: expression, awaitPromise: true, returnByValue: true, userGesture: true }, o.evalTimeoutMs || 30000)
    if (res && res.exceptionDetails) throw new Error('页面执行出错: ' + (res.exceptionDetails.text || 'unknown'))
    return res && res.result ? res.result.value : null
  } finally {
    if (target) { try { await closeTarget(target) } catch (err) { cleanupErrors.push(String(err.message || err)) } pages.delete(target.id) }
    if (cdp) { try { await cdp.close() } catch (err) { cleanupErrors.push(String(err.message || err)) } sockets.delete(cdp) }
    releasePage()
    if (cleanupErrors.length) {
      const msg = cleanupErrors.join('; '); warn('页面清理失败: ' + msg)
      if (onEvent) { try { onEvent('browser:cleanup-failed', { url: url, taskId: taskId, error: msg }) } catch { /* ignore */ } }
    }
  }
}
export async function withPage(url, expression, opts) {
  const operation = runPage(url, expression, opts)
  pageOps.add(operation)
  try { return await operation } finally { pageOps.delete(operation) }
}
