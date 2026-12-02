import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Fetcher } from '../core/fetcher.mjs'
import { Crawler } from '../core/crawler.mjs'
import { discoverSitemaps } from '../core/sitemap.mjs'
import { qualityVerdict } from '../services/download-service.mjs'
import { openDb } from '../storage/db.mjs'
import { TaskService } from '../services/task-service.mjs'
import { EventService } from '../services/event-service.mjs'

function site(routes) {
  const srv = http.createServer((req, res) => {
    const h = routes[req.url.split('?')[0]]
    if (!h) { res.writeHead(404); res.end('no'); return }
    res.writeHead(200, { 'content-type': h.type || 'text/html; charset=utf-8' })
    res.end(h.body)
  })
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })))
}

test('sitemap 发现:索引与页面 URL 都解析,且限制在外域之外', async () => {
  const { srv, port } = await site({
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nSitemap: http://127.0.0.1:' + '__PORT__' + '/sitemap-index.xml\n' },
    '/sitemap-index.xml': { type: 'application/xml', body: '<?xml version="1.0"?><sitemapindex><sitemap><loc>http://127.0.0.1:__PORT__/sitemap-pages.xml</loc></sitemap></sitemapindex>' },
    '/sitemap-pages.xml': { type: 'application/xml', body: '<?xml version="1.0"?><urlset><url><loc>http://127.0.0.1:__PORT__/p1.html</loc></url><url><loc>http://127.0.0.1:__PORT__/p2.html</loc></url><url><loc>http://other.com/x.html</loc></url></urlset>' },
  })
  // 端口占位符替换在 server 端不方便,直接改用动态 body 重写
  srv.close()
  const srv2 = await site({})
  srv2.srv.close()
  const routes = {}
  const mk = await new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const u = req.url.split('?')[0]
      if (u === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('User-agent: *\nSitemap: http://127.0.0.1:' + s.address().port + '/sitemap-index.xml\n'); return }
      if (u === '/sitemap-index.xml') { res.writeHead(200, { 'content-type': 'application/xml' }); res.end('<sitemapindex><sitemap><loc>http://127.0.0.1:' + s.address().port + '/sitemap-pages.xml</loc></sitemap></sitemapindex>'); return }
      if (u === '/sitemap-pages.xml') { res.writeHead(200, { 'content-type': 'application/xml' }); res.end('<urlset><url><loc>http://127.0.0.1:' + s.address().port + '/p1.html</loc></url><url><loc>http://127.0.0.1:' + s.address().port + '/p2.html</loc></url><url><loc>http://other.com/x.html</loc></url></urlset>'); return }
      res.writeHead(404); res.end('no')
    })
    s.listen(0, '127.0.0.1', () => resolve({ s, port: s.address().port }))
  })
  const fetcher = new Fetcher({ allowPrivate: true, retries: 0 })
  const urls = await discoverSitemaps(fetcher, 'http://127.0.0.1:' + mk.port + '/', { allowedHosts: ['127.0.0.1'] })
  mk.s.close()
  assert.equal(urls.length, 2)
  assert.ok(urls.every((u) => u.indexOf('127.0.0.1') > 0))
})

test('爬虫会从 sitemap 补充待抓页面', async () => {
  const { srv, port } = await site({
    '/': { body: '<html><body><img src="/a.jpg"></body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'Sitemap: /sitemap.xml' },
    '/sitemap.xml': { type: 'application/xml', body: '<urlset><url><loc>/sm1.html</loc></url></urlset>' },
    '/sm1.html': { body: '<html><body><img src="/b.jpg"></body></html>' },
  })
  const fetcher = new Fetcher({ allowPrivate: true, retries: 0 })
  const crawler = new Crawler({
    taskId: 'sm', fetcher,
    config: { seedUrls: ['http://127.0.0.1:' + port + '/'], maxDepth: 2, maxPages: 10, minIntervalMs: 0, concurrency: 1, respectRobots: false, useSitemap: true },
  })
  const stats = await crawler.start()
  srv.close()
  assert.ok(stats.pagesFetched >= 2, '应包含 sitemap 页面,实际 ' + stats.pagesFetched)
  assert.ok(stats.imagesDiscovered >= 2)
})

test('质量筛选规则', () => {
  assert.equal(qualityVerdict({ width: 800, height: 600, fileSize: 100, format: 'JPEG' }, { minWidth: 1000 }), '宽度 800 < 下限 1000')
  assert.equal(qualityVerdict({ width: 1200, height: 900, fileSize: 100, format: 'JPEG' }, { minWidth: 1000 }), null)
  assert.ok(qualityVerdict({ width: 10, height: 10, fileSize: 99999, format: 'PNG' }, { maxFileSize: 1000 }))
  assert.ok(qualityVerdict({ width: 10, height: 10, format: 'GIF', animated: true }, { noAnimated: true }))
  assert.ok(qualityVerdict({ format: 'GIF' }, { formats: ['JPEG', 'PNG'] }))
  assert.equal(qualityVerdict({ format: 'PNG' }, { formats: ['jpeg', 'png'] }), null)
})

test('监控任务到期后自动重新抓取', async () => {
  const { srv, port } = await site({ '/': { body: '<html><body><img src="/a.jpg"></body></html>' } })
  const db = openDb(':memory:')
  const svc = new TaskService({ db, events: new EventService(), fetcher: new Fetcher({ allowPrivate: true, retries: 0 }) })
  const task = svc.createTask({
    name: 'monitor', mode: 'monitor',
    config: { seedUrls: ['http://127.0.0.1:' + port + '/'], maxDepth: 0, maxPages: 1, minIntervalMs: 0, respectRobots: false, monitorIntervalMs: 60000 },
  })
  await svc.start(task.id)
  const deadline = Date.now() + 8000
  while (Date.now() < deadline && svc.getTask(task.id).status !== 'COMPLETED') await new Promise((r) => setTimeout(r, 100))
  assert.equal(svc.getTask(task.id).status, 'COMPLETED')
  // 把完成时间改早,模拟"已到期"
  db.prepare("UPDATE tasks SET completed_at = ?, updated_at = ? WHERE id = ?").run(new Date(Date.now() - 3600 * 1000).toISOString(), new Date(Date.now() - 3600 * 1000).toISOString(), task.id)
  const before = svc.urls.stats(task.id).done || 0
  const out = await svc.tickMonitors()
  assert.equal(out.length, 1)
  await new Promise((r) => setTimeout(r, 1200))
  const after = svc.urls.stats(task.id)
  assert.ok(after.done >= 1, '增量重跑应再次完成:' + JSON.stringify(after) + ' before=' + before)
  await svc.close(1500)
  srv.close()
  db.close()
})
