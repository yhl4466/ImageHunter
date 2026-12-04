/**
 * 查询扩展:同义词、多语言、组合查询。纯本地词典,可在 AI 可用时叠加。
 */

export const SYNONYMS = {
  '二次元': ['anime', '动漫', 'animation'],
  '动漫': ['anime', '二次元', 'manga'],
  '插画': ['illustration', 'artwork'],
  '壁纸': ['wallpaper', 'background'],
  '风景': ['landscape', 'scenery'],
  '城市': ['city', 'urban'],
  '星空': ['starry sky', 'night sky', 'galaxy'],
  '人物': ['character', 'portrait', 'person'],
  '猫': ['cat', 'kitten'],
  '狗': ['dog', 'puppy'],
  '花': ['flower', 'blossom'],
  '森林': ['forest', 'woods'],
  '山': ['mountain', 'peak'],
  '海': ['sea', 'ocean'],
  '汽车': ['car', 'automobile'],
  '飞机': ['aircraft', 'airplane'],
  '建筑': ['architecture', 'building'],
  '魔女': ['witch'],
  '伊蕾娜': ['elaina'],
  '像素': ['pixel art'],
  '水彩': ['watercolor'],
  '线稿': ['line art', 'lineart'],
  '头像': ['avatar', 'profile picture'],
  '海报': ['poster'],
  '地图': ['map'],
  '图标': ['icon'],
}

function hasCJK(s) { return /[\u4e00-\u9fff\u3040-\u30ff]/.test(String(s || '')) }

/** 把一组词扩成多语言匹配词(用于相关性与排除判断) */
export function expandTermList(list) {
  const out = []
  for (const t of list || []) {
    const s = String(t || '').trim()
    if (!s) continue
    out.push(s)
    out.push(...synonymsFor(s))
  }
  return Array.from(new Set(out.filter(Boolean))).slice(0, 40)
}

/** 生成用于评分的匹配词与排除词(解决中文需求 vs 英文页面) */
export function buildMatchTerms(intent) {
  const base = [intent.subject, ...(intent.keywords || [])].filter(Boolean)
  return {
    subjectTerms: expandTermList([intent.subject]),
    matchTerms: expandTermList(base),
    excludeTerms: expandTermList(intent.exclude || []),
  }
}

export function synonymsFor(term) {
  const t = String(term || '').trim()
  if (!t) return []
  const hit = SYNONYMS[t] || SYNONYMS[t.toLowerCase()]
  if (hit) return hit.slice(0, 3)
  const out = []
  for (const k of Object.keys(SYNONYMS)) {
    if (t.includes(k) || k.includes(t)) out.push(...SYNONYMS[k].slice(0, 2))
  }
  return Array.from(new Set(out)).slice(0, 3)
}

/**
 * 生成搜索查询,最多 maxQueries 条,已去重。
 * 返回 [{q, lang, kind}]
 */
export function expandQueries(intent, opts) {
  const o = opts || {}
  const max = Math.min(8, o.maxQueries || 5)
  const subject = String(intent.subject || '').trim()
  const keywords = (intent.keywords || []).filter(Boolean)
  const styles = (intent.styles || []).filter(Boolean)
  const out = []
  const seen = new Set()
  const push = (q, lang, kind) => {
    const s = String(q || '').replace(/\s+/g, ' ').trim()
    if (!s || seen.has(s.toLowerCase())) return
    seen.add(s.toLowerCase())
    out.push({ q: s, lang: lang || (hasCJK(s) ? 'zh' : 'en'), kind: kind || 'base' })
  }

  if (subject) push(subject, hasCJK(subject) ? 'zh' : 'en', 'subject')
  const others = keywords.filter((k) => k && k !== subject)
  if (others.length) push(others.slice(0, 2).join(' '), 'any', 'keywords')

  const syn = []
  for (const t of [subject, ...keywords.slice(0, 3)]) syn.push(...synonymsFor(t))
  const synUniq = Array.from(new Set(syn))
  if (synUniq.length) push(synUniq.slice(0, 3).join(' '), 'en', 'synonym')

  if (subject && styles.length) push(subject + ' ' + styles[0], hasCJK(subject) ? 'zh' : 'en', 'styled')
  if (subject && intent.mediaType && intent.mediaType !== 'any') push(subject + ' ' + intent.mediaType, 'en', 'media')

  for (const kw of others.slice(0, 2)) push(kw, hasCJK(kw) ? 'zh' : 'en', 'keyword')
  return out.slice(0, max)
}
