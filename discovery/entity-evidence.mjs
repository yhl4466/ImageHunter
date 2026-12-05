/**
 * 主体证据与实体消歧(3.4.1)
 * 组合证据:名称 + 作品/领域 + 页面区域;拉丁单独出现仍为 weak。
 */
const CJK = /[\u4e00-\u9fff]/
const TAXONOMY = /(\(moth\)|\(species\)|\bspecies\b|\bgenus\b|\btaxonomy\b|学名|物种|拉丁学名|昆虫|蛾)/i
const OTHER_ENTITY = /(cosplay|cosplayer|costume|\bcos\b)/i

const GENERIC = new Set([
  'anime','animation','manga','illustration','illustrations','art','arts','artwork','artworks','drawing','drawings',
  'fanart','fan art','official','official art','photo','photos','photography','picture','pictures','image','images',
  'wallpaper','wallpapers','character','characters','witch','figure','figures','poster','icon','avatar',
  'best','top','new','popular','trending','fan','fans','drawings','drawing','gallery','galleries','collection','collections',
  'board','boards','ideas','hd','4k','desktop','mobile','phone','high','quality','resolution','officialart',
])
const SITE_TERMS = new Set([
  'zerochan','fandom','pixiv','artstation','deviantart','tumblr','pinterest','twitter','xcom','reddit','facebook','instagram',
  'youtube','danbooru','wallhaven','alphacoders','animepictures','searx','bing','google','duckduckgo','baidu','wiki','wikipedia',
])
const STOPWORDS = new Set(['of','the','and','no','de','la','le','du','des','en','for','to','with','by','on','in','at','from','a','an'])
const GENERIC_CJK = new Set([
  '动漫','动画','漫画','插画','插图','同人','同人图','官图','官方','绘画','绘画作品','作品','图片','照片','摄影',
  '壁纸','高清','二次元','角色','人物','头像','海报','图标','素材','图集','图片集',
])

