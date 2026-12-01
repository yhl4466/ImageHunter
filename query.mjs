/**
 * 语义组:同一组内用 | 分隔的不同写法(中英日译名),组与组之间取交集。
 * 例:"魔女之旅|elaina 伊蕾娜|伊蕾娜" → [{terms:['魔女之旅','elaina']},{terms:['伊蕾娜']}]
 */
export function parseGroups(raw) {
  const tokens = String(raw || '').split(/[\s,，、;；]+/).map(function (s) { return s.trim() }).filter(Boolean)
  const groups = []
  const seen = new Set()
  for (const tok of tokens) {
    const terms = tok.split(/[|｜]/).map(function (s) { return s.trim() }).filter(Boolean)
    if (!terms.length) continue
    const key = terms.join('|').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    groups.push({ terms: terms })
  }
  return groups.slice(0, 8)
}

/** 兼容旧接口:返回展平后的关键词 */
export function parseQuery(raw) {
  const out = []
  for (const g of parseGroups(raw)) for (const t of g.terms) out.push(t)
  return out
}

const QUOTE_ENGINES = { bing: 1, duckduckgo: 1, pixiv: 1, danbooru: 1 }
// 这些来源的元数据基本是拉丁字母,组内优先挑英文写法
const LATIN_PREFERRED = { openverse: 1, wikimedia: 1, artstation: 1, wallhaven: 1, unsplash: 1, pexels: 1, nasa: 1, artic: 1, cleveland: 1, met: 1, loc: 1, pixiv: 1, danbooru: 1 }

function isCJK(s) { return /[\u4e00-\u9fff\u3040-\u30ff]/.test(s) }
function isLatin(s) { return /^[\x20-\x7e]+$/.test(s) && /[a-z]/i.test(s) }

export function pickTerm(engineId, group) {
  if (LATIN_PREFERRED[engineId]) {
    for (const t of group.terms) if (!isCJK(t) && isLatin(t)) return t
  }
  return group.terms[0]
}

export function buildQuery(engineId, groups, raw) {
  const gs = groups && groups.length ? groups : parseGroups(raw)
  if (!gs.length) return String(raw || '').trim()
  const picked = gs.map(function (g) { return pickTerm(engineId, g) })
  // 多个语义组可能挑到同一个词(中英同义),去重避免 "elaina elaina"
  const terms = []
  const seen = new Set()
  for (const t of picked) {
    const k = t.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    terms.push(t)
  }
  if (terms.length === 1) return terms[0]
  if (QUOTE_ENGINES[engineId]) {
    return terms.map(function (k) {
      return /[\s]/.test(k) || isCJK(k) || k.length > 4 ? '"' + k + '"' : k
    }).join(' ')
  }
  return terms.join(' ')
}

function haystack(item) {
  return [
    item.title || '',
    item.url || '',
    item.page || '',
    (item.tags || []).join(' '),
    (item.license && item.license.creator) || '',
  ].join(' ').toLowerCase()
}

/** 每个语义组:组内任一词命中即算该组命中 */
export function scoreItem(item, groups) {
  if (!groups || !groups.length) return { score: 0, groups: 0, matched: [] }
  const hay = haystack(item)
  const title = String(item.title || '').toLowerCase()
  let hitGroups = 0
  let score = 0
  const matched = []
  for (const g of groups) {
    let hit = null
    for (const t of g.terms) {
      const low = t.toLowerCase()
      if (hay.indexOf(low) >= 0) { hit = t; break }
    }
    if (hit) {
      hitGroups++
      matched.push(hit)
      score += 1
      if (title.indexOf(hit.toLowerCase()) >= 0) score += 2
    }
  }
  return { score: score, groups: hitGroups, matched: matched }
}

function byScore(a, b) { return b.score - a.score }

/**
 * mode: 'all' 每个语义组都要命中 | 'any' 命中任一组 | 'off' 不过滤
 * 逐级放宽:要求 n 组 → n-1 → … → 1,凑够 3 条就停
 */
export function applyMatch(items, groups, mode) {
  const list = items.map(function (it) {
    const m = scoreItem(it, groups)
    return Object.assign({}, it, { score: m.score, hits: m.groups, matched: m.matched })
  })
  if (!groups.length || mode === 'off') return list.sort(byScore)
  const total = groups.length
  if (mode === 'any') {
    const kept = list.filter(function (it) { return it.hits >= 1 })
    return (kept.length ? kept : list).sort(byScore)
  }
  for (let need = total; need >= 1; need--) {
    const kept = list.filter(function (it) { return it.hits >= need })
    if (kept.length >= 3 || need === 1) return kept.sort(byScore)
  }
  return []
}
