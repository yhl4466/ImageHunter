import { normalizeUrl, withinScope, isProbablyPage, hostOf } from './url-utils.mjs'

const SKIP_PATTERNS = [
  /\/(logout|signout|sign-in|signin|login|register|cart|checkout|admin|wp-admin|wp-login|feed|rss|print|share|search\?)/i,
  /[?&](utm_|replytocom|share=|sid=)/i,
]

const PAGE_HINT = /(gallery|galleries|illustration|illust|artwork|photo|photos|image|images|portfolio|works|album|collection|post|page|\/\d+\/?$)/i
const PAGINATION_HINT = /([?&](page|p|pg|paged|offset|start)=\d+|page[\/_-]\d+|第\s*\d+\s*页|下一?页|next)/i

/**
 * 从链接列表里挑出值得继续抓取的页面。
 * 返回 [{url, priority, depth, reason}],按 priority 降序。
 */
export function discoverLinks(parsed, pageUrl, depth, opts) {
  const o = opts || {}
  const base = parsed && parsed.baseHref ? parsed.baseHref : pageUrl
  const allowed = o.allowedHosts || [hostOf(pageUrl)]
  const maxDepth = o.maxDepth == null ? Infinity : o.maxDepth
  const seen = new Set()
  const out = []

  for (const link of (parsed && parsed.links) || []) {
    const raw = String(link.href || '').trim()
    if (!raw || raw.startsWith('#') || /^(mailto|javascript|tel|data|blob):/i.test(raw)) continue
    if (link.rel && /(nofollow|external|sponsored)/.test(link.rel)) continue
    const abs = normalizeUrl(raw, base)
    if (!abs) continue
    if (!withinScope(abs, allowed, o.scope)) continue
    if (!isProbablyPage(abs)) continue
    if (SKIP_PATTERNS.some((re) => re.test(abs))) continue
    if (seen.has(abs)) continue
    seen.add(abs)

    let priority = 50
    let reason = 'link'
    if (PAGINATION_HINT.test(abs) || PAGINATION_HINT.test(link.text || '')) { priority = 80; reason = 'pagination' }
    else if (PAGE_HINT.test(abs) || PAGE_HINT.test(link.text || '')) { priority = 60; reason = 'gallery-page' }

    out.push({ url: abs, priority, depth: depth + 1, reason })
  }
  out.sort((a, b) => b.priority - a.priority || (a.url < b.url ? -1 : 1))
  return out
}

/** 是否值得把响应当作网页解析 */
export function isHtmlResponse(res) {
  const ct = String(res.contentType || '').toLowerCase()
  if (ct.startsWith('text/html') || ct.startsWith('application/xhtml') || ct.startsWith('text/plain')) return true
  if (!ct && typeof res.text === 'string') return true
  return false
}
