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
  const subjectTerms = Array.from(new Set([subject, ...synonymsFor(subject)].filter(Boolean)))
  const out = []
  const seen = new Set()

  const hasSubject = (q) => {
    const s = String(q || '').toLowerCase()
    return subjectTerms.some((t) => t && s.includes(String(t).toLowerCase()))
  }
  const push = (q, lang, kind, reasons) => {
    const s = String(q || '').replace(/\s+/g, ' ').trim()
    if (!s || seen.has(s.toLowerCase())) return
    // 3.2 主体锁定:没有主体(或其同义词)的查询一律不生成,避免搜到"魔女/摄影"等泛主题
    if (!hasSubject(s)) return
    seen.add(s.toLowerCase())
    out.push({ q: s, lang: lang || (hasCJK(s) ? 'zh' : 'en'), kind: kind || 'base', subject, includesSubject: true, reasons: reasons || [] })
  }

  if (subject) {
    push(subject, hasCJK(subject) ? 'zh' : 'en', 'subject', ['核心主体'])
    const syn = synonymsFor(subject)
    if (syn.length) push(subject + ' ' + syn.slice(0, 2).join(' '), 'en', 'synonym', ['主体 + 同义词'])
  }
  if (subject && styles.length) push(subject + ' ' + styles[0], hasCJK(subject) ? 'zh' : 'en', 'styled', ['主体 + 风格'])
  if (subject && intent.mediaType && intent.mediaType !== 'any') push(subject + ' ' + intent.mediaType, 'en', 'media', ['主体 + 类型'])
  // 旧版对照查询:直接用原始描述,保留用户最初表达
  if (o.rawPrompt && hasSubject(o.rawPrompt)) push(String(o.rawPrompt).trim().slice(0, 100), 'any', 'legacy', ['原始描述(旧版对照)'])

  if (!out.length) {
    // 没识别出主体时退回关键词,但标记 lowConfidence 供诊断
    const fallback = keywords.slice(0, 2).join(' ') || String(o.rawPrompt || '').slice(0, 60)
    if (fallback) {
      out.push({ q: fallback, lang: hasCJK(fallback) ? 'zh' : 'en', kind: 'fallback', subject: '', includesSubject: false, reasons: ['未识别主体,使用关键词兜底'] })
    }
  }
  return out.slice(0, max)
}
