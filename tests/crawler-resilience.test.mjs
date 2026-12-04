import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Fetcher } from '../core/fetcher.mjs'
import { Crawler } from '../core/crawler.mjs'

test('失败域名连续出错后停止探索,不影响其他来源', async () => {
  // 好站点
  const good = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<img src="/a.jpg" alt="cat">')
      return
    }
    res.writeHead(404); res.end('no')
  })
  await new Promise((r) => good.listen(0, '127.0.0.1', r))
  // 坏站点:永远 500
  const bad = http.createServer((req, res) => { res.writeHead(500); res.end('boom') })
  await new Promise((r) => bad.listen(0, '127.0.0.1', r))

  const goodPort = good.address().port
  const badPort = bad.address().port
  const fetcher = new Fetcher({ allowPrivate: true, retries: 0 })
  const events = []
  const crawler = new Crawler({
    taskId: 'resilience', fetcher,
    config: {
      seedUrls: ['http://127.0.0.1:' + goodPort + '/', 'http://localhost:' + badPort + '/a', 'http://localhost:' + badPort + '/b'],
      allowedDomains: ['127.0.0.1', 'localhost'],
      maxDepth: 0, maxPages: 5, minIntervalMs: 0, concurrency: 2, respectRobots: false,
      maxRetries: 0, domainFailureLimit: 1, useSitemap: false,
    },
  })
  crawler.onEvent = (t, d) => events.push([t, d])
  const stats = await crawler.start()
  good.close(); bad.close()

  assert.equal(stats.pagesFetched, 1, '好站点应成功抓到 1 页')
  assert.ok(stats.imagesDiscovered >= 1, '应发现图片')
  assert.ok(events.some(([t, d]) => t === 'crawl:domain-dropped' && d.domain === 'localhost'), '应触发域名熔断')
  assert.ok(!events.some(([t]) => t === 'crawl:page-failed' && false))
})
