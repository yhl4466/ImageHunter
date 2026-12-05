/**
 * 相关性引擎 v2(3.1)
 *
 * 设计要点:
 * 1) 图片不独立评分,而是把"图片自身文本 → 局部上下文 → 页面主题 → 来源"分层加权;
 * 2) 需求按语义分组(主体/属性/风格/排除),同义词在组内是"或",组间才是"与";
 * 3) 每个结论都有证据(哪个字段命中了哪个词),分数可解释;
 * 4) 质量/来源/完备度/授权与相关性分开,不混成一个黑箱分。
 */

const FIELD_WEIGHTS = [
  { key: 'alt', weight: 1.0 },
  { key: 'caption', weight: 1.0 },
  { key: 'imgTitle', weight: 0.95 },
  { key: 'nearbyText', weight: 0.85 },
  { key: 'anchorText', weight: 0.8 },
  { key: 'pageTitle', weight: 0.6 },
  { key: 'pageH1', weight: 0.6 },
  { key: 'pageDescription', weight: 0.55 },
  { key: 'filename', weight: 0.55 },
  { key: 'imageUrl', weight: 0.45 },
  { key: 'pageText', weight: 0.3 },
  { key: 'sourceDomain', weight: 0.2 },
]

// 只有"这张图自身"的文本才算强证据;nearbyText/anchorText 会混入页面标题/导航,
// 不能把页面级相关自动当成图片级相关。
const STRONG_FIELDS = new Set(['alt', 'caption', 'imgTitle'])
const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'or', 'in', 'on', 'at', 'to', 'for', 'with', 'image', 'photo', 'picture'])

function fieldTexts(asset) {
  let filename = ''
  try {
    const u = new URL(String(asset.imageUrl || ''))
    filename = decodeURIComponent(u.pathname.split('/').pop() || '').replace(/\.[a-z0-9]+$/i, '')
  } catch { filename = '' }
  return {
    // 同一页面大量图片共用的 alt/title 是模板文本,不是这张图的局部证据。
    alt: asset.altShared ? '' : String(asset.alt || '').toLowerCase(),
    caption: String(asset.caption || '').toLowerCase(),
    imgTitle: asset.imgTitleShared ? '' : String(asset.imgTitle || asset.title || '').toLowerCase(),
    nearbyText: String(asset.nearbyText || '').toLowerCase(),
    anchorText: String(asset.anchorText || '').toLowerCase(),
    pageTitle: String(asset.pageTitle || '').toLowerCase(),
    pageH1: String(asset.pageH1 || '').toLowerCase(),
    pageDescription: String(asset.pageDescription || '').toLowerCase(),
    filename: filename.toLowerCase(),
    imageUrl: String(asset.imageUrl || '').toLowerCase(),
    pageText: String(asset.pageText || '').toLowerCase(),
    sourceDomain: String(asset.sourceDomain || '').toLowerCase(),
  }
}

function cleanTerms(list) {
  const out = []
  for (const raw of list || []) {
    const t = String(raw == null ? '' : raw).trim().toLowerCase()
    if (!t || t.length < 1 || STOP.has(t)) continue
    out.push(t)
  }
  return Array.from(new Set(out))
}

/** 从 intent 构建语义分组;同义词在组内是"或" */
export function buildRequirementGroups(intent) {
  const it = intent || {}
  const rawSubject = String(it.subject || '').trim()
  const m = /^(.+?)[（(](.+?)[)）]\s*$/.exec(rawSubject)
  const primary = m && m[1].trim() ? m[1].trim() : rawSubject
  const qualifier = m && m[2].trim() ? m[2].trim() : ''
  const subject = cleanTerms([primary, rawSubject, ...(it.subjectTerms || [])])
  const subjectSet = new Set(subject)
  const keywords = cleanTerms([...(it.keywords || []), ...(it.matchTerms || []), qualifier]).filter((t) => !subjectSet.has(t))
  return {
    subject,
    keywords,
    styles: cleanTerms(it.styles || []),
    exclude: cleanTerms([...(it.excludeTerms || []), ...(it.exclude || [])]),
  }
}

function bestMatch(terms, texts) {
  // 返回该组命中的最佳证据:{field, weight, term, phrase}
  let best = null
  for (const term of terms) {
    for (const f of FIELD_WEIGHTS) {
      const hay = texts[f.key]
      if (!hay || !hay.includes(term)) continue
      let weight = f.weight
      // 精确短语(带空格且整段出现)额外加权
      const phrase = term.includes(' ') && hay.includes(term)
      if (phrase) weight = Math.min(1, weight + 0.1)
      if (!best || weight > best.weight) best = { field: f.key, weight: +weight.toFixed(2), term, phrase: !!phrase }
    }
  }
  return best
}

