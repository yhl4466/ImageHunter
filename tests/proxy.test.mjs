import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { Fetcher } from '../core/fetcher.mjs'

function targetSite() {
  const srv = http.createServer((req, res) => {
    if (req.url === '/a') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<html><body>via proxy</body></html>'); return }
    if (req.url === '/redir') { res.writeHead(302, { location: '/a' }); res.end(); return }
    res.writeHead(404); res.end('no')
  })
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })))
}

/** 最小 CONNECT 代理 */
function connectProxy() {
  const srv = net.createServer((socket) => {
    let buf = ''
    const onData = (chunk) => {
      buf += chunk.toString('latin1')
      const idx = buf.indexOf('\r\n\r\n')
      if (idx < 0) return
      socket.removeListener('data', onData)
      const first = buf.split('\r\n')[0]
      const m = /^CONNECT\s+([^:\s]+):(\d+)/i.exec(first)
      if (!m) { socket.destroy(); return }
      const upstream = net.connect(Number(m[2]), m[1], () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        const rest = buf.slice(idx + 4)
        if (rest) upstream.write(Buffer.from(rest, 'latin1'))
        upstream.pipe(socket)
        socket.pipe(upstream)
      })
      upstream.on('error', () => socket.destroy())
    }
    socket.on('data', onData)
    socket.on('error', () => {})
  })
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })))
}

test('走代理抓取:成功取回内容并逐跳复检重定向', async (t) => {
  const site = await targetSite()
  const proxy = await connectProxy()
  t.after(() => { site.srv.close(); proxy.srv.close() })
  const f = new Fetcher({ allowPrivate: true, retries: 0, timeoutMs: 8000, proxy: 'http://127.0.0.1:' + proxy.port })
  const r = await f.fetch('http://127.0.0.1:' + site.port + '/redir', { viaProxy: true })
  assert.equal(r.status, 200)
  assert.match(r.text, /via proxy/)
  assert.equal(r.redirects.length, 1)
  assert.equal(r.finalUrl, 'http://127.0.0.1:' + site.port + '/a')
  assert.equal(r.viaProxy, true)
})

test('代理模式仍然拒绝内网目标', async (t) => {
  const site = await targetSite()
  const proxy = await connectProxy()
  t.after(() => { site.srv.close(); proxy.srv.close() })
  const f = new Fetcher({ retries: 0, timeoutMs: 5000, proxy: 'http://127.0.0.1:' + proxy.port })
  await assert.rejects(f.fetch('http://127.0.0.1:' + site.port + '/a', { viaProxy: true }), /内网|拒绝|不允许的端口/)
})
