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
]

let proc = null
let port = 0
let profile = null

// 退出时一定要带走无头浏览器,否则会在后台留下大量无窗口 msedge 进程
function killTree(pid) {
  if (!pid) return
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    else process.kill(-pid, 'SIGKILL')
  } catch { /* 进程可能已退出 */ }
}

function cleanup() {
  if (proc && proc.pid) killTree(proc.pid)
  proc = null
  port = 0
  if (profile) {
    try { fs.rmSync(profile, { recursive: true, force: true }) } catch { /* 文件被占用时忽略 */ }
    profile = null
  }
}

process.once('exit', cleanup)
process.once('SIGINT', function () { cleanup(); process.exit(130) })
process.once('SIGTERM', function () { cleanup(); process.exit(143) })

export async function closeBrowser() { cleanup() }

function freePort() {
  return new Promise(function (resolve, reject) {
    const srv = net.createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', function () {
      const p = srv.address().port
      srv.close(function () { resolve(p) })
    })
  })
}

function findBrowser() {
  for (const p of EDGE_CANDIDATES) if (fs.existsSync(p)) return p
  return null
}

async function httpJson(url, method) {
  const r = await fetch(url, { method: method || 'GET' })
  const t = await r.text()
  try { return JSON.parse(t) } catch (e) { return null }
}

export async function ensureBrowser(timeoutMs) {
  if (proc && port) {
    const v = await httpJson('http://127.0.0.1:' + port + '/json/version').catch(function () { return null })
    if (v) return port
  }
  const exe = findBrowser()
  if (!exe) throw new Error('没找到 Edge/Chrome,无法启用浏览器通道')
  cleanup()
  port = await freePort()
  profile = path.join(os.tmpdir(), 'imagehunter-browser-' + process.pid + '-' + port)
  fs.mkdirSync(profile, { recursive: true })
  const headless = !process.env.IH_VISIBLE
  const args = [
    '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-features=Translate,BackForwardCache',
    '--disable-blink-features=AutomationControlled',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profile,
    '--window-size=1280,900',
    'about:blank',
  ]
  if (headless) args.unshift('--headless=new')
  proc = spawn(exe, args, { stdio: 'ignore', detached: false })
  proc.unref && proc.unref()
  proc.once('exit', function () { proc = null; port = 0 })
  const deadline = Date.now() + (timeoutMs || 20000)
  while (Date.now() < deadline) {
    const v = await httpJson('http://127.0.0.1:' + port + '/json/version').catch(function () { return null })
    if (v) return port
    await new Promise(function (r) { setTimeout(r, 300) })
  }
  throw new Error('浏览器内核启动超时')
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = [] }
  static connect(url) {
    return new Promise(function (resolve, reject) {
      const ws = new WebSocket(url)
      const cdp = new CDP(ws)
      ws.onopen = function () { resolve(cdp) }
      ws.onerror = function (e) { reject(new Error('CDP 连接失败')) }
      ws.onmessage = function (ev) {
        let msg
        try { msg = JSON.parse(ev.data) } catch (e) { return }
        if (msg.id && cdp.pending.has(msg.id)) {
          const p = cdp.pending.get(msg.id)
          cdp.pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message))
          else p.resolve(msg.result)
        } else if (msg.method) {
          cdp.handlers.forEach(function (h) { h(msg) })
        }
      }
    })
  }
  send(method, params) {
    const id = ++this.id
    const self = this
    return new Promise(function (resolve, reject) {
      self.pending.set(id, { resolve: resolve, reject: reject })
      self.ws.send(JSON.stringify({ id: id, method: method, params: params || {} }))
      setTimeout(function () {
        if (self.pending.has(id)) { self.pending.delete(id); reject(new Error(method + ' 超时')) }
      }, 30000)
    })
  }
  close() { try { this.ws.close() } catch (e) {} }
}

/** 在真实浏览器里打开页面并执行表达式(可 await),返回 JSON 结果 */
export async function withPage(url, expression, opts) {
  opts = opts || {}
  const p = await ensureBrowser()
  const target = await httpJson('http://127.0.0.1:' + p + '/json/new?' + encodeURIComponent('about:blank'), 'PUT')
  if (!target || !target.webSocketDebuggerUrl) throw new Error('无法创建浏览器标签页')
  const cdp = await CDP.connect(target.webSocketDebuggerUrl)
  try {
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Page.navigate', { url: url })
    await new Promise(function (r) { setTimeout(r, opts.wait || 3500) })
    const res = await cdp.send('Runtime.evaluate', {
      expression: expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    })
    if (res && res.exceptionDetails) throw new Error('页面执行出错: ' + (res.exceptionDetails.text || 'unknown'))
    return res && res.result ? res.result.value : null
  } finally {
    cdp.close()
    fetch('http://127.0.0.1:' + p + '/json/close/' + target.id).catch(function () {})
  }
}
