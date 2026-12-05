import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Fetcher } from '../core/fetcher.mjs'
import { Crawler } from '../core/crawler.mjs'
import { isThinHtml } from '../core/browser-fallback.mjs'
import { ensureBrowser, closeBrowser } from '../browser.mjs'

async function browserReady() {
  try { await ensureBrowser(12000); return true } catch { return false }
}

test('isThinHtml 判定', () => {
  assert.equal(isThinHtml(''), true)
  assert.equal(isThinHtml('<html><body><div id="app"></div><script>var a=1</script></body></html>'), true)
  assert.equal(isThinHtml('<html><body>' + '正文内容'.repeat(80) + '</body></html>'), false)
  assert.equal(isThinHtml('<html><body><img src="a.jpg"></body></html>'), false)
  assert.equal(isThinHtml('<html><head><meta property="og:image" content="x.jpg"></head><body></body></html>'), false)
})

function jsSite() {
  const srv = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><body><div id="app"></div><script>setTimeout(function(){document.getElementById("app").innerHTML="<img src=\\"/js.jpg\\"><a href=\\"/js2.html\\">next</a>"},120)</script></body></html>')
      return
    }
    if (req.url === '/js.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.end('xx'); return }
    if (req.url === '/js2.html') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><body><img src="/js2.png"></body></html>'); return }
    res.writeHead(404); res.end('no')
  })
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })))
}

test('JS 渲染兜底:静态抓取为空时改用无头浏览器,发现动态图片', async (t) => {
  const ready = await browserReady()
  if (!ready) { t.skip('本机没有可用的 Edge/Chrome'); return }
  const site = await jsSite()
  const fetcher = new Fetcher({ allowPrivate: true, retries: 0 })
  const control = new Crawler({
    taskId: 'js-control', fetcher,
    config: { seedUrls: ['http://127.0.0.1:' + site.port + '/'], maxDepth: 0, maxPages: 1, minIntervalMs: 0, concurrency: 1, respectRobots: false, useSitemap: false, useBrowserFallback: false },
  })
  const cStats = await control.start()
  assert.equal(cStats.imagesDiscovered, 0, '不开启兜底时静态 HTML 中没有图片')

  const crawler = new Crawler({
    taskId: 'js-render', fetcher,
    config: { seedUrls: ['http://127.0.0.1:' + site.port + '/'], maxDepth: 1, maxPages: 4, minIntervalMs: 0, concurrency: 1, respectRobots: false, useSitemap: false, useBrowserFallback: true, browserWaitMs: 1200 },
  })
  const events = []
  crawler.onEvent = (type, data) => events.push([type, data])
  const stats = await crawler.start()
  site.srv.close()
  assert.ok(stats.browserRenders >= 1, '应至少渲染一次: ' + JSON.stringify(stats))
  assert.ok(stats.imagesDiscovered >= 1, '应发现动态插入的图片')
  assert.ok(events.some(([t]) => t === 'crawl:browser-rendered'))
  await closeBrowser('test cleanup')
})