function qualityScore(asset) {
  const w = Number(asset.width) || 0
  const h = Number(asset.height) || 0
  let score = 0.5
  if (w && h) {
    score = Math.max(0.1, Math.min(1, (w * h) / 1000000 / 2))
    if (w < 400) score = Math.min(score, 0.3)
  }
  const fmt = String(asset.format || asset.mimeType || '').toUpperCase()
  if (/JPEG|PNG|WEBP|AVIF/.test(fmt)) score = Math.min(1, score + 0.1)
  if (fmt === 'GIF') score = Math.min(score, 0.6)
  if (fmt === 'SVG') score = Math.min(score, 0.5)
  return +score.toFixed(3)
}

function completenessScore(asset) {
  let n = 0
  if (asset.width && asset.height) n += 1
  if (asset.format || asset.mimeType) n += 1
  if (asset.imageUrl) n += 1
  if (asset.sourcePage) n += 1
  return +(n / 4).toFixed(3)
}

/**
 * 评分主入口。
 * opts: { sourceScore, threshold }
 * 返回:相关性/质量/来源/完备度 + 分组证据 + 低置信标记(不混成一个分数)
 */
export function scoreAsset(asset, intent, opts) {
  const o = opts || {}
  const texts = fieldTexts(asset || {})
  const groups = buildRequirementGroups(intent)
  const threshold = o.threshold == null ? ((intent && intent.relevanceThreshold) || 0.35) : o.threshold

  const evidence = []
  const missing = []

  const subjectHit = groups.subject.length ? bestMatch(groups.subject, texts) : null
  if (subjectHit) evidence.push(Object.assign({ group: 'subject' }, subjectHit))
  else if (groups.subject.length) missing.push('主体')

  const keywordHit = groups.keywords.length ? bestMatch(groups.keywords, texts) : null
  if (keywordHit) evidence.push(Object.assign({ group: 'keywords' }, keywordHit))
  else if (groups.keywords.length) missing.push('关键词')

  const styleHit = groups.styles.length ? bestMatch(groups.styles, texts) : null
  if (styleHit) evidence.push(Object.assign({ group: 'styles' }, styleHit))
  else if (groups.styles.length) missing.push('风格')

  // 页面主题:只看页面级字段
  const pageTexts = { pageTitle: texts.pageTitle, pageH1: texts.pageH1, pageDescription: texts.pageDescription, pageText: texts.pageText }
  const pageTerms = cleanTerms([...(groups.subject || []), ...(groups.keywords || [])])
  const pageHit = pageTerms.length ? bestMatch(pageTerms, pageTexts) : null

  // 排除词一票否决(所有字段都查)
  const excluded = []
  for (const ex of groups.exclude) {
    for (const f of FIELD_WEIGHTS) {
      if (texts[f.key] && texts[f.key].includes(ex)) { excluded.push({ term: ex, field: f.key }); break }
    }
  }

  const subjectScore = subjectHit ? subjectHit.weight : 0
  const keywordScore = keywordHit ? keywordHit.weight : 0
  const styleScore = styleHit ? styleHit.weight : 0
  const themeScore = pageHit ? pageHit.weight : 0

  let relevance
  if (!groups.subject.length && !groups.keywords.length) {
    relevance = 0.5 // 没有任何需求词,不做文本判断
  } else {
    relevance = 0.45 * subjectScore + 0.25 * keywordScore + 0.1 * styleScore + 0.2 * themeScore
  }
  relevance = +Math.max(0, Math.min(1, relevance)).toFixed(3)

  // 证据强度:有没有"图片自身/局部"的文本
  const strongFields = FIELD_WEIGHTS.filter((f) => STRONG_FIELDS.has(f.key) && texts[f.key])
  const maxFieldWeight = Math.max(0, ...FIELD_WEIGHTS.filter((f) => texts[f.key]).map((f) => f.weight))
  const evidenceWeak = strongFields.length === 0 || maxFieldWeight < 0.6

  const quality = qualityScore(asset || {})
  const completeness = completenessScore(asset || {})
  const sourceScore = o.sourceScore == null ? 0.5 : +Math.max(0, Math.min(1, o.sourceScore)).toFixed(3)

  let filteredReason = null
  let reviewFlag = null
  // 页面/关键词命中不能替代主体命中;图片自身或局部文本没有主体时不下结论。
  if (groups.subject.length && !subjectHit) {
    filteredReason = '图片自身/局部文本未命中主体,不能仅凭页面主题通过'
    reviewFlag = 'low-confidence'
  }
  const area = (Number(asset.width) || 0) * (Number(asset.height) || 0)
  if (!filteredReason && asset.width && asset.height && (Number(asset.width) < 200 || Number(asset.height) < 200)) {
    filteredReason = '图片尺寸过小(' + asset.width + '×' + asset.height + '),疑似图标/缩略图'
    reviewFlag = 'low-confidence'
  }
  if (!filteredReason && area && Number(asset.pageMaxArea) > 0 && area < Number(asset.pageMaxArea) * 0.45) {
    filteredReason = '同一页面存在更大的主图,该图疑似卡片/缩略图'
    reviewFlag = 'low-confidence'
  }
  // 图片局部文本(alt/图注/图片标题/附近文字/锚文本)才算"看到这张图";
  // 只有页面标题/正文命中时,即使页面整体相关,也不能断言这张图就是目标。
  const localStrong = evidence.some((e) => STRONG_FIELDS.has(e.field))
  if (excluded.length) {
    filteredReason = '命中排除词: ' + excluded.map((x) => x.term).slice(0, 3).join(', ')
    reviewFlag = null
  } else if (filteredReason) { /* 主体缺失已标记,保留原因 */ }
  else if (!localStrong && evidence.length) {
    filteredReason = '图片局部文本证据不足(仅有页面级/URL 文本),标记待复核'
    reviewFlag = 'low-confidence'
  } else if (relevance < threshold) {
    if (evidenceWeak) {
      filteredReason = '证据不足(无 alt/图注/附近文本),标记待复核'
      reviewFlag = 'low-confidence'
    } else {
      filteredReason = '相关度 ' + relevance.toFixed(2) + ' 低于阈值 ' + threshold
    }
  }
  if (!filteredReason && intent && intent.minWidth && asset.width && asset.width < intent.minWidth) filteredReason = '宽度 ' + asset.width + ' < ' + intent.minWidth
  if (!filteredReason && intent && intent.formats && intent.formats.length && asset.format) {
    const fmt = String(asset.format).toUpperCase().replace('JPG', 'JPEG')
    if (!intent.formats.map((f) => String(f).toUpperCase()).includes(fmt)) filteredReason = '格式 ' + fmt + ' 不在允许列表'
  }

  const reasons = []
  for (const e of evidence) reasons.push(e.group + ' 命中「' + e.term + '」(' + e.field + ')')
  if (excluded.length) reasons.push('排除词命中: ' + excluded.map((x) => x.term + '@' + x.field).join(', '))
  if (pageHit) reasons.push('页面主题命中「' + pageHit.term + '」(' + pageHit.field + ')')
  if (reviewFlag) reasons.push('缺少图片局部文本,无法确认')
  if (asset.width && asset.height) reasons.push('尺寸 ' + asset.width + '×' + asset.height)
  if (asset.format) reasons.push('格式 ' + asset.format)

  return {
    relevance,
    quality,
    sourceScore,
    completeness,
    dimensions: { subject: +subjectScore.toFixed(2), keywords: +keywordScore.toFixed(2), styles: +styleScore.toFixed(2), pageTheme: +themeScore.toFixed(2) },
    evidence,
    missing,
    excluded: excluded.map((x) => x.term),
    matched: evidence.map((e) => e.term),
    reasons,
    pass: !filteredReason,
    filteredReason,
    reviewFlag,
    confidence: evidenceWeak ? 0.3 : +(0.5 + Math.min(0.5, relevance)).toFixed(2),
    threshold,
    licenseStatus: (asset && asset.licenseStatus) || 'unknown',
    method: 'rules:weighted-v2',
  }
}

/** 页面级相关性:标题/H1/描述/正文/URL 加权,不做硬淘汰 */
export function scorePageRelevance(page, terms) {
  const ts = (terms || []).map((t) => String(t).toLowerCase()).filter(Boolean)
  if (!ts.length) return 1
  const fields = [
    { text: String((page && page.title) || '').toLowerCase(), w: 1.0 },
    { text: String((page && page.h1) || '').toLowerCase(), w: 0.9 },
    { text: String((page && page.description) || '').toLowerCase(), w: 0.8 },
    { text: String((page && page.text) || '').toLowerCase(), w: 0.4 },
    { text: String((page && page.url) || '').toLowerCase(), w: 0.5 },
  ]
  let best = 0
  for (const t of ts) {
    for (const f of fields) if (f.text.includes(t)) best = Math.max(best, f.w)
  }
  return best
}

export function explainScore(score) {
  if (!score) return '未评估'
  const d = score.dimensions || {}
  return '相关度 ' + Math.round((score.relevance || 0) * 100) + '%(主体 ' + Math.round((d.subject || 0) * 100)
    + '% · 属性 ' + Math.round((d.keywords || 0) * 100) + '% · 页面 ' + Math.round((d.pageTheme || 0) * 100) + '%)'
}
