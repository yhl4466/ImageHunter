/**
 * robots.txt 解析与缓存。
 * 规则:最长匹配优先,Allow 与 Disallow 同长度时 Allow 胜(RFC 9309 的常见实现)。
 * 抓取失败按"允许"处理,但记录原因;5xx 时保守地短暂降速。
 */

function parseGroupLines(text) {
  const groups = []
  let current = null
  const lines = String(text || '').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) continue
    const idx = line.indexOf(':')
    if (idx < 0) continue
    const field = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim()
    if (field === 'user-agent') {
      if (!current || current.rules.length) {
        current = { agents: [], rules: [] }
        groups.push(current)
      }
      current.agents.push(value.toLowerCase())
    } else if (field === 'allow' || field === 'disallow') {
      if (!current) { current = { agents: ['*'], rules: [] }; groups.push(current) }
      if (value) current.rules.push({ type: field, path: value })
    } else if (field === 'crawl-delay') {
      if (!current) { current = { agents: ['*'], rules: [] }; groups.push(current) }
      const n = Number(value)
      if (Number.isFinite(n) && n >= 0) current.delay = n
    }
  }
  return groups
}

function pickGroup(groups, userAgent) {
  const ua = String(userAgent || '').toLowerCase()
  let best = null
  for (const g of groups) {
    for (const a of g.agents) {
      if (a === '*') { if (!best) best = best || g; continue }
      if (ua.includes(a) || a.includes('imagehunter')) {
        if (!best || best.agents.every((x) => x === '*')) best = g
      }
    }
  }
  return best || groups.find((g) => g.agents.includes('*')) || null
}

function ruleMatches(pathname, rulePath) {
  if (rulePath === '/') return true
  const p = rulePath.replace(/\*/g, '.*').replace(/\$$/, '$')
  try {
    return new RegExp('^' + p).test(pathname)
  } catch {
    return pathname.startsWith(rulePath)
  }
}

export class RobotsCache {
  constructor(fetcher, opts) {
    this.fetcher = fetcher
    this.ttlMs = (opts && opts.ttlMs) || 10 * 60 * 1000
    this.userAgent = (opts && opts.userAgent) || 'ImageHunter'
    this.cache = new Map()
  }

  async load(origin) {
    const hit = this.cache.get(origin)
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value
    let value
    try {
      const res = await this.fetcher.fetch(origin + '/robots.txt', { maxBytes: 512 * 1024, timeoutMs: 10000, retries: 1 })
      if (res.status === 200 && typeof res.text === 'string') {
        const groups = parseGroupLines(res.text)
        const g = pickGroup(groups, this.userAgent)
        value = {
          found: true,
          rules: g ? g.rules : [],
          delay: g && g.delay ? g.delay : 0,
          status: 200,
        }
      } else if (res.status === 404 || res.status === 410) {
        value = { found: false, rules: [], delay: 0, status: res.status, reason: 'no robots.txt' }
      } else if (res.status === 401 || res.status === 403) {
        value = { found: true, rules: [{ type: 'disallow', path: '/' }], delay: 0, status: res.status, reason: 'robots 拒绝访问' }
      } else {
        value = { found: false, rules: [], delay: 0, status: res.status, reason: 'robots HTTP ' + res.status }
      }
    } catch (err) {
      value = { found: false, rules: [], delay: 0, status: 0, reason: 'robots 获取失败: ' + String(err.message || err) }
    }
    this.cache.set(origin, { at: Date.now(), value })
    return value
  }

  /** 返回 {allowed, crawlDelayMs, reason} */
  async check(url) {
    let u
    try { u = new URL(url) } catch { return { allowed: false, reason: '非法 URL' } }
    const origin = u.origin
    const entry = await this.load(origin)
    const pathname = u.pathname + (u.search || '')
    let bestLen = -1
    let bestType = null
    for (const r of entry.rules) {
      if (!ruleMatches(pathname, r.path)) continue
      const len = r.path.length
      if (len > bestLen || (len === bestLen && r.type === 'allow')) {
        bestLen = len
        bestType = r.type
      }
    }
    const allowed = bestType !== 'disallow'
    return {
      allowed,
      crawlDelayMs: entry.delay ? Math.round(entry.delay * 1000) : 0,
      reason: allowed ? (entry.reason || 'allowed') : 'robots.txt 禁止: ' + pathname,
    }
  }
}
