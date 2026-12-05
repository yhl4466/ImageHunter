import { searchOne, ENGINES } from '../engines.mjs'
import { normalizeUrl, hostOf } from '../core/url-utils.mjs'
import { assessEntityEvidence, galleryHint } from './entity-evidence.mjs'

/**
 * 来源发现 + 准入审查(3.2.1)
 * 主体证据统一由 entity-evidence.mjs 判定:
 *  - strong(主体原文/确认别名)→ accept
 *  - weak(仅拉丁转写)→ pending,无论 URL 是否像图库
 *  - none → reject;conflict(同名物种/其他实体/排除词)→ reject
 * 图库路径只做同分时的轻微排序,不参与准入。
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

export function scoreDomain(domain, hits) {
  let score = Math.min(5, hits)
  let known = false
  let low = false
  for (const re of KNOWN_GOOD) if (re.test(domain)) { known = true; score += 4 }
  for (const re of LOW_VALUE) if (re.test(domain)) { low = true; score -= 6 }
  return { score, known, low }
}

/** 页面级准入:只看主体证据,不看域名光环/图库路径 */
export function reviewCandidate(cand, intent) {
  const ev = assessEntityEvidence(cand, intent)
  if (ev.strength === 'conflict') {
    return { status: 'reject', relevance: 0.05, evidence: ev, reasons: ev.reasons }
  }
  if (ev.strength === 'strong') {
    const relevance = +(0.62 + (galleryHint(cand.url) ? 0.02 : 0)).toFixed(2)
    return { status: 'accept', relevance: Math.min(0.85, relevance), evidence: ev, reasons: ev.reasons }
  }
  if (ev.strength === 'weak') {
    return { status: 'pending', relevance: 0.3, evidence: ev, reasons: ev.reasons }
  }
  return { status: 'reject', relevance: 0, evidence: ev, reasons: ev.reasons }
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

  // 页面去重:保留所有来源证据(engine/query/rank/title),合并图片直链与描述/标签
  const candidates = new Map()
  for (const it of results) {
    const page = normalizeUrl(it.page || '')
    if (!page) continue
    let c = candidates.get(page)
    if (!c) {
      c = {
        url: page, domain: hostOf(page), title: '', snippet: '', tags: [],
        imageUrl: '', hits: 0, evidence: [], query: it.query, engine: it.engine, rank: it.rank,
      }
      candidates.set(page, c)
    }
    c.hits += 1
    const source = { engine: it.engine, query: it.query, rank: it.rank, title: it.title || '' }
    if (!c.evidence.some((e) => e.engine === source.engine && e.query === source.query && e.rank === source.rank)) c.evidence.push(source)
    if (!c.title && it.title) c.title = String(it.title).slice(0, 200)
    const snip = it.desc || it.snippet || it.context || it.description
    if (!c.snippet && snip) c.snippet = String(snip).slice(0, 300)
    if (!c.imageUrl && it.url) c.imageUrl = String(it.url).slice(0, 500)
    for (const tag of (Array.isArray(it.tags) ? it.tags : [])) {
      const t = String(tag).slice(0, 40)
      if (t && !c.tags.includes(t)) c.tags.push(t)
    }
  }

  const reviewed = []
  for (const c of candidates.values()) {
    const r = reviewCandidate(c, intent || {})
    reviewed.push(Object.assign({}, c, { status: r.status, relevance: r.relevance, reasons: r.reasons, entity: r.evidence }))
  }
  reviewed.sort((a, b) => (b.relevance - a.relevance) || (b.hits - a.hits))

  const accepted = reviewed.filter((c) => c.status === 'accept')
  const pending = reviewed.filter((c) => c.status === 'pending')
  const rejected = reviewed.filter((c) => c.status === 'reject')

  const seeds = []
  for (const c of accepted) {
    if (seeds.length >= maxSeeds) break
    seeds.push({
      url: c.url, domain: c.domain, score: c.relevance, status: 'accept',
      provenance: {
        query: c.query, engine: c.engine, rank: c.rank, title: c.title, snippet: c.snippet,
        relevance: c.relevance, reasons: c.reasons, evidenceStrength: c.entity && c.entity.strength,
        sources: c.evidence,
      },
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
