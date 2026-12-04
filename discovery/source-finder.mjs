import { searchOne, ENGINES } from '../engines.mjs'
import { normalizeUrl, hostOf } from '../core/url-utils.mjs'

/**
 * 来源发现 + 准入审查(3.2)
 * 搜索结果只是候选:先按"页面证据"(标题/摘要/URL 是否命中主体)判定
 * accept / pending / reject,只有 accept 才能成为种子 URL。
 * 访问状态(429/403/robots)由爬虫阶段记录,不在这里冒充"内容不相关"。
 */

const KNOWN_GOOD = [
  /wikimedia\.org/, /unsplash\.com/, /pexels\.com/, /pixabay\.com/, /flickr\.com/,
  /artstation\.com/, /deviantart\.com/, /pixiv\.net/, /500px\.com/, /nasa\.gov/,
  /loc\.gov/, /metmuseum\.org/, /artic\.edu/, /clevelandart\.org/, /behance\.net/,
  /dribbble\.com/, /wallhaven\.cc/, /alphacoders\.com/, /zerochan\.net/, /anime-pictures\.net/,
]
const LOW_VALUE = [
  /pinterest\./, /facebook\./, /instagram\./, /twitter\.com/, /x\.com/, /tiktok\./,
  /youtube\./, /quora\./, /linkedin\./, /amazon\./, /alibaba\./, /taobao\./,
]
const GALLERY_HINT = /(gallery|galleries|photo|photos|illustration|portfolio|album|collection|category|artwork|works|pixiv|danbooru|wallpaper)/i

export function scoreDomain(domain, hits) {
  let score = Math.min(5, hits)
  let known = false
  let low = false
  for (const re of KNOWN_GOOD) if (re.test(domain)) { known = true; score += 4 }
  for (const re of LOW_VALUE) if (re.test(domain)) { low = true; score -= 6 }
  return { score, known, low }
}

/**
 * 网页准入判断:只用搜索结果自带的文本证据,不看域名光环。
 * 返回 {status, relevance, reasons}
 */
export function reviewCandidate(cand, intent) {
  const subjectTerms = (intent.subjectTerms && intent.subjectTerms.length ? intent.subjectTerms : [intent.subject])
    .map((t) => String(t || '').toLowerCase()).filter(Boolean)
  const styleTerms = (intent.styles || []).map((t) => String(t).toLowerCase())
  const excludeTerms = (intent.excludeTerms && intent.excludeTerms.length ? intent.excludeTerms : intent.exclude || []).map((t) => String(t).toLowerCase())
  const title = String(cand.title || '').toLowerCase()
  const snippet = String(cand.snippet || '').toLowerCase()
  const url = String(cand.url || '').toLowerCase()
  const text = title + ' ' + snippet + ' ' + url

  const reasons = []
  if (excludeTerms.some((t) => t && text.includes(t))) {
    return { status: 'reject', relevance: 0, reasons: ['命中排除词'] }
  }

  // 主体分"原文写法"和"拉丁同义词":中文主体 + 仅拉丁同义词命中时不算强证据
  const subjectRaw = String(intent.subject || '').toLowerCase()
  const hasCJKSubject = /[\u4e00-\u9fff]/.test(subjectRaw)
  const primaryTerms = hasCJKSubject && subjectRaw ? [subjectRaw] : subjectTerms
  const primaryHit = primaryTerms.some((t) => t && text.includes(t))
  const latinHit = subjectTerms.some((t) => t && !/[\u4e00-\u9fff]/.test(t) && text.includes(t))

  // 同名物种/学名:如 "Glaucocharis elaina (moth)"
  const taxonomy = /\(moth\)|\(species\)|\bspecies\b|\bgenus\b|学名|物种|拉丁名/i.test(title + ' ' + snippet)
  if (!primaryHit && latinHit && taxonomy) {
    return { status: 'reject', relevance: 0.1, reasons: ['疑似同名物种/非目标实体'] }
  }

  const styleHit = styleTerms.some((t) => text.includes(t))
  let relevance = 0
  if (primaryHit && title.includes(primaryTerms.find((t) => title.includes(t)))) relevance += 0.6
  else if (primaryHit) relevance += 0.4
  else if (latinHit) relevance += 0.25
  if (styleHit) relevance += 0.15
  if (GALLERY_HINT.test(url)) relevance += 0.05
  relevance = +Math.min(1, relevance).toFixed(2)

  if (primaryHit) reasons.push(title.includes(primaryTerms[0]) ? '标题命中主体' : '摘要/URL 命中主体')
  else if (latinHit) reasons.push('仅命中拉丁同义词')
  if (styleHit) reasons.push('命中风格词')

  if (primaryHit && relevance >= 0.4) return { status: 'accept', relevance, reasons }
  if (primaryHit) return { status: 'pending', relevance, reasons }
  if (latinHit) {
    // 仅拉丁同义词命中:若同时有风格/图库线索,可接受;否则待验证
    if (styleHit || GALLERY_HINT.test(url)) {
      return { status: 'accept', relevance: Math.min(0.5, relevance), reasons: reasons.concat(['拉丁同义词 + 风格/图库线索']) }
    }
    return { status: 'pending', relevance: Math.min(relevance, 0.35), reasons: reasons.concat(['仅拉丁同义词,需人工/AI 复核']) }
  }
  return { status: 'reject', relevance, reasons: reasons.concat(['缺少主体证据']) }
}

