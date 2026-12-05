import { proxyFetch } from '../proxy.mjs'

/**
 * 真实的普通网页搜索 Provider(3.3)
 * 与图片搜索严格区分:返回 {title, url, snippet},用于发现"页面"。
 * 不把图片搜索接口伪装成网页搜索。
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

async function getHtml(url, ctx, opts) {
  const o = opts || {}
  const timeout = o.timeoutMs || 15000
  const headers = { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8', accept: 'text/html,application/xhtml+xml' }
  if (o.referer) headers.referer = o.referer
  if (ctx && ctx.proxy) {
    const r = await proxyFetch(url, { proxy: ctx.proxy, timeout: timeout, headers: headers })
    return { status: r.status, text: r.text() }
  }
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeout)
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: headers, redirect: 'follow' })
    return { status: r.status, text: await r.text() }
  } finally { clearTimeout(timer) }
}

/** Bing 结果常是 /ck/a?...&u=a1<base64url> 跳转,解出真实目标 URL */
export function unwrapBingUrl(raw) {
  const s = String(raw || '')
  try {
    const u = new URL(s)
    if (!/(^|\.)bing\.com$/i.test(u.hostname) || !/^\/ck\/a/.test(u.pathname)) return s
    const v = u.searchParams.get('u') || ''
    if (!v) return s
    const b64 = v.startsWith('a1') ? v.slice(2) : v
    const decoded = Buffer.from(b64, 'base64url').toString('utf8')
    return /^https?:\/\//i.test(decoded) ? decoded : s
  } catch { return s }
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim()
}

/** Bing 网页搜索结果(HTML) */
export function parseBingWeb(html, limit) {
  const out = []
  const blocks = String(html || '').split(/<li class="b_algo"/i).slice(1)
  for (const b of blocks) {
    const a = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(b)
    if (!a) continue
    const url = unwrapBingUrl(a[1].replace(/&amp;/g, '&'))
    if (!/^https?:\/\//i.test(url)) continue
    const pm = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(b)
    out.push({ url, title: decodeEntities(a[2]).slice(0, 200), snippet: pm ? decodeEntities(pm[1]).slice(0, 300) : '' })
    if (out.length >= (limit || 10)) break
  }
  return out
}

/** DuckDuckGo HTML 版 */
export function parseDdgWeb(html, limit) {
  const out = []
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  let m
  while ((m = re.exec(String(html || '')))) {
    let url = m[1].replace(/&amp;/g, '&')
    const u = /[?&]uddg=([^&]+)/.exec(url)
    if (u) { try { url = decodeURIComponent(u[1]) } catch { /* keep */ } }
    if (!/^https?:\/\//i.test(url)) continue
    out.push({ url, title: decodeEntities(m[2]).slice(0, 200), snippet: '' })
    if (out.length >= (limit || 10)) break
  }
  return out
}

export const WEB_PROVIDERS = {
  'bing-web': {
    id: 'bing-web', name: 'Bing 网页', async search(q, limit, ctx) {
      const r = await getHtml('https://www.bing.com/search?q=' + encodeURIComponent(q) + '&count=' + Math.min(20, limit || 10), ctx, { referer: 'https://www.bing.com/' })
      if (r.status !== 200) throw new Error('Bing 网页 HTTP ' + r.status)
      return parseBingWeb(r.text, limit)
    },
  },
  'ddg-web': {
    id: 'ddg-web', name: 'DuckDuckGo 网页', async search(q, limit, ctx) {
      const r = await getHtml('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), ctx)
      if (r.status !== 200) throw new Error('DuckDuckGo 网页 HTTP ' + r.status)
      return parseDdgWeb(r.text, limit)
    },
  },
}

export function webProviderIds() { return Object.keys(WEB_PROVIDERS) }

export async function webSearchOne(id, q, limit, ctx) {
  const p = WEB_PROVIDERS[id]
  if (!p) return { id, ok: false, error: '未知网页搜索来源', items: [] }
  const t0 = Date.now()
  try {
    const items = await p.search(q, limit, ctx)
    return { id, ok: true, ms: Date.now() - t0, items: items.map((x) => Object.assign({ engine: id, page: x.url }, x)) }
  } catch (err) {
    return { id, ok: false, error: String(err && err.message || err).slice(0, 160), items: [] }
  }
}
