import http from 'node:http'
import tls from 'node:tls'

/**
 * 通过本地 HTTP 代理(SteadyLink 默认 127.0.0.1:10901)发请求。
 * Node 自带 fetch 不支持代理,这里用 CONNECT 建隧道 + 手写 HTTP/1.1。
 * 返回 { status, headers, body(Buffer), text(), json() }
 */
export function proxyFetch(rawUrl, opts) {
  opts = opts || {}
  const proxyUrl = opts.proxy
  const u = new URL(rawUrl)
  const isHttps = u.protocol === 'https:'
  const host = u.hostname
  const port = Number(u.port || (isHttps ? 443 : 80))
  const p = new URL(proxyUrl)
  const timeout = opts.timeout || 20000
  const method = opts.method || 'GET'

  return new Promise(function (resolve, reject) {
    const creq = http.request({
      host: p.hostname, port: Number(p.port || 1080), method: 'CONNECT',
      path: host + ':' + port, headers: { host: host + ':' + port },
      timeout: timeout,
    })
    creq.on('connect', function (res, socket) {
      if (res.statusCode !== 200) { socket.destroy(); reject(new Error('proxy CONNECT ' + res.statusCode)); return }
      let conn = socket
      // 注意:sent 与 send 必须先声明再使用 —— 直连 HTTP 时 send() 会在 connect 回调里同步调用
      let sent = false
      function send(force) {
        if (sent) return
        if (!force && !conn.encrypted && isHttps) return
        sent = true
        const path2 = u.pathname + u.search
        const h = {
          host: host + (port === 80 || port === 443 ? '' : ':' + port),
          'user-agent': opts.headers && opts.headers['user-agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          accept: (opts.headers && opts.headers.accept) || '*/*',
          'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8',
          'accept-encoding': 'identity',
          connection: 'close',
          ...(opts.headers || {}),
        }
        let head = method + ' ' + path2 + ' HTTP/1.1\r\n'
        for (const k of Object.keys(h)) if (h[k] != null) head += k + ': ' + h[k] + '\r\n'
        head += '\r\n'
        try { conn.write(head) } catch (e) { reject(e); return }
        if (opts.body) conn.write(opts.body)
      }

      if (isHttps) {
        conn = tls.connect({ socket: socket, servername: host, ALPNProtocols: ['http/1.1'] }, function () { send() })
        conn.on('error', reject)
        setTimeout(function () { send(true) }, 1200)
      } else {
        send()
      }

      const chunks = []
      let total = 0
      const MAX = 12 * 1024 * 1024
      const timer = setTimeout(function () { conn.destroy(); reject(new Error('timeout')) }, timeout)
      conn.on('data', function (d) {
        total += d.length
        if (total > MAX) { conn.destroy(); clearTimeout(timer); reject(new Error('too large')); return }
        chunks.push(d)
      })
      conn.on('end', function () {
        clearTimeout(timer)
        try { resolve(parseResponse(Buffer.concat(chunks))) } catch (e) { reject(e) }
      })
      conn.on('close', function () {
        clearTimeout(timer)
        if (chunks.length) { try { resolve(parseResponse(Buffer.concat(chunks))) } catch (e) { reject(e) } }
        else reject(new Error('connection closed'))
      })
    })
    creq.on('timeout', function () { creq.destroy(); reject(new Error('proxy timeout')) })
    creq.on('error', reject)
    creq.end()
  })
}

function parseResponse(buf) {
  const sep = buf.indexOf('\r\n\r\n')
  if (sep < 0) throw new Error('bad response')
  const head = buf.subarray(0, sep).toString('latin1')
  let body = buf.subarray(sep + 4)
  const lines = head.split('\r\n')
  const status = Number(lines[0].split(' ')[1])
  const headers = {}
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i].indexOf(':')
    if (idx > 0) headers[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim()
  }
  if ((headers['transfer-encoding'] || '').includes('chunked')) body = dechunk(body)
  return {
    status: status,
    headers: headers,
    body: body,
    text: function () { return body.toString('utf8') },
    json: function () { return JSON.parse(body.toString('utf8')) },
    arrayBuffer: function () { return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) },
  }
}

function dechunk(buf) {
  const out = []
  let i = 0
  while (i < buf.length) {
    const nl = buf.indexOf('\r\n', i)
    if (nl < 0) break
    const size = parseInt(buf.subarray(i, nl).toString('latin1'), 16)
    if (!size) break
    out.push(buf.subarray(nl + 2, nl + 2 + size))
    i = nl + 2 + size + 2
  }
  return Buffer.concat(out)
}
