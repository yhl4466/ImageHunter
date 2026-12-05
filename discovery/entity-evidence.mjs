/**
 * 主体证据与实体消歧(3.4)
 *
 * 所有模块(来源准入、AI 重排、AI 搜索代理)共用这一套判断。
 * 3.4 的关键变化:网页检查结果正式参与判定。
 *  - 搜索标题命中主体 → strong(但标注是否经过网页检查);
 *  - 只在搜索摘要/URL 出现主体 → weak(转待验证);
 *  - 已检查页面(标题/描述/正文/标签/图片 alt)命中 → strong + verified;
 *  - 已检查页面完全没有主体,而搜索摘要命中 → weak + mismatch(摘要与页面内容不一致);
 *  - 命中排除词 / 同名物种 / cosplay 等 → conflict。
 */

const CJK = /[\u4e00-\u9fff]/
const TAXONOMY = /(\(moth\)|\(species\)|\bspecies\b|\bgenus\b|\btaxonomy\b|学名|物种|拉丁学名|昆虫|蛾)/i
const OTHER_ENTITY = /(cosplay|cosplayer|costume|\bcos\b)/i

export function hasCJK(s) { return CJK.test(String(s || '')) }
export function isLatinOnly(s) { return !!s && !hasCJK(s) && /[a-z]/i.test(String(s)) }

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
  for (const t of [...(it.keywords || []), ...(it.work ? [it.work] : []), ...(it.styles || [])]) {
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

function lower(v) { return String(v == null ? '' : v).toLowerCase() }

function textOf(page) {
  const p = page || {}
  const inspected = p.inspected && p.inspected.ok !== false ? p.inspected : null
  const tags = (Array.isArray(p.tags) ? p.tags : []).map(lower).filter(Boolean)
  return {
    title: lower(p.title),
    snippet: lower(p.snippet || p.desc || p.description),
    url: lower(p.url || p.pageUrl || p.page),
    tags,
    inspected: inspected ? {
      title: lower(inspected.title),
      description: lower(inspected.description),
      text: lower(inspected.text || inspected.textSummary || ''),
      tags: (Array.isArray(inspected.tags) ? inspected.tags : []).map(lower).filter(Boolean),
      alts: (Array.isArray(inspected.imageAlts) ? inspected.imageAlts : []).map(lower).filter(Boolean),
      httpStatus: inspected.httpStatus || null,
      checkedAt: inspected.checkedAt || null,
      raw: inspected,
    } : null,
  }
}

function hitsIn(hay, term) {
  const t = lower(term)
  return !!t && hay.includes(t)
}

function findHit(hay, list) { for (const t of list || []) if (hitsIn(hay, t)) return t; return null }

/**
 * 判断候选页面能提供多强的主体证据。
 * 返回 {strength, entity, matched, reasons, verified, contradiction, evidence}
 */
export function assessEntityEvidence(pageOrCandidate, intent) {
  const p = buildSubjectProfile(intent)
  const t = textOf(pageOrCandidate || {})
  const inspected = t.inspected
  const searchTitle = t.title + ' ' + t.tags.join(' ')
  const searchAll = searchTitle + ' ' + t.snippet + ' ' + t.url
  const inspectedTitle = inspected ? (inspected.title + ' ' + inspected.tags.join(' ')) : ''
  const inspectedBody = inspected ? (inspected.description + ' ' + inspected.text + ' ' + inspected.alts.join(' ')) : ''
  const verifiedAll = inspectedTitle + ' ' + inspectedBody
  const allText = searchAll + ' ' + verifiedAll
  const reasons = []
  const matched = []

  const pick = (hit, reason) => {
    if (hit) { matched.push(hit); reasons.push(reason) }
  }
  const result = (strength, entity, extra) => Object.assign({
    strength, entity, matched, reasons,
    verified: !!(extra && extra.verified),
    contradiction: (extra && extra.contradiction) || null,
    evidence: {
      source: inspected ? 'inspection' : 'search',
      verified: !!(extra && extra.verified),
      searchTitle: String((pageOrCandidate && pageOrCandidate.title) || '').slice(0, 200),
      searchSnippet: String((pageOrCandidate && (pageOrCandidate.snippet || pageOrCandidate.description)) || '').slice(0, 300),
      inspected: inspected ? {
        title: String(inspected.raw.title || '').slice(0, 200),
        description: String(inspected.raw.description || '').slice(0, 300),
        textSummary: String(inspected.raw.text || '').slice(0, 400),
        httpStatus: inspected.httpStatus,
        checkedAt: inspected.checkedAt,
      } : null,
    },
  }, extra && extra.extra ? extra.extra : {})

  if (!p.raw && !p.latin.length && !p.aliases.length) {
    reasons.push('没有主体信息')
    return result('none', '')
  }

  if (p.exclude.length) {
    const ex = p.exclude.find((e) => hitsIn(allText, e))
    if (ex) {
      matched.push(ex)
      reasons.push('命中排除词: ' + ex)
      return result('conflict', 'excluded')
    }
  }

  const taxonomy = TAXONOMY.test(allText)
  const otherEntity = OTHER_ENTITY.test(allText)
  const contextAny = findHit(allText, p.context)

  const rawSearchTitle = p.raw && hitsIn(searchTitle, p.raw)
  const rawSearchAny = p.raw && hitsIn(searchAll, p.raw)
  const aliasSearchTitle = findHit(searchTitle, p.aliases)
  const aliasSearchAny = findHit(searchAll, p.aliases)
  const latinSearchTitle = findHit(searchTitle, p.latin)
  const latinSearchAny = findHit(searchAll, p.latin)

  if (inspected) {
    const rawVerified = p.raw && (hitsIn(inspectedTitle, p.raw) || hitsIn(inspectedBody, p.raw))
    const aliasVerified = findHit(inspectedTitle, p.aliases) || findHit(inspectedBody, p.aliases)
    const latinVerified = findHit(inspectedTitle, p.latin) || findHit(inspectedBody, p.latin)

    if (rawVerified || aliasVerified) {
      pick(rawVerified || aliasVerified, hitsIn(inspectedTitle, p.raw || aliasVerified || '') ? '网页检查标题命中主体' : '网页检查正文命中主体')
      if (contextAny) matched.push(contextAny)
      return result('strong', 'subject', { verified: true })
    }
    if (latinVerified) {
      matched.push(latinVerified)
      if (taxonomy) { reasons.push('已检查页面出现分类学语境,疑似同名物种'); return result('conflict', 'latin') }
      if (otherEntity) { reasons.push('已检查页面指向 cosplay/其他实体'); return result('conflict', 'latin') }
      if (findHit(verifiedAll, p.context)) reasons.push('已检查页面:拉丁转写 + 关联作品/领域')
      else reasons.push('已检查页面只有拉丁转写,缺少作品/领域佐证')
      return result('weak', 'latin')
    }
    // 页面已检查但完全没有主体:搜索侧命中也只能算弱证据
    if (rawSearchTitle || aliasSearchTitle) {
      pick(rawSearchTitle || aliasSearchTitle, '搜索标题命中主体,但已检查页面未确认')
      reasons.push('搜索摘要与页面正文不一致,需人工复核')
      return result('weak', 'subject', { contradiction: 'inspected-mismatch' })
    }
    if (rawSearchAny || aliasSearchAny) {
      pick(rawSearchAny || aliasSearchAny, '仅在搜索摘要/URL 出现主体,已检查页面未确认')
      reasons.push('搜索摘要中的关键词不等于页面主体')
      return result('weak', 'subject', { contradiction: 'snippet-only' })
    }
    if (latinSearchTitle || latinSearchAny) {
      matched.push(latinSearchTitle || latinSearchAny)
      if (taxonomy) { reasons.push('仅拉丁转写,且出现分类学语境'); return result('conflict', 'latin') }
      if (otherEntity) { reasons.push('仅拉丁转写,且指向 cosplay/其他实体'); return result('conflict', 'latin') }
      reasons.push('已检查页面只有拉丁转写')
      return result('weak', 'latin', { contradiction: 'inspected-mismatch' })
    }
    reasons.push('已检查页面与搜索摘要均缺少主体证据')
    return result('none', '', { contradiction: 'no-evidence' })
  }

  // 未检查页面:标题是页面级元数据,比摘要更强;但仍标注未验证
  if (rawSearchTitle || aliasSearchTitle) {
    pick(rawSearchTitle || aliasSearchTitle, '搜索结果标题命中主体(未经网页检查)')
    if (contextAny) matched.push(contextAny)
    return result('strong', 'subject', { verified: false })
  }
  if (rawSearchAny || aliasSearchAny) {
    pick(rawSearchAny || aliasSearchAny, '只在搜索摘要/URL 出现主体(未经网页检查)')
    reasons.push('搜索摘要中的关键词不等于页面主体')
    return result('weak', 'subject', { contradiction: 'snippet-only' })
  }
  if (latinSearchTitle || latinSearchAny) {
    matched.push(latinSearchTitle || latinSearchAny)
    if (taxonomy) { reasons.push('仅拉丁转写,且页面出现分类学语境(疑似同名物种)'); return result('conflict', 'latin') }
    if (otherEntity) { reasons.push('仅拉丁转写,且页面指向 cosplay/其他实体'); return result('conflict', 'latin') }
    if (contextAny) { reasons.push('拉丁转写 + 关联作品/领域'); return result('weak', 'latin') }
    reasons.push('仅拉丁转写,缺少作品/领域佐证')
    return result('weak', 'latin')
  }

  reasons.push('缺少主体证据')
  return result('none', '')
}

/** 图库路径只作为辅助,不参与主体判定 */
export function galleryHint(url) {
  return /(gallery|galleries|photos?|artwork|portfolio|album|collection|pixiv|danbooru|wallpaper)/i.test(String(url || ''))
}
