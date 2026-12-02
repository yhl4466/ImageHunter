import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import zlib from 'node:zlib'
import { Fetcher, DomainGate, decodeBody } from '../core/fetcher.mjs'

function startServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler)
    srv.listen(0, '127.0.0.1', () => resolve(srv))
  })
}

test('抓取 HTML、跟随重定向、记录链路', async () => {
  const srv = await startServer((req, res) => {
    if (req.url === '/') { res.writeHead(302, { location: '/page' }); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><body><a href="/next">n</a></body></html>')
  })
  const port = srv.address().port
  const f = new Fetcher({ allowPrivate: true, retries: 0 })
  const r = await f.fetch('http://127.0.0.1:' + port + '/')
  srv.close()
  assert.equal(r.status, 200)
  assert.equal(r.redirects.length, 1)
  assert.equal(r.finalUrl, 'http://127.0.0.1:' + port + '/page')
  assert.match(r.text, /href="\/next"/)
})

test('gzip 解压与 GBK 解码', async () => {
  const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]) // "你好" in GBK
  const srv = await startServer((req, res) => {
    if (req.url === '/gz') {
      const body = zlib.gzipSync(Buffer.from('hello gzip'))
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' })
      res.end(body)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=gbk' })
    res.end(gbk)
  })
  const port = srv.address().port
  const f = new Fetcher({ allowPrivate: true, retries: 0 })
  const gz = await f.fetch('http://127.0.0.1:' + port + '/gz')
  const cn = await f.fetch('http://127.0.0.1:' + port + '/cn')
  srv.close()
  assert.equal(gz.text, 'hello gzip')
  assert.equal(cn.text, '你好')
})

test('重定向每跳重新校验,被拒绝的目标不会连接', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
    res.end()
  })
  const port = srv.address().port
  const blocked = []
  const f = new Fetcher({ allowPrivate: true, retries: 0, validateUrl: async (u) => {
    if (u.includes('169.254.169.254')) { blocked.push(u); throw new Error('拒绝访问内网地址') }
  } })
  await assert.rejects(f.fetch('http://127.0.0.1:' + port + '/'), /内网/)
  srv.close()
  assert.equal(blocked.length, 1)
})

test('响应体超过上限时报错', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(Buffer.alloc(200 * 1024))
  })
  const port = srv.address().port
  const f = new Fetcher({ allowPrivate: true, retries: 0, maxBytes: 64 * 1024 })
  await assert.rejects(f.fetch('http://127.0.0.1:' + port + '/big'), /上限|取消|aborted/i)
  srv.close()
})

test('503 自动重试后成功,且域名闸门串行', async () => {
  let hits = 0
  const srv = await startServer((req, res) => {
    hits += 1
    if (hits < 2) { res.writeHead(503); res.end('busy'); return }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok')
  })
  const port = srv.address().port
  const gate = new DomainGate({ concurrency: 1, minIntervalMs: 0 })
  const f = new Fetcher({ allowPrivate: true, retries: 2, gate })
  const r = await f.fetch('http://127.0.0.1:' + port + '/')
  srv.close()
  assert.equal(r.status, 200)
  assert.equal(r.text, 'ok')
  assert.equal(hits, 2)
})

test('strict 模式在发请求前拒绝内网 URL', async () => {
  const f = new Fetcher({ retries: 0 })
  await assert.rejects(f.fetch('http://127.0.0.1:8080/'), /内网|拒绝/)
})

test('decodeBody 处理 meta charset', () => {
  const buf = Buffer.from('<meta charset="utf-8"><p>ok</p>', 'utf8')
  assert.match(decodeBody(buf, 'text/html'), /ok/)
})