/**
 * opts: { engines, perQuery, maxQueries, maxSeeds, maxPending, ctx, searchFn }
 */
export async function findSources(intent, queries, opts) {
  const o = opts || {}
  const searchFn = o.searchFn || searchOne
  const engines = (o.engines && o.engines.length ? o.engines : ['bing', 'wikimedia', 'openverse']).filter((id) => ENGINES[id])
  const perQuery = Math.min(30, o.perQuery || 10)
  const maxQueries = Math.min(6, o.maxQueries || queries.length || 3)
  const maxSeeds = Math.min(20, o.maxSeeds || 8)
  const maxPending = Math.min(20, o.maxPending || 5)
  const ctx = o.ctx || {}

  const jobs = []
  for (const q of queries.slice(0, maxQueries)) {
    for (const id of engines) jobs.push({ q: q.q || q, engine: id, meta: q })
  }
  const results = []
  const errors = []
  let cursor = 0
  const worker = async () => {
    while (true) {
      const i = cursor++
      if (i >= jobs.length) return
      const job = jobs[i]
      try {
        const part = await searchFn(job.engine, job.q, perQuery, ctx)
        if (!part || !part.ok) { errors.push({ engine: job.engine, query: job.q, error: (part && part.error) || 'unknown' }); continue }
        ;(part.items || []).forEach((it, idx) => results.push(Object.assign({ engine: job.engine, query: job.q, queryKind: job.meta && job.meta.kind, rank: idx + 1 }, it)))
      } catch (err) {
        errors.push({ engine: job.engine, query: job.q, error: String(err.message || err) })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, worker))

  // 页面级去重,保留首次出现的搜索证据与最好的标题/摘要
  const candidates = new Map()
  for (const it of results) {
    const page = normalizeUrl(it.page || '')
    if (!page) continue
    const domain = hostOf(page)
    if (!domain) continue
    let c = candidates.get(page)
    if (!c) {
      c = { url: page, domain, title: '', snippet: '', query: it.query, engine: it.engine, rank: it.rank, hits: 0 }
      candidates.set(page, c)
    }
    c.hits += 1
    if (!c.title && it.title) c.title = String(it.title).slice(0, 200)
    if (!c.snippet && (it.desc || it.snippet || it.context)) c.snippet = String(it.desc || it.snippet || it.context).slice(0, 300)
  }

  const reviewed = []
  for (const c of candidates.values()) {
    const r = reviewCandidate(c, intent || {})
    reviewed.push(Object.assign({}, c, { status: r.status, relevance: r.relevance, reasons: r.reasons }))
  }
  reviewed.sort((a, b) => (b.relevance - a.relevance) || (b.hits - a.hits))

  const accepted = reviewed.filter((c) => c.status === 'accept')
  const pending = reviewed.filter((c) => c.status === 'pending')
  const rejected = reviewed.filter((c) => c.status === 'reject')

  const seeds = []
  const seen = new Set()
  for (const c of accepted) {
    if (seeds.length >= maxSeeds) break
    if (seen.has(c.url)) continue
    seen.add(c.url)
    seeds.push({
      url: c.url, domain: c.domain, score: c.relevance, status: 'accept',
      provenance: { query: c.query, engine: c.engine, rank: c.rank, title: c.title, snippet: c.snippet, relevance: c.relevance, reasons: c.reasons },
    })
  }

  return {
    queries: queries.map((q) => (typeof q === 'string' ? q : q.q)),
    queryDetails: queries,
    engines,
    results: results.length,
    candidates: reviewed,
    seeds,
    pending: pending.slice(0, maxPending),
    rejected: rejected.slice(0, 40),
    accepted,
    errors,
  }
}
