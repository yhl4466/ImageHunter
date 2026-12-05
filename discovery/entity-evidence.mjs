/**
 * 主体证据与实体消歧(3.2.1)
 *
 * 所有模块(来源准入、AI 重排)共用这一套判断,避免各自一套逻辑。
 * 设计原则:搜索结果里出现一个相似词,不等于找到了目标实体。
 */

const CJK = /[\u4e00-\u9fff]/
const TAXONOMY = /(\(moth\)|\(species\)|\bspecies\b|\bgenus\b|\btaxonomy\b|学名|物种|拉丁学名|昆虫|蛾)/i
const OTHER_ENTITY = /(cosplay|cosplayer|costume|cos)/i

export function hasCJK(s) { return CJK.test(String(s || '')) }
export function isLatinOnly(s) { return !!s && !hasCJK(s) && /[a-z]/i.test(String(s)) }

/**
 * 把 intent 拆成证据层级:
 *  - raw:用户指定主体原文
 *  - aliases:人工/AI 确认的别名(非拉丁转写)
 *  - latin:拉丁转写/其他语言拼写(只能帮助召回)
 *  - context:关联作品/领域/必要关键词(用于消歧)
 *  - exclude:排除条件
 */
export function buildSubjectProfile(intent) {
  const it = intent || {}
  const raw = String(it.subject || '').trim()
  const rawLower = raw.toLowerCase()
  const all = []
  for (const t of (it.subjectTerms || [])) {
    const s = String(t || '').trim()
    if (!s) continue
    if (!all.some((x) => x.toLowerCase() === s.toLowerCase())) all.push(s)
  }
  if (raw && !all.some((x) => x.toLowerCase() === rawLower)) all.unshift(raw)
  const latin = []
  const aliases = []
  for (const t of all) {
    if (t.toLowerCase() === rawLower) continue
    if (isLatinOnly(t)) latin.push(t)
    else aliases.push(t)
  }
  const context = []
  for (const t of [...(it.keywords || []), ...(it.work ? [it.work] : [])]) {
    const s = String(t || '').trim()
    if (!s || s.toLowerCase() === rawLower) continue
    if (all.some((x) => x.toLowerCase() === s.toLowerCase())) continue
    if (!context.some((x) => x.toLowerCase() === s.toLowerCase())) context.push(s)
  }
  const exclude = []
  for (const t of [...(it.exclude || []), ...(it.excludeTerms || [])]) {
    const s = String(t || '').trim()
    if (s && !exclude.some((x) => x.toLowerCase() === s.toLowerCase())) exclude.push(s)
  }
  return { raw, rawLower, aliases, latin, context, exclude, terms: all }
}

function textOf(page) {
  return {
    title: String((page && page.title) || '').toLowerCase(),
    snippet: String((page && (page.snippet || page.desc || page.description)) || '').toLowerCase(),
    url: String((page && (page.url || page.page)) || '').toLowerCase(),
    tags: (Array.isArray(page && page.tags) ? page.tags : []).map((t) => String(t).toLowerCase()).filter(Boolean),
  }
}

function hitsIn(hay, term) {
  const t = String(term || '').toLowerCase()
  return !!t && hay.includes(t)
}

/**
 * 判断一个候选页面能提供多强的主体证据。
 * 返回 {strength:'strong'|'weak'|'none'|'conflict', entity:'subject'|'latin'|'other'|'', matched:[], reasons:[]}
 */
export function assessEntityEvidence(pageOrCandidate, intent) {
  const p = buildSubjectProfile(intent)
  const t = textOf(pageOrCandidate || {})
  const titleText = t.title + ' ' + t.tags.join(' ')
  const allText = t.title + ' ' + t.snippet + ' ' + t.url + ' ' + t.tags.join(' ')
  const reasons = []
  const matched = []

  if (!p.raw && !p.latin.length && !p.aliases.length) {
    return { strength: 'none', entity: '', matched, reasons: ['没有主体信息'] }
  }

  const rawInTitle = p.raw && hitsIn(titleText, p.raw)
  const rawAnywhere = p.raw && hitsIn(allText, p.raw)
  const aliasHitTitle = p.aliases.find((a) => hitsIn(titleText, a))
  const aliasHitAny = p.aliases.find((a) => hitsIn(allText, a))
  const latinHitTitle = p.latin.find((a) => hitsIn(titleText, a))
  const latinHitAny = p.latin.find((a) => hitsIn(allText, a))
  const contextHitTitle = p.context.find((c) => hitsIn(titleText, c))
  const contextHitAny = p.context.find((c) => hitsIn(allText, c))
  const taxonomy = TAXONOMY.test(allText)
  const otherEntity = OTHER_ENTITY.test(allText)

  if (p.exclude.length) {
    const ex = p.exclude.find((e) => hitsIn(allText, e))
    if (ex) return { strength: 'conflict', entity: 'excluded', matched: [ex], reasons: ['命中排除词: ' + ex] }
  }

  if (rawInTitle || rawAnywhere) {
    matched.push(p.raw)
    if (contextHitAny) matched.push(contextHitAny)
    reasons.push(rawInTitle ? '标题命中主体原文' : '正文/URL 命中主体原文')
    return { strength: 'strong', entity: 'subject', matched, reasons }
  }

  if (aliasHitTitle || aliasHitAny) {
    matched.push(aliasHitAny || aliasHitTitle)
    if (contextHitAny) matched.push(contextHitAny)
    reasons.push('命中确认别名')
    return { strength: 'strong', entity: 'subject', matched, reasons }
  }

  // 只有拉丁转写:必须考虑同名物种/普通词/其他实体
  if (latinHitTitle || latinHitAny) {
    matched.push(latinHitAny || latinHitTitle)
    if (taxonomy) {
      reasons.push('仅拉丁转写,且页面出现分类学语境(疑似同名物种)')
      return { strength: 'conflict', entity: 'latin', matched, reasons }
    }
    if (otherEntity) {
      reasons.push('仅拉丁转写,且页面指向 cosplay/其他实体')
      return { strength: 'conflict', entity: 'latin', matched, reasons }
    }
    // 拉丁转写 + 关联作品/领域,才勉强算中等证据(仍不是 strong)
    if (contextHitAny) {
      reasons.push('拉丁转写 + 关联作品/领域')
      return { strength: 'weak', entity: 'latin', matched, reasons }
    }
    reasons.push('仅拉丁转写,缺少作品/领域佐证')
    return { strength: 'weak', entity: 'latin', matched, reasons }
  }

  return { strength: 'none', entity: '', matched, reasons: ['缺少主体证据'] }
}

/** 图库路径只作为辅助,不参与主体判定 */
export function galleryHint(url) {
  return /(gallery|galleries|photos?|artwork|portfolio|album|collection|pixiv|danbooru|wallpaper)/i.test(String(url || ''))
}
