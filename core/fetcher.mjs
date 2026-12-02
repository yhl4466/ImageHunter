import http from 'node:http'
import https from 'node:https'
import zlib from 'node:zlib'
import { assertPublicUrl, makeSafeLookup } from './ssrf.mjs'
import { proxyFetch } from '../proxy.mjs'

export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308])

/** 每域名并发 + 最小间隔(礼貌爬取的最小实现,按任务配置生效) */
export class DomainGate {
  constructor(defaults) {
    this.defaults = Object.assign({ concurrency: 2, minIntervalMs: 800 }, defaults || {})
    this.hosts = new Map()
  }

  slot(host) {
    let s = this.hosts.get(host)
    if (!s) {
      s = { active: 0, waiters: [], lastStart: 0 }
      this.hosts.set(host, s)
    }
    return s
  }

  async acquire(host, limits) {
    const l = Object.assign({}, this.defaults, limits || {})
    const s = this.slot(host)
    while (s.active >= l.concurrency) {
      await new Promise((resolve) => s.waiters.push(resolve))
    }
    const wait = s.lastStart + l.minIntervalMs - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    s.active += 1
    s.lastStart = Date.now()
  }

  release(host) {
    const s = this.slot(host)
    s.active = Math.max(0, s.active - 1)
    const next = s.waiters.shift()
    if (next) next()
  }

  stats() {
    const out = {}
    for (const [host, s] of this.hosts) out[host] = { active: s.active, waiting: s.waiters.length }
    return out
  }
}

function decompress(buf, encoding) {
  const enc = String(encoding || '').toLowerCase().trim()
  if (!enc || enc === 'identity') return buf
  try {
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf)
    if (enc.includes('gzip') || enc.includes('x-gzip')) return zlib.gunzipSync(buf)
    if (enc.includes('deflate')) return zlib.inflateSync(buf)
  } catch {
    return buf
  }
  return buf
}

const CHARSET_ALIAS = { 'gb2312': 'gbk', 'gb_2312': 'gbk', 'x-gbk': 'gbk', 'utf8': 'utf-8' }

export function decodeBody(buf, contentType) {
  let charset = ''
  const m = /charset=["']?([\w-]+)/i.exec(String(contentType || ''))
  if (m) charset = m[1].toLowerCase()
  if (!charset) {
    const head = buf.subarray(0, 2048).toString('latin1')
    const mm = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)
    if (mm) charset = mm[1].toLowerCase()
  }
  charset = CHARSET_ALIAS[charset] || charset
  if (!charset || charset === 'utf-8') {
    try { return new TextDecoder('utf-8', { fatal: false }).decode(buf) } catch { return buf.toString('utf8') }
  }
  try { return new TextDecoder(charset, { fatal: false }).decode(buf) } catch { return buf.toString('utf8') }
}

