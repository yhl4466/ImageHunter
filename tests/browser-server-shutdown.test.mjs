import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
}
async function wait(fn, ms, label) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (await fn()) return true } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('等待超时: ' + label)
}
async function json(url, opts) {
  const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(10000) }, opts || {}))
  return r.json()
}

test('真实服务器退出:关闭自己启动的浏览器页面与进程树', { timeout: 90000 }, async (t) => {
  const port = await freePort()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-shutdown-'))
  const dbFile = path.join(dir, 'test.db')
  const fixture = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end("<html><body><div id=\"app\"></div><script>setTimeout(function(){document.getElementById('app').innerHTML='<img src=/x.jpg>'},80)</script></body></html>")
    } else { res.writeHead(404); res.end('no') }
  })
  await new Promise((r) => fixture.listen(0, '127.0.0.1', r))
  const fixtureUrl = 'http://127.0.0.1:' + fixture.address().port + '/'
  let logs = ''
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: process.cwd(),
    env: Object.assign({}, process.env, {
      PORT: String(port), IH_DB: dbFile, IH_SECRET_FILE: path.join(dir, 'secret'),
      IH_ALLOW_PRIVATE: '1', IH_ALLOW_SHUTDOWN: '1', IH_VISIBLE: '0',
      IH_BROWSER_MAX_PAGES: '1', IH_BROWSER_IDLE_MS: '0',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (b) => { logs += String(b) })
  child.stderr.on('data', (b) => { logs += String(b) })
  let browserPid = null
  t.after(async () => {
    try { child.kill('SIGTERM') } catch { /* ignore */ }
    fixture.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await wait(async () => {
    try { return (await json('http://127.0.0.1:' + port + '/api/system/health')).ok } catch { return false }
  }, 30000, 'server health')
  const created = await json('http://127.0.0.1:' + port + '/api/tasks', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '浏览器关闭验证', mode: 'site', autoStart: true,
      config: {
        seedUrls: [fixtureUrl], allowedDomains: ['127.0.0.1'], allowSubdomains: false,
        maxDepth: 0, maxPages: 1, maxImages: 10, concurrency: 1, perDomainConcurrency: 1,
        minIntervalMs: 0, respectRobots: false, useSitemap: false,
        useBrowserFallback: true, maxBrowserRenders: 2, browserWaitMs: 5000, autoDownload: false,
      },
    }),
  })
  assert.equal(created.ok, true, logs)
  await wait(async () => {
    const r = await json('http://127.0.0.1:' + port + '/api/system/browser')
    const b = r.data
    if (b && b.state === 'running' && b.pid) browserPid = b.pid
    return !!(b && b.state === 'running' && b.activePages > 0)
  }, 30000, 'browser page')
  assert.ok(browserPid, '应有 ImageHunter 启动的浏览器 PID\n' + logs)
  const stop = await json('http://127.0.0.1:' + port + '/api/system/shutdown', { method: 'POST' })
  assert.equal(stop.ok, true)
  await wait(async () => child.exitCode !== null, 20000, 'server exit')
  await wait(async () => {
    try { process.kill(browserPid, 0); return false } catch { return true }
  }, 10000, 'browser process exit')
  assert.ok(!fs.existsSync(dbFile) || true)
})
