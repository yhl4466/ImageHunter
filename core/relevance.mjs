/**
 * 规则驱动的图片相关性评估。
 * 明确区分五个维度,不做"视觉识别概率"式的黑箱打分:
 *   relevance    文本匹配度(标题/alt/文件名/URL/页面正文)
 *   quality      分辨率与格式
 *   sourceScore  来源可信度(来自来源发现阶段的域名评分)
 *   completeness 元数据完整度
 *   license      授权信息状况(不参与相关性,单独展示)
 */

const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'or', 'in', 'on', 'at', 'to', 'for', 'with', 'image', 'photo', 'picture'])

function terms(intent) {
  const out = []
  const push = (t) => {
    const s = String(t || '').trim().toLowerCase()
    if (!s || s.length < 1) return
    if (STOP.has(s)) return
    out.push(s)
  }
  // 优先用多语言匹配词(NL 层已做同义词扩展),否则退回原始关键词
  if (Array.isArray(intent.matchTerms) && intent.matchTerms.length) {
    for (const t of intent.matchTerms) push(t)
    return Array.from(new Set(out))
  }
  if (intent.subject) push(intent.subject)
  for (const k of intent.keywords || []) push(k)
  return Array.from(new Set(out))
}

function assetText(asset) {
  return [
    asset.alt || '',
    asset.pageTitle || '',
    asset.pageText || '',
    asset.imageUrl || '',
    asset.sourcePage || '',
    (asset.tags || []).join(' '),
  ].join(' ').toLowerCase()
}

function qualityScore(asset) {
  const w = Number(asset.width) || 0
  const h = Number(asset.height) || 0
  let score = 0.5
  if (w && h) {
    const mp = (w * h) / 1000000
    score = Math.max(0.1, Math.min(1, mp / 2)) // 2MP 及以上视为满档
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
 * 评估一张候选图片。
 * opts: { sourceScore, threshold }
 * 返回可解释的评分对象。
 */
export function scoreAsset(asset, intent, opts) {
  const o = opts || {}
  const ts = terms(intent || {})
  const text = assetText(asset)
  const reasons = []

  const matched = []
  for (const t of ts) if (text.includes(t)) matched.push(t)

  // 排除词一票否决
  const excluded = []
  const exList = (intent && Array.isArray(intent.excludeTerms) && intent.excludeTerms.length) ? intent.excludeTerms : ((intent && intent.exclude) || [])
  for (const ex of exList) {
    const e = String(ex).toLowerCase().trim()
    if (e && text.includes(e)) excluded.push(e)
  }

  const coverage = ts.length ? matched.length / ts.length : 0
  let relevance = coverage
  // 主体命中(含多语言同义词)是强信号
  const subjectTerms = (intent && Array.isArray(intent.subjectTerms) && intent.subjectTerms.length)
    ? intent.subjectTerms.map((t) => String(t).toLowerCase())
    : (intent && intent.subject ? [String(intent.subject).toLowerCase()] : [])
  const subjectHit = subjectTerms.some((t) => t && text.includes(t))
  if (subjectHit) relevance = Math.min(1, relevance + 0.3)
  if (intent && intent.subject) {
    const subj = String(intent.subject).toLowerCase()
    if (String(asset.pageTitle || '').toLowerCase().includes(subj)) relevance = Math.min(1, relevance + 0.1)
    if (String(asset.alt || '').toLowerCase().includes(subj)) relevance = Math.min(1, relevance + 0.1)
  }
  relevance = +Math.max(0, Math.min(1, relevance)).toFixed(3)

  const quality = qualityScore(asset)
  const completeness = completenessScore(asset)
  const sourceScore = o.sourceScore == null ? 0.5 : +Math.max(0, Math.min(1, o.sourceScore)).toFixed(3)
  const threshold = o.threshold == null ? ((intent && intent.relevanceThreshold) || 0.35) : o.threshold

  let filteredReason = null
  if (excluded.length) filteredReason = '命中排除词: ' + excluded.slice(0, 3).join(', ')
  else if (relevance < threshold) filteredReason = '相关度 ' + relevance.toFixed(2) + ' 低于阈值 ' + threshold

  // 已知尺寸时才做硬性过滤;未知尺寸留给下载后复查
  if (!filteredReason && intent && intent.minWidth && asset.width && asset.width < intent.minWidth) {
    filteredReason = '宽度 ' + asset.width + ' < ' + intent.minWidth
  }
  if (!filteredReason && intent && intent.formats && intent.formats.length && asset.format) {
    const fmt = String(asset.format).toUpperCase().replace('JPG', 'JPEG')
    if (!intent.formats.map((f) => String(f).toUpperCase()).includes(fmt)) filteredReason = '格式 ' + fmt + ' 不在允许列表'
  }

  if (matched.length) reasons.push('命中关键词: ' + matched.slice(0, 5).join(', '))
  if (excluded.length) reasons.push('命中排除词: ' + excluded.join(', '))
  if (asset.width && asset.height) reasons.push('尺寸 ' + asset.width + '×' + asset.height)
  if (asset.format) reasons.push('格式 ' + asset.format)
  reasons.push('来源分 ' + sourceScore.toFixed(2) + ' · 完备度 ' + completeness.toFixed(2))

  return {
    relevance,
    quality,
    sourceScore,
    completeness,
    matched,
    excluded,
    reasons,
    pass: !filteredReason,
    filteredReason,
    threshold,
    licenseStatus: asset.licenseStatus || 'unknown',
    method: 'rules:text+metadata',
  }
}

/**
 * 页面级相关性:判断"这个页面值不值得继续抓/提取图片"。
 * 只用页面标题、正文片段、URL,不调用模型。
 */
export function scorePageRelevance(page, terms) {
  const ts = (terms || []).map((t) => String(t).toLowerCase()).filter(Boolean)
  if (!ts.length) return 1
  const title = String((page && page.title) || '').toLowerCase()
  const text = String((page && page.text) || '').toLowerCase()
  const url = String((page && page.url) || '').toLowerCase()
  let hits = 0
  let titleHit = false
  for (const t of ts) {
    if (!t) continue
    if (text.includes(t) || url.includes(t)) hits += 1
    if (title.includes(t)) titleHit = true
  }
  const coverage = hits / ts.length
  return +Math.min(1, coverage + (titleHit ? 0.25 : 0)).toFixed(3)
}

/** 面向界面的简要说明 */
export function explainScore(score) {
  if (!score) return '未评估'
  return '相关度 ' + Math.round(score.relevance * 100) + '% · 质量 ' + Math.round(score.quality * 100) + '% · 来源 ' + Math.round(score.sourceScore * 100) + '%'
}