function requestOnce(urlStr, opts) {
  return new Promise((resolve, reject) => {
    let u
    try { u = new URL(urlStr) } catch { reject(new Error('非法 URL')); return }
    const mod = u.protocol === 'https:' ? https : http
    const headers = Object.assign({
      'user-agent': opts.userAgent || DEFAULT_UA,
      accept: opts.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'accept-encoding': 'gzip, deflate, br',
    }, opts.headers || {})
    if (opts.referer) headers.referer = opts.referer

    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname.replace(/^\[|\]$/g, ''),
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers,
      timeout: opts.timeoutMs,
      lookup: opts.allowPrivate ? undefined : makeSafeLookup(),
      servername: u.hostname.replace(/^\[|\]$/g, ''),
    }, (res) => {
      const chunks = []
      let size = 0
      let aborted = false
      const maxBytes = opts.maxBytes || 8 * 1024 * 1024
      res.on('data', (chunk) => {
        size += chunk.length
        if (size > maxBytes) {
          aborted = true
          res.destroy(new Error('响应体超过上限 ' + maxBytes + ' 字节'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        if (aborted) return
        const raw = Buffer.concat(chunks)
        const enc = res.headers['content-encoding']
        const body = decompress(raw, enc)
        const maxDecoded = opts.maxDecodedBytes || Math.max(maxBytes, 16 * 1024 * 1024)
        if (body.length > maxDecoded) {
          reject(Object.assign(new Error('解压后响应体超过上限'), { code: 'TOO_LARGE' }))
          return
        }
        resolve({ status: res.statusCode || 0, headers: res.headers, body, rawSize: raw.length })
      })
      res.on('error', reject)
    })
    req.on('timeout', () => { req.destroy(Object.assign(new Error('请求超时'), { code: 'TIMEOUT' })) })
    req.on('error', reject)
    if (opts.signal) {
      if (opts.signal.aborted) { req.destroy(new Error('已取消')); return }
      opts.signal.addEventListener('abort', () => req.destroy(new Error('已取消')), { once: true })
    }
    req.end(opts.body || undefined)
  })
}

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

/**
 * 统一抓取器。
 * opts: { maxBytes, timeoutMs, maxRedirects, retries, userAgent, referer, gate, limits,
 *         allowPrivate(测试用), proxy, signal }
 * 返回 { ok, status, headers, body, text, contentType, charset, finalUrl, redirects, bytes }
 */
export class Fetcher {
  constructor(opts) {
    this.opts = Object.assign({
      maxBytes: 8 * 1024 * 1024,
      timeoutMs: 20000,
      maxRedirects: 5,
      retries: 2,
      allowPrivate: false,
      gate: null,
    }, opts || {})
    this.gate = this.opts.gate || new DomainGate()
  }

  async fetch(rawUrl, opts) {
    const o = Object.assign({}, this.opts, opts || {})
    if (o.viaProxy && o.proxy) return this.fetchThroughProxy(rawUrl, o)
    let current = String(rawUrl)
    const redirects = []
    const seen = new Set()

    for (let hop = 0; hop <= o.maxRedirects; hop++) {
      if (seen.has(current)) throw new Error('重定向循环: ' + current)
      seen.add(current)
      const validate = o.validateUrl || (o.allowPrivate ? null : (u) => assertPublicUrl(u, o.ssrf))
      if (validate) await validate(current)
      const host = new URL(current).hostname.replace(/^\[|\]$/g, '').toLowerCase()

      await this.gate.acquire(host, o.limits)
      let res
      try {
        res = await this.withRetry(current, o)
      } finally {
        this.gate.release(host)
      }

      const loc = res.headers.location
      if (REDIRECT_CODES.has(res.status) && loc) {
        const next = new URL(loc, current).toString()
        redirects.push({ from: current, to: next, status: res.status })
        if (hop === o.maxRedirects) throw new Error('重定向次数超过 ' + o.maxRedirects)
        current = next
        continue
      }

      const contentType = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        headers: res.headers,
        body: res.body,
        bytes: res.body.length,
        contentType,
        text: /^(text\/|application\/(json|xml|javascript|xhtml))/i.test(contentType) || contentType === ''
          ? decodeBody(res.body, res.headers['content-type'])
          : null,
        finalUrl: current,
        redirects,
      }
    }
    throw new Error('重定向失败')
  }

  async withRetry(url, o) {
    let lastErr = null
    const attempts = Math.max(1, (o.retries || 0) + 1)
    for (let i = 0; i < attempts; i++) {
      try {
        const res = await requestOnce(url, o)
        if (res.status === 429 || res.status === 503) {
          const retryAfter = Number(res.headers['retry-after'])
          const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 30000) : 1000 * Math.pow(2, i) + Math.random() * 300
          lastErr = Object.assign(new Error('HTTP ' + res.status), { status: res.status, retryAfter: wait })
          if (i < attempts - 1) { await sleep(wait); continue }
          return res
        }
        if (res.status >= 500 && i < attempts - 1) {
          lastErr = Object.assign(new Error('HTTP ' + res.status), { status: res.status })
          await sleep(500 * Math.pow(2, i) + Math.random() * 200)
          continue
        }
        return res
      } catch (err) {
        lastErr = err
        if (err && (err.code === 'TOO_LARGE' || err.message === '已取消')) throw err
        if (i < attempts - 1) await sleep(500 * Math.pow(2, i) + Math.random() * 200)
      }
    }
    throw lastErr || new Error('请求失败')
  }

  /** 走 HTTP 代理并逐跳复检重定向(代理隧道加密后我们看不到中间内容,但目标地址仍会先做 SSRF 校验) */
  async fetchThroughProxy(rawUrl, o) {
    let current = String(rawUrl)
    const redirects = []
    const seen = new Set()
    for (let hop = 0; hop <= (o.maxRedirects == null ? 5 : o.maxRedirects); hop++) {
      if (seen.has(current)) throw new Error('重定向循环: ' + current)
      seen.add(current)
      const validate = o.validateUrl || (o.allowPrivate ? null : (u) => assertPublicUrl(u, o.ssrf))
      if (validate) await validate(current)
      const r = await proxyFetch(current, {
        proxy: o.proxy,
        timeout: o.timeoutMs,
        headers: Object.assign({}, o.headers || {}, o.referer ? { referer: o.referer } : {}),
      })
      const loc = r.headers && r.headers.location
      if (REDIRECT_CODES.has(r.status) && loc) {
        const next = new URL(loc, current).toString()
        redirects.push({ from: current, to: next, status: r.status })
        current = next
        continue
      }
      const contentType = String((r.headers && r.headers['content-type']) || '').split(';')[0].trim().toLowerCase()
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        headers: r.headers || {},
        body: r.body,
        bytes: r.body.length,
        contentType,
        text: /^(text\/|application\/(json|xml|javascript|xhtml))/i.test(contentType) || contentType === ''
          ? decodeBody(r.body, (r.headers || {})['content-type'])
          : null,
        finalUrl: current,
        redirects,
        viaProxy: true,
      }
    }
    throw new Error('代理抓取重定向次数过多')
  }

  /** 通过本地 HTTP 代理抓取(用于被墙站点;缓冲式,受 proxy.mjs 的 12MB 上限约束) */
  async fetchViaProxy(rawUrl, opts) {
    const o = Object.assign({}, this.opts, opts || {})
    if (o.proxy) {
      const r = await proxyFetch(rawUrl, {
        proxy: o.proxy,
        timeout: o.timeoutMs,
        headers: Object.assign({}, o.headers || {}, o.referer ? { referer: o.referer } : {}),
      })
      const contentType = String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        headers: r.headers,
        body: r.body,
        bytes: r.body.length,
        contentType,
        text: decodeBody(r.body, r.headers['content-type']),
        finalUrl: rawUrl,
        redirects: [],
      }
    }
    return this.fetch(rawUrl, opts)
  }
}
