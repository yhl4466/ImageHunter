import { normalizeUrl, hostOf, withinScope } from './url-utils.mjs'

/** 从 robots.txt 中取 Sitemap 声明 */
export async function sitemapsFromRobots(fetcher, origin) {
  try {
    const res = await fetcher.fetch(origin + '/robots.txt', { maxBytes: 256 * 1024, timeoutMs: 10000, retries: 0 })
    if (res.status !== 200 || typeof res.text !== 'string') return []
    const out = []
    for (const line of res.text.split(/\r?\n/)) {
      const m = /^\s*sitemap\s*:\s*(\S+)/i.exec(line)
      if (m) { try { out.push(new URL(m[1].trim(), origin + '/').toString()) } catch { /* 忽略非法声明 */ } }
    }
    return out
  } catch { return [] }
}

function extractLocs(xml, limit) {
  const out = []
  const re = /<loc>\s*([^<\s]+)\s*<\/loc>/gi
  let m
  while ((m = re.exec(xml)) && out.length < limit) out.push(m[1].trim())
  return out
}

/**
 * 发现站点 sitemap 中的页面 URL。
 * 只跟随同类 sitemap 索引(最多 depth 层),并限制总数,避免被超大树拖死。
 */
export async function discoverSitemaps(fetcher, seedUrl, opts) {
  const o = opts || {}
  const maxUrls = o.maxUrls || 200
  const maxFiles = o.maxFiles || 5
  const allowed = o.allowedHosts || [hostOf(seedUrl)]
  let origin
  try { origin = new URL(seedUrl).origin } catch { return [] }

  const candidates = await sitemapsFromRobots(fetcher, origin)
  candidates.push(origin + '/sitemap.xml')
  const seenFiles = new Set()
  const urls = []
  const queue = candidates.slice(0, maxFiles)

  while (queue.length && seenFiles.size < maxFiles && urls.length < maxUrls) {
    const file = queue.shift()
    if (seenFiles.has(file)) continue
    seenFiles.add(file)
    let res
    try {
      res = await fetcher.fetch(file, { maxBytes: 4 * 1024 * 1024, timeoutMs: 15000, retries: 0 })
    } catch { continue }
    if (!res.ok || typeof res.text !== 'string') continue
    if (/<sitemapindex/i.test(res.text)) {
      for (const loc of extractLocs(res.text, 20)) {
        if (queue.length + seenFiles.size >= maxFiles) break
        try { queue.push(new URL(loc, file).toString()) } catch { /* ignore */ }
      }
      continue
    }
    for (const loc of extractLocs(res.text, maxUrls - urls.length)) {
      const abs = normalizeUrl(loc, file)
      if (!abs) continue
      if (!withinScope(abs, allowed, { subdomains: o.subdomains !== false })) continue
      urls.push(abs)
      if (urls.length >= maxUrls) break
    }
  }
  return urls
}
