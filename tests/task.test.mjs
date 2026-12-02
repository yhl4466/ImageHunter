import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb, MIGRATIONS } from '../storage/db.mjs'
import { TaskStore, TASK_STATUS } from '../storage/tasks.mjs'
import { AssetStore, hammingHex } from '../storage/assets.mjs'
import { UrlStore } from '../storage/urls.mjs'
import { LogStore } from '../storage/logs.mjs'
import { Fetcher } from '../core/fetcher.mjs'
import { EventService } from '../services/event-service.mjs'
import { TaskService } from '../services/task-service.mjs'

function mkSite(slowMs) {
  let hits = 0
  const srv = http.createServer((req, res) => {
    hits++
    const send = (body) => setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(body)
    }, slowMs || 0)
    if (req.url === '/') return send('<a href="/a.html">a</a><a href="/b.html">b</a><img src="/i/1.jpg">')
    if (req.url === '/a.html') return send('<img src="/i/2.jpg"><a href="/a1.html">a1</a>')
    if (req.url === '/a1.html') return send('<img src="/i/3.jpg">')
    if (req.url === '/b.html') return send('<img src="/i/4.png">')
    if (req.url.startsWith('/i/')) { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.end('img'); return }
    res.writeHead(404); res.end('no')
  })
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, hits: () => hits, port: srv.address().port })))
}

async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now()
  while (Date.now() - t0 < (timeoutMs || 15000)) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('等待超时: ' + (label || ''))
}

test('数据库迁移与任务/资源/日志存取', () => {
  const db = openDb(':memory:')
  const ver = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()
  assert.equal(Number(ver.v), MIGRATIONS[MIGRATIONS.length - 1].version)
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='urls'").get())

  const tasks = new TaskStore(db)
  const t = tasks.create({ name: 'demo', mode: 'site', config: { seedUrls: ['https://example.com'] } })
  assert.equal(t.status, TASK_STATUS.CREATED)
  tasks.setStatus(t.id, TASK_STATUS.RUNNING)
  assert.ok(tasks.get(t.id).startedAt)
  tasks.setStatus(t.id, TASK_STATUS.COMPLETED)
  assert.ok(tasks.get(t.id).completedAt)
  assert.equal(tasks.list().length, 1)

  const urls = new UrlStore(db)
  const id = urls.insert({ taskId: t.id, url: 'https://example.com/a', normalizedUrl: 'https://example.com/a', domain: 'example.com', depth: 0, priority: 100 })
  assert.ok(id > 0)
  urls.update(id, { status: 'running' })
  assert.equal(urls.loadByTask(t.id)[0].status, 'running')
  assert.equal(urls.resetRunning(t.id), 1)
  assert.equal(urls.loadByTask(t.id)[0].status, 'pending')

  const assets = new AssetStore(db)
  const aid = assets.upsert({ taskId: t.id, imageUrl: 'https://example.com/a.jpg', width: 800, height: 600, format: 'JPEG' })
  assets.upsert({ taskId: t.id, imageUrl: 'https://example.com/a.jpg', width: 1024 })
  const list = assets.list({ taskId: t.id })
  assert.equal(list.total, 1)
  assert.equal(list.items[0].width, 1024, 'upsert 应刷新更优尺寸')
  assets.setDownloaded(aid, { localPath: 'downloads/a.jpg', sha256: 'x'.repeat(64), fileSize: 10 })
  assert.equal(assets.stats(t.id).downloaded, 1)
  assert.equal(assets.findBySha('x'.repeat(64)).id, aid)

  const logs = new LogStore(db)
  logs.add({ taskId: t.id, level: 'warn', eventType: 'crawl:page-failed', message: 'boom' })
  assert.equal(logs.list({ taskId: t.id }).total, 1)

  assert.equal(hammingHex('0000', '000f'), 4)
  db.close()
})

