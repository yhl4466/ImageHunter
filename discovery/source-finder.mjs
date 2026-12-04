import { searchOne, ENGINES } from '../engines.mjs'
import { normalizeUrl, hostOf, isImageUrl } from '../core/url-utils.mjs'

/**
 * 来源发现:用现有多源图片搜索引擎找"可能包含目标图片的网页"。
 * 关键点:
 *  - 搜索引擎给的 url 往往是缩略图,真正要抓的是它的来源页(page 字段)
 *  - 按域名聚合、打分、去重,输出可直接喂给爬虫的种子 URL
 *  - searchFn 可注入,便于离线测试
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
 * 发现候选来源。
 * opts: { engines, perQuery, maxQueries, maxSeeds, maxDomains, ctx, searchFn, allowDomain }
 */
export async function findSources(intent, queries, opts) {
  const o = opts || {}
  const searchFn = o.searchFn || searchOne
  const engines = (o.engines && o.engines.length ? o.engines : ['bing', 'wikimedia', 'openverse'])
    .filter((id) => ENGINES[id])
  const perQuery = Math.min(30, o.perQuery || 10)
  const maxQueries = Math.min(6, o.maxQueries || queries.length || 3)
  const maxSeeds = Math.min(20, o.maxSeeds || 8)
  const maxDomains = Math.min(30, o.maxDomains || 12)
  const ctx = o.ctx || {}
  const allowDomain = o.allowDomain || (() => true)

  const jobs = []
  for (const q of queries.slice(0, maxQueries)) {
    for (const id of engines) jobs.push({ q: q.q || q, engine: id })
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
        for (const it of part.items || []) results.push(Object.assign({ engine: job.engine, query: job.q }, it))
      } catch (err) {
        errors.push({ engine: job.engine, query: job.q, error: String(err.message || err) })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, worker))

  const byDomain = new Map()
  for (const it of results) {
    const page = normalizeUrl(it.page || '')
    const imageUrl = normalizeUrl(it.url || '')
    const pageHost = page ? hostOf(page) : ''
    const imgHost = imageUrl ? hostOf(imageUrl) : ''
    const domain = pageHost || imgHost
    if (!domain) continue
    if (!allowDomain(domain)) continue
    let entry = byDomain.get(domain)
    if (!entry) {
      entry = { domain, hits: 0, pages: new Map(), imageHost: imgHost, engines: new Set(), titles: [] }
      byDomain.set(domain, entry)
    }
    entry.hits += 1
    entry.engines.add(it.engine)
    if (page) {
      const prev = entry.pages.get(page) || 0
      entry.pages.set(page, prev + 1)
    }
    if (it.title && entry.titles.length < 3) entry.titles.push(String(it.title).slice(0, 80))
  }

  const sources = []
  for (const entry of byDomain.values()) {
    const { score, known, low } = scoreDomain(entry.domain, entry.hits)
    const pages = [...entry.pages.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0])
    // 页面看起来像图库/详情页的优先
    pages.sort((a, b) => (GALLERY_HINT.test(b) ? 1 : 0) - (GALLERY_HINT.test(a) ? 1 : 0))
    sources.push({
      domain: entry.domain,
      score,
      known,
      lowValue: low,
      hits: entry.hits,
      engines: [...entry.engines],
      seeds: pages.slice(0, 2),
      titles: entry.titles,
      reason: { hits: entry.hits, known, lowValue: low, engines: [...entry.engines] },
    })
  }
  sources.sort((a, b) => b.score - a.score)

  const picked = sources.filter((s) => !s.lowValue).slice(0, maxDomains)
  const seeds = []
  const seen = new Set()
  for (const s of picked) {
    for (const p of s.seeds) {
      if (seeds.length >= maxSeeds) break
      if (seen.has(p)) continue
      seen.add(p)
      seeds.push({ url: p, domain: s.domain, score: s.score })
    }
    if (!s.seeds.length) {
      const root = 'https://' + s.domain + '/'
      if (!seen.has(root) && seeds.length < maxSeeds) { seen.add(root); seeds.push({ url: root, domain: s.domain, score: s.score }) }
    }
  }

  return {
    queries: queries.map((q) => (typeof q === 'string' ? q : q.q)),
    engines,
    results: results.length,
    sources: picked,
    allSources: sources,
    seeds,
    errors,
  }
}
