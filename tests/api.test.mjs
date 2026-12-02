import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const ROOT = path.resolve(import.meta.dirname, '..')

function fixtureSite() {
  const srv = http.createServer((req, res) => {
    const send = (b) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(b) }
    if (req.url === '/') return send('<a href="/a.html">a</a><a href="/b.html">b</a><img src="/i/1.jpg">')
    if (req.url === '/a.html') return send('<img src="/i/2.png"><a href="/a1.html">a1</a>')
    if (req.url === '/a1.html') return send('<img src="/i/3.gif">')
    if (req.url === '/b.html') return send('<img src="/i/4.webp">')
    if (req.url.startsWith('/i/')) { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.end('fake'); return }
    res.writeHead(404); res.end('no')
  })
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })))
}

function waitServer(port, timeoutMs) {
  const t0 = Date.now()
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const r = await fetch('http://127.0.0.1:' + port + '/api/system/health')
        if (r.ok) return resolve(true)
      } catch { /* not ready */ }
      if (Date.now() - t0 > timeoutMs) return reject(new Error('服务启动超时'))
      setTimeout(tick, 150)
    }
    tick()
  })
}

async function api(port, p, opts) {
  const r = await fetch('http://127.0.0.1:' + port + p, opts)
  const body = await r.json()
  if (!r.ok || body.ok === false) throw new Error('API ' + p + ' 失败: ' + JSON.stringify(body))
  return body.data
}
const post = (port, p, payload) => api(port, p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload || {}) })

test('HTTP API 端到端:建任务→启动→完成→图片→下载→删除', async (t) => {
  const site = await fixtureSite()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-api-'))
  const port = 8900 + Math.floor(Math.random() * 60)
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PORT: String(port), IH_DB: path.join(dir, 'api.db'), IH_ALLOW_PRIVATE: '1' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let procOut = ''
  child.stdout.on('data', (d) => { procOut += d })
  child.stderr.on('data', (d) => { procOut += d })
  t.after(() => { try { child.kill() } catch { /* ignore */ } try { site.srv.close() } catch { /* ignore */ } try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })

  await waitServer(port, 15000)

  const health = await api(port, '/api/system/health')
  assert.equal(health.status, 'ok')

  const task = await post(port, '/api/tasks', {
    name: 'api-e2e', mode: 'site',
    config: { seedUrls: ['http://127.0.0.1:' + site.port + '/'], maxDepth: 2, concurrency: 2, minIntervalMs: 0, respectRobots: false },
  })
  assert.equal(task.status, 'CREATED')
  await post(port, '/api/tasks/' + task.id + '/start')

  const deadline = Date.now() + 20000
  let status = ''
  while (Date.now() < deadline) {
    const s = await api(port, '/api/tasks/' + task.id + '/stats')
    status = s.status
    if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(status)) break
    await new Promise((r) => setTimeout(r, 200))
  }
  assert.equal(status, 'COMPLETED', '任务应完成;服务输出:' + procOut.slice(-300))

  const assets = await api(port, '/api/assets?taskId=' + task.id + '&limit=10')
  assert.equal(assets.total, 4)

  const queue = await api(port, '/api/tasks/' + task.id + '/queue?limit=20')
  assert.ok(queue.items.some((u) => u.status === 'done'))
  assert.ok(queue.items.filter((u) => u.status === 'done').length >= 4)

  // 下载:夹具返回的假字节不是图片,应失败但 API 正常
  const dl = await post(port, '/api/assets/batch-download', { ids: assets.items.slice(0, 2).map((a) => a.id) })
  assert.equal(dl.failed, 2)

  await api(port, '/api/tasks/' + task.id, { method: 'DELETE' })
  await assert.rejects(api(port, '/api/tasks/' + task.id))

  const stats = await api(port, '/api/system/stats')
  assert.ok(stats.assets)
})