test('端到端:创建→运行→暂停→恢复→完成,资源与队列落库', async (t) => {
  const site = await mkSite(60)
  const db = openDb(':memory:')
  const events = new EventService()
  const svc = new TaskService({ db, events, fetcher: new Fetcher({ allowPrivate: true, retries: 0 }) })
  t.after(async () => {
    try { await svc.close(1500) } catch { /* ignore */ }
    try { site.srv.close() } catch { /* ignore */ }
    try { db.close() } catch { /* ignore */ }
  })
  const task = svc.createTask({
    name: 'e2e', mode: 'site',
    config: { seedUrls: ['http://127.0.0.1:' + site.port + '/'], maxDepth: 2, concurrency: 1, perDomainConcurrency: 1, minIntervalMs: 200, respectRobots: false },
  })
  await svc.start(task.id)

  await waitFor(() => svc.getTask(task.id).status === 'RUNNING', 3000, 'running')
  svc.pause(task.id)
  assert.equal(svc.getTask(task.id).status, 'PAUSED')
  const s1 = svc.stats(task.id)
  const fetched1 = s1.live.pagesFetched
  await new Promise((r) => setTimeout(r, 700))
  const fetched2 = svc.stats(task.id).live.pagesFetched
  assert.ok(fetched2 - fetched1 <= 1, '暂停只允许已发出的请求收尾,实际新增 ' + (fetched2 - fetched1))
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(svc.stats(task.id).live.pagesFetched, fetched2, '暂停后不应再发起新请求')

  await svc.resume(task.id)
  await waitFor(() => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(svc.getTask(task.id).status), 20000, 'finish')
  const final = svc.getTask(task.id)
  assert.equal(final.status, 'COMPLETED', JSON.stringify(final.errorMessage || ''))
  assert.ok(final.stats.pagesFetched >= 4, '应抓到 4 个页面,实际 ' + final.stats.pagesFetched)
  assert.equal(final.stats.imagesDiscovered, 4)

  const assets = svc.assets.list({ taskId: task.id })
  assert.equal(assets.total, 4)
  const queue = svc.urls.stats(task.id)
  assert.equal(queue.done, final.stats.pagesFetched)
  assert.equal(queue.pending || 0, 0)
})

test('服务重启:崩溃遗留的 running URL 退回 pending 并自动续跑', async () => {
  const site = await mkSite(0)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-test-'))
  const dbFile = path.join(dir, 'db.sqlite')

  // 第一次:建任务并让它跑起来,模拟崩溃(不等待完成也不 close 任务)
  let db = openDb(dbFile)
  let events = new EventService()
  let svc = new TaskService({ db, events, fetcher: new Fetcher({ allowPrivate: true, retries: 0 }) })
  const task = svc.createTask({
    name: 'recover', mode: 'site',
    config: { seedUrls: ['http://127.0.0.1:' + site.port + '/'], maxDepth: 2, concurrency: 2, minIntervalMs: 0, respectRobots: false },
  })
  await svc.start(task.id)
  await waitFor(() => svc.urls.stats(task.id).done >= 1, 8000, 'first page')
  await svc.close(2000)
  db.close()

  // 第二次:重新打开同一个数据库,模拟服务重启后的恢复
  db = openDb(dbFile)
  // 模拟崩溃现场:任务状态停留在 RUNNING,部分 URL 卡在 running
  db.prepare("UPDATE tasks SET status = 'RUNNING' WHERE id = ?").run(task.id)
  db.prepare("UPDATE urls SET status = 'running' WHERE task_id = ? AND ROWID IN (SELECT ROWID FROM urls WHERE task_id = ? AND status = 'pending' LIMIT 2)").run(task.id, task.id)
  const urlStore = new UrlStore(db)
  const before = urlStore.loadByTask(task.id)
  assert.ok(before.length >= 1)
  assert.ok(before.some((u) => u.status === 'running'))

  events = new EventService()
  svc = new TaskService({ db, events, fetcher: new Fetcher({ allowPrivate: true, retries: 0 }) })
  const report = await svc.recoverOnBoot()
  assert.equal(report.resumed.length, 1)
  await waitFor(() => ['COMPLETED', 'FAILED'].includes(svc.getTask(task.id).status), 20000, 'recovered finish')
  assert.equal(svc.getTask(task.id).status, 'COMPLETED')
  const queue = svc.urls.stats(task.id)
  assert.equal(queue.pending || 0, 0)
  assert.ok(queue.done >= 4)
  await svc.close(2000)
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
  site.srv.close()
})
