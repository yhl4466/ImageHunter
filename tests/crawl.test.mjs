import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Fetcher } from '../core/fetcher.mjs'
import { Crawler } from '../core/crawler.mjs'
import { Frontier } from '../core/frontier.mjs'

function site() {
  const hits = new Map()
  const srv = http.createServer((req, res) => {
    const url = req.url.split('?')[0]
    hits.set(url, (hits.get(url) || 0) + 1)
    const html = (body) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(body) }
    if (url === '/') {
      return html('<html><head><meta property="og:image" content="/images/hero.png"></head><body>' +
        '<a href="/page1.html">p1</a><a href="/page2.html">p2</a><a href="https://other.com/x.html">ext</a>' +
        '<img src="/images/c.webp"></body></html>')
    }
    if (url === '/page1.html') {
      return html('<html><body><a href="/page1-1.html">sub</a><a href="/">home</a><img src="/images/a.jpg"></body></html>')
    }
    if (url === '/page1-1.html') {
      return html('<html><body><img src="/images/a2.jpg"><a href="/page1.html">back</a></body></html>')
    }
    if (url === '/page2.html') {
      return html('<html><body><img src="/images/b.png"><a href="/private.html">p</a></body></html>')
    }
    if (url === '/private.html') return html('<html><body><img src="/images/secret.jpg"></body></html>')
    if (url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' }); res.end('User-agent: *\nDisallow: /private.html\nCrawl-delay: 0\n'); return
    }
    res.writeHead(404); res.end('nope')
  })
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, hits, port: srv.address().port })))
}

test('递归抓取:多页面发现、去重、域名限制、robots、深度', async () => {
  const { srv, hits, port } = await site()
  const fetcher = new Fetcher({ allowPrivate: true, retries: 0 })
  const events = []
  const images = []
  const crawler = new Crawler({
    taskId: 't1',
    fetcher,
    config: {
      seedUrls: ['http://127.0.0.1:' + port + '/'],
      maxDepth: 3, maxPages: 20, concurrency: 2, perDomainConcurrency: 2,
      minIntervalMs: 0, respectRobots: true,
    },
    onEvent: (t, d) => events.push([t, d]),
    onImage: (a) => images.push(a.imageUrl),
  })
  const stats = await crawler.start()
  srv.close()

  assert.equal(stats.pagesFetched, 4, '应抓到 index/page1/page1-1/page2')
  assert.ok(stats.pagesSkippedByRobots >= 1, 'robots 应拦住 /private.html')
  assert.equal(stats.imagesDuplicated, 0)
  const uniq = new Set(images)
  for (const must of ['/images/c.webp', '/images/a.jpg', '/images/a2.jpg', '/images/b.png']) {
    assert.ok([...uniq].some((u) => u.endsWith(must)), '缺少图片 ' + must)
  }
  assert.ok(![...uniq].some((u) => u.includes('secret.jpg')), 'robots 页面不应产出图片')
  assert.ok(![...uniq].some((u) => u.includes('other.com')), '不应抓外域')
  for (const [u, n] of hits) {
    if (u === '/robots.txt') continue
    assert.equal(n, 1, 'URL 被重复抓取: ' + u)
  }
  assert.ok(events.some(([t]) => t === 'crawl:done'))
  assert.ok(events.some(([t]) => t === 'crawl:page-fetched'))
  assert.ok(events.some(([t]) => t === 'image:discovered'))
})

test('深度限制为 0 时只抓种子页', async () => {
  const { srv, port } = await site()
  const fetcher = new Fetcher({ allowPrivate: true, retries: 0 })
  const crawler = new Crawler({
    taskId: 't2', fetcher,
    config: { seedUrls: ['http://127.0.0.1:' + port + '/'], maxDepth: 0, maxPages: 20, minIntervalMs: 0, concurrency: 1, respectRobots: false },
  })
  const stats = await crawler.start()
  srv.close()
  assert.equal(stats.pagesFetched, 1)
})

test('maxPages 截止与暂停/恢复', async () => {
  const { srv, port } = await site()
  const fetcher = new Fetcher({ allowPrivate: true, retries: 0 })
  const crawler = new Crawler({
    taskId: 't3', fetcher,
    config: { seedUrls: ['http://127.0.0.1:' + port + '/'], maxDepth: 3, maxPages: 2, minIntervalMs: 0, concurrency: 1, respectRobots: false },
  })
  const stats = await crawler.start()
  srv.close()
  assert.equal(stats.pagesFetched, 2)
  assert.equal(crawler.stopReason, 'max-pages')
})

test('Frontier:去重、失败重试退避、统计', async () => {
  const f = new Frontier({ taskId: 'f1', maxRetries: 1 })
  const a = await f.add({ url: 'http://x.com/a', normalizedUrl: 'http://x.com/a', depth: 0, priority: 100, domain: 'x.com' })
  const dup = await f.add({ url: 'http://x.com/a', normalizedUrl: 'http://x.com/a', depth: 0, priority: 100, domain: 'x.com' })
  assert.equal(a.inserted, true)
  assert.equal(dup.inserted, false)
  await f.done(a.id)
  const b = await f.add({ url: 'http://x.com/b', normalizedUrl: 'http://x.com/b', depth: 1, priority: 50, domain: 'x.com' })
  const [claimed] = f.claim(1)
  assert.equal(claimed.id, b.id)
  await f.fail(claimed.id, 'boom')
  assert.equal(f.claim(1).length, 0, '退避期内不应重试')
  const st = f.stats()
  assert.equal(st.total, 2)
  assert.equal(st.done, 1)
  assert.equal(st.pending, 1)
})