function decodeText(v) {
  return String(v == null ? '' : v)
    .replace(/&#x27;|&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"').replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&nbsp;/gi, ' ')
}

function normalize(v) { return decodeText(v).normalize('NFKC').replace(/\s+/g, ' ').trim() }
function matchable(v) { return lower(v).replace(/['’]s\b/g, '').replace(/['’]/g, '') }
function lower(v) { return normalize(v).toLowerCase() }
export function hasCJK(s) { return CJK.test(String(s || '')) }
export function isLatinOnly(s) { return !!s && !hasCJK(s) && /[a-z]/i.test(String(s)) }

export function splitSubject(rawValue) {
  const full = normalize(rawValue)
  const m = /^(.+?)[（(](.+?)[)）]\s*$/.exec(full)
  if (m && normalize(m[1]).length >= 2 && normalize(m[2])) {
    return { full, primary: normalize(m[1]), qualifier: normalize(m[2]) }
  }
  return { full, primary: full, qualifier: '' }
}

function isGenericTerm(term) {
  const t = lower(term)
  if (!t) return true
  if (GENERIC.has(t) || GENERIC_CJK.has(t)) return true
  if (SITE_TERMS.has(t.replace(/[^a-z0-9]/g, ''))) return true
  if (hasCJK(t) && t.length < 2) return true
  return false
}

function tokensOf(term) { return lower(term).split(/[^a-z0-9']+/).filter(Boolean) }

function isSiteTerm(term) {
  const tokens = tokensOf(term)
  return tokens.some((t) => SITE_TERMS.has(t)) || SITE_TERMS.has(tokens.join(''))
}

function isNameOnlyPhrase(term, nameLower) {
  const tokens = tokensOf(term)
  if (!tokens.length) return false
  if (nameLower.has(tokens[0])) return true
  const hasName = tokens.some((t) => nameLower.has(t))
  if (!hasName) return false
  const otherMeaningful = tokens.some((t) => !nameLower.has(t) && !isGenericTerm(t) && !STOPWORDS.has(t))
  return !otherMeaningful
}

export function contextTermsFromText(value) {
  const s = normalize(value)
  const out = []
  const push = (t) => {
    const x = normalize(t).replace(/['’]s\b/g, '')
    if (!x || isGenericTerm(x)) return
    if (!out.some((y) => lower(y) === lower(x))) out.push(x)
  }
  for (const m of s.matchAll(/[\u4e00-\u9fff]{2,16}/g)) push(m[0])
  const words = (s.toLowerCase().match(/[a-z0-9][a-z0-9'-]{1,30}/g) || [])
  for (let i = 0; i < words.length; i++) {
    // 查询/证据里的单个拉丁词太容易是修饰词(如 wandering);作品上下文只取短语
    if (i + 1 < words.length && !STOPWORDS.has(words[i]) && !STOPWORDS.has(words[i + 1])) {
      const two = words[i] + ' ' + words[i + 1]
      if (!isGenericTerm(words[i]) || !isGenericTerm(words[i + 1])) push(two)
    }
    if (i + 2 < words.length && !STOPWORDS.has(words[i]) && !STOPWORDS.has(words[i + 2])) {
      const three = words[i] + ' ' + words[i + 1] + ' ' + words[i + 2]
      if (!isGenericTerm(words[i]) || !isGenericTerm(words[i + 1]) || !isGenericTerm(words[i + 2])) push(three)
    }
  }
  return out
}

export function buildSubjectProfile(intent, opts) {
  const it = intent || {}
  const extra = (opts && opts.extraContext) || []
  const split = splitSubject(it.subject)
  const raw = split.full
  const rawLower = lower(raw)
  const names = []
  const seen = new Set()
  const addName = (value, kind) => {
    const t = normalize(value)
    if (!t || isGenericTerm(t)) return
    const k = lower(t)
    if (seen.has(k)) return
    seen.add(k)
    names.push({ text: t, kind, latin: isLatinOnly(t) })
  }
  addName(raw, 'raw')
  if (split.primary && lower(split.primary) !== rawLower) addName(split.primary, 'primary')
  for (const t of (it.subjectTerms || [])) addName(t, 'term')
  if (!names.length && split.primary) addName(split.primary, 'primary')
  const latin = names.filter((x) => x.latin).map((x) => x.text)
  const aliases = names.filter((x) => !x.latin).map((x) => x.text)
  const nameTexts = names.map((x) => x.text)
  const nameLower = new Set(nameTexts.map(lower))

  const workTerms = []
  const pushWork = (value) => {
    for (let piece of [normalize(value), ...contextTermsFromText(value)]) {
      piece = String(piece).replace(/['’]s\b/g, '')
      if (!piece || isGenericTerm(piece)) continue
      if (isSiteTerm(piece)) continue
      if (isNameOnlyPhrase(piece, nameLower)) continue
      const k = lower(piece)
      if (nameLower.has(k)) continue
      if (workTerms.some((x) => lower(x) === k)) continue
      workTerms.push(piece)
    }
  }
  pushWork(split.qualifier)
  pushWork(it.work)
  for (const k of (it.keywords || [])) pushWork(k)
  for (const k of (it.matchTerms || [])) pushWork(k)
  for (const k of extra) pushWork(k)

  const generic = []
  for (const t of (it.styles || [])) {
    const s = normalize(t)
    if (s && !generic.some((x) => lower(x) === lower(s))) generic.push(s)
  }
  const exclude = []
  for (const t of [...(it.exclude || []), ...(it.excludeTerms || [])]) {
    const s = normalize(t)
    if (s && !exclude.some((x) => lower(x) === lower(s))) exclude.push(s)
  }
  return {
    raw, primary: split.primary, qualifier: split.qualifier, names, nameTexts, latin, aliases,
    workTerms, generic, exclude, terms: nameTexts,
  }
}

function decodeUrl(value) {
  try { return decodeURIComponent(String(value || '').replace(/\+/g, ' ')) } catch { return String(value || '') }
}

function urlTagsOf(url) {
  const u = String(url || '')
  const out = []
  let m = /pixiv\.net\/tags\/([^/?#]+)/i.exec(u)
  if (m) out.push(decodeUrl(m[1]).replace(/_/g, ' '))
  try {
    const parsed = new URL(u)
    for (const key of ['tags', 'tag']) {
      const v = parsed.searchParams.get(key)
      if (v) for (const part of v.split(/[,\s]+/)) if (part) out.push(decodeUrl(part).replace(/_/g, ' '))
    }
  } catch { /* ignore */ }
  return out.filter(Boolean)
}

function textOf(page) {
  const p = page || {}
  const inspected = p.inspected && p.inspected.ok !== false ? p.inspected : null
  const tags = (Array.isArray(p.tags) ? p.tags : []).map(lower).filter(Boolean)
  const rawUrl = String(p.url || p.pageUrl || p.page || '')
  const url = lower(decodeUrl(rawUrl))
  const urlText = url.replace(/[-_.%+]+/g, ' ')
  const urlTags = urlTagsOf(decodeUrl(rawUrl)).map(lower).filter(Boolean)
  return {
    title: lower(p.title),
    h1: lower(p.h1),
    snippet: lower(p.snippet || p.desc || p.description),
    url,
    urlText,
    urlTags,
    tags,
    inspected: inspected ? {
      title: lower(inspected.title), h1: lower(inspected.h1), description: lower(inspected.description),
      text: lower(inspected.mainText || inspected.text || inspected.textSummary || ''),
      tags: (Array.isArray(inspected.tags) ? inspected.tags : []).map(lower).filter(Boolean),
      alts: (Array.isArray(inspected.imageAlts) ? inspected.imageAlts : []).map(lower).filter(Boolean),
      httpStatus: inspected.httpStatus || null, checkedAt: inspected.checkedAt || null, raw: inspected,
    } : null,
  }
}

function escapeRe(s) {
  const special = '\\^$.*+?()[]{}|'
  return String(s).split('').map((ch) => (special.indexOf(ch) >= 0 ? '\\' + ch : ch)).join('')
}

function hitsIn(hay, term) {
  const h = matchable(hay)
  const t = matchable(term)
  if (!t || !h) return false
  if (hasCJK(t)) return h.includes(t)
  return new RegExp('(^|[^a-z0-9])' + escapeRe(t) + '(?=$|[^a-z0-9])', 'i').test(h)
}

function findHit(hay, list) { for (const t of list || []) if (hitsIn(hay, t)) return t; return null }

export function assessEntityEvidence(pageOrCandidate, intent, opts) {
  const p = buildSubjectProfile(intent, opts)
  const page = pageOrCandidate || {}
  const t = textOf(page)
  const inspected = t.inspected
  const reasons = []
  const matched = []
  const pick = (hit, reason) => { if (hit) { matched.push(hit); reasons.push(reason) } }
  const searchTitle = [t.title, t.h1, t.tags.join(' ')].filter(Boolean).join(' ')
  const searchBody = [t.snippet, t.url, t.urlText, t.urlTags.join(' ')].filter(Boolean).join(' ')
  const inspectedTitle = inspected ? [inspected.title, inspected.h1, inspected.tags.join(' ')].filter(Boolean).join(' ') : ''
  const inspectedBody = inspected ? [inspected.description, inspected.text, inspected.alts.join(' ')].filter(Boolean).join(' ') : ''
  const verifiedAll = inspectedTitle + ' ' + inspectedBody
  const allText = [searchTitle, searchBody, verifiedAll].filter(Boolean).join(' ')

  const result = (strength, entity, extra) => Object.assign({
    strength, entity, matched, reasons,
    verified: !!(extra && extra.verified),
    contradiction: (extra && extra.contradiction) || null,
    confidence: strength === 'strong' ? (extra && extra.verified ? 0.95 : 0.8) : (strength === 'weak' ? 0.45 : (strength === 'conflict' ? 0.05 : 0)),
    evidence: {
      source: inspected ? 'inspection' : 'search', verified: !!(extra && extra.verified),
      searchTitle: String(page.title || '').slice(0, 200),
      searchSnippet: String(page.snippet || page.description || '').slice(0, 300),
      subject: {
        raw: p.raw, primary: p.primary, qualifier: p.qualifier,
        nameMatched: (extra && extra.nameMatched) || null, nameField: (extra && extra.nameField) || null,
        workMatched: (extra && extra.workMatched) || null, workField: (extra && extra.workField) || null,
        latinOnly: !!(extra && extra.latinOnly),
      },
      inspected: inspected ? {
        title: String(inspected.raw.title || '').slice(0, 200), description: String(inspected.raw.description || '').slice(0, 300),
        textSummary: String(inspected.raw.text || '').slice(0, 400), httpStatus: inspected.httpStatus, checkedAt: inspected.checkedAt,
      } : null,
    },
  }, extra && extra.extra ? extra.extra : {})

  if (!p.nameTexts.length) { reasons.push('没有主体信息'); return result('none', '') }
  if (p.exclude.length) {
    const ex = p.exclude.find((e) => hitsIn(allText, e))
    if (ex) { matched.push(ex); reasons.push('命中排除词: ' + ex); return result('conflict', 'excluded', { nameMatched: ex }) }
  }

  const taxonomy = TAXONOMY.test(allText)
  const otherEntity = OTHER_ENTITY.test(allText)
  const nameTitle = findHit(searchTitle, p.nameTexts)
  const nameBody = findHit(searchBody, p.nameTexts)
  const workTitle = findHit(searchTitle, p.workTerms)
  const workBody = findHit(searchBody, p.workTerms)
  const nameVerifiedTitle = inspected ? findHit(inspectedTitle, p.nameTexts) : null
  const nameVerifiedBody = inspected ? findHit(inspectedBody, p.nameTexts) : null
  const workVerifiedTitle = inspected ? findHit(inspectedTitle, p.workTerms) : null
  const workVerifiedBody = inspected ? findHit(inspectedBody, p.workTerms) : null
  const nameAny = nameTitle || nameBody
  const urlTag = (t.urlTags || []).find((tag) => !isGenericTerm(tag) && !p.nameTexts.some((n) => hitsIn(tag, n))) || null
  const workAny = workTitle || workBody || workVerifiedTitle || workVerifiedBody || urlTag
  const latinOnly = !!(nameAny && p.latin.includes(nameAny))
  const detail = (nameMatched, nameField, workMatched, workField, extra) => Object.assign({ nameMatched, nameField, workMatched, workField, latinOnly }, extra || {})

  if (taxonomy && latinOnly) { matched.push(nameAny); reasons.push('拉丁转写命中,但页面出现分类学语境(疑似同名物种)'); return result('conflict', 'latin', { nameMatched: nameAny, nameField: nameTitle ? 'title' : 'body' }) }
  if (otherEntity && nameAny) { matched.push(nameAny); reasons.push('页面指向 cosplay/costume 等其他实体'); return result('conflict', 'other-entity', { nameMatched: nameAny }) }

  if (inspected) {
    if (nameVerifiedTitle || nameVerifiedBody) {
      const nm = nameVerifiedTitle || nameVerifiedBody
      const nf = nameVerifiedTitle ? 'inspected-title' : 'inspected-body'
      const wm = workVerifiedTitle || workVerifiedBody || workTitle || workBody
      const wf = workVerifiedTitle ? 'inspected-title' : (workVerifiedBody ? 'inspected-body' : (workTitle ? 'search-title' : 'search-url'))
      if (latinOnly && !wm) { matched.push(nm); reasons.push('已检查页面只有拉丁转写,缺少作品/领域佐证'); return result('weak', 'latin', { nameMatched: nm, nameField: nf, verified: true, contradiction: 'latin-no-work' }) }
      pick(nm, '网页检查' + (nf === 'inspected-title' ? '标题' : '正文') + '命中主体')
      if (wm) { matched.push(wm); reasons.push('网页检查' + (wf.indexOf('inspected') === 0 ? '页面' : '搜索侧') + '确认作品/领域: ' + wm) }
      return result('strong', latinOnly ? 'latin' : 'subject', detail(nm, nf, wm, wf, { verified: true }))
    }
    if (nameTitle || nameBody) {
      matched.push(nameTitle || nameBody)
      reasons.push('搜索侧命中主体,但已检查页面未确认(摘要与页面正文不一致)')
      return result('weak', latinOnly ? 'latin' : 'subject', detail(nameTitle || nameBody, nameTitle ? 'search-title' : 'search-url', workAny, 'search', { contradiction: 'inspected-mismatch' }))
    }
    if (workAny) {
      matched.push(workAny); reasons.push('已检查页面只确认作品/领域,未确认具体主体')
      return result('weak', 'work', detail(null, null, workAny, workVerifiedTitle ? 'inspected-title' : 'inspected-body', { verified: true, contradiction: 'work-only' }))
    }
    reasons.push('已检查页面与搜索摘要均缺少主体证据'); return result('none', '', { contradiction: 'no-evidence' })
  }

  if (nameTitle && (workAny || !latinOnly)) {
    pick(nameTitle, latinOnly ? '搜索标题命中拉丁名,并有作品/领域证据' : '搜索标题命中主体名称')
    if (workTitle) { matched.push(workTitle); reasons.push('标题确认作品/领域: ' + workTitle) }
    else if (workBody) { matched.push(workBody); reasons.push('URL/摘要确认作品/领域: ' + workBody) }
    else if (urlTag) { matched.push(urlTag); reasons.push('站点标签页确认主题分类: ' + urlTag) }
    return result('strong', latinOnly ? 'latin' : 'subject', detail(nameTitle, 'search-title', workTitle || workBody || urlTag, workTitle ? 'search-title' : (workBody ? 'search-url' : 'url-tag')))
  }
  if (nameTitle) {
    matched.push(nameTitle); reasons.push('仅拉丁转写命中标题,缺少作品/领域佐证')
    return result('weak', 'latin', detail(nameTitle, 'search-title', null, null, { contradiction: 'latin-no-work' }))
  }
  if (nameBody && workTitle) {
    pick(nameBody, 'URL/摘要命中主体,标题确认作品/领域'); matched.push(workTitle); reasons.push('标题确认作品/领域: ' + workTitle)
    return result('strong', latinOnly ? 'latin' : 'subject', detail(nameBody, 'search-url', workTitle, 'search-title'))
  }
  if (nameBody || workBody) {
    matched.push(nameBody || workBody)
    reasons.push(nameBody ? '只在搜索摘要/URL 出现主体名称' : '只出现作品/领域词,未确认主体')
    return result('weak', nameBody ? (latinOnly ? 'latin' : 'subject') : 'work', detail(nameBody, nameBody ? 'search-url' : null, workBody, workBody ? 'search-url' : null, { contradiction: nameBody ? 'snippet-only' : 'work-only' }))
  }
  reasons.push('缺少主体证据')
  return result('none', '')
}

export function galleryHint(url) {
  return /(gallery|galleries|photos?|artwork|portfolio|album|collection|pixiv|danbooru|wallpaper)/i.test(String(url || ''))
}
