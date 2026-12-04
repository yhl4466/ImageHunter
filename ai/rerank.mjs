import crypto from 'node:crypto'
import { AIProviderManager } from './providers.mjs'

/**
 * 文本型候选网页二次排序(3.2)
 *
 * 只发文本(需求、条件、标题、摘要、URL),不发图片;
 * 模型输出必须经过结构校验和"证据冲突"检查:
 *  - 判定 accept 但标题/摘要/URL 里没有主体证据 → 降级为 pending
 *  - 判定 accept 但命中排除条件 → 降级 reject
 *  - 模型不可用/输出非法 → 保留规则判定,不阻塞任务
 */

const ALLOWED = new Set(['accept', 'pending', 'reject'])

function subjectEvidence(cand, intent) {
  const terms = (intent.subjectTerms && intent.subjectTerms.length ? intent.subjectTerms : [intent.subject])
    .map((t) => String(t || '').toLowerCase()).filter(Boolean)
  const hay = [cand.title, cand.snippet, cand.url].join(' ').toLowerCase()
  return { hit: terms.some((t) => hay.includes(t)), terms }
}

function extractJson(text) {
  const s = String(text || '')
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try { return JSON.parse(s.slice(start, end + 1)) } catch { return null }
}

export function validateRerankPayload(payload, candidates, intent) {
  const byUrl = new Map(candidates.map((c) => [c.url, c]))
  const items = []
  const list = payload && Array.isArray(payload.results) ? payload.results : []
  for (const raw of list.slice(0, 30)) {
    const url = String(raw && raw.url || '')
    if (!byUrl.has(url)) continue
    const decision = ALLOWED.has(raw.decision) ? raw.decision : 'pending'
    const relevance = Math.max(0, Math.min(1, Number(raw.relevance) || 0))
    const item = {
      url,
      decision,
      relevance,
      matchedSubject: !!raw.matchedSubject,
      matched: Array.isArray(raw.matched) ? raw.matched.slice(0, 8).map(String) : [],
      missing: Array.isArray(raw.missing) ? raw.missing.slice(0, 8).map(String) : [],
      excluded: Array.isArray(raw.excluded) ? raw.excluded.slice(0, 8).map(String) : [],
      reason: String(raw.reason || '').slice(0, 300),
      evidence: subjectEvidence(byUrl.get(url), intent),
    }
    // 冲突检查:接受必须要有主体证据
    if (item.decision === 'accept' && !item.evidence.hit) {
      item.decision = 'pending'
      item.reason = (item.reason ? item.reason + ' / ' : '') + '模型判定接受但页面缺少主体证据,降级为待验证'
    }
    if (item.excluded.length && item.decision === 'accept') {
      item.decision = 'reject'
      item.reason = (item.reason ? item.reason + ' / ' : '') + '命中排除条件,降级为拒绝'
    }
    items.push(item)
  }
  return items
}

export function applyRerank(discovery, items) {
  if (!items || !items.length) return discovery
  const byUrl = new Map(items.map((i) => [i.url, i]))
  for (const c of discovery.candidates || []) {
    const r = byUrl.get(c.url)
    if (!r) continue
    c.ai = { decision: r.decision, relevance: r.relevance, reason: r.reason, matched: r.matched }
    if (r.decision === 'reject') c.status = 'reject'
    else if (r.decision === 'pending') c.status = 'pending'
    else c.status = 'accept'
    c.relevance = Math.max(Number(c.relevance) || 0, r.relevance)
    c.reasons = (c.reasons || []).concat(['AI: ' + (r.reason || r.decision)])
  }
  const accepted = discovery.candidates.filter((c) => c.status === 'accept')
  const pending = discovery.candidates.filter((c) => c.status === 'pending')
  const rejected = discovery.candidates.filter((c) => c.status === 'reject')
  const maxSeeds = (discovery.seeds || []).length || 8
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
  discovery.seeds = seeds
  discovery.pending = pending.slice(0, 20)
  discovery.rejected = rejected.slice(0, 40)
  discovery.accepted = accepted
  discovery.reranked = true
  return discovery
}

/**
 * opts: {providers, limit, hint}
 * 返回 {applied, provider, items, error, fromCache}
 */
export async function rerankCandidates(opts) {
  const o = opts || {}
  const providers = o.providers
  if (!providers || !providers.status().configured) return { applied: false, error: 'AI_UNAVAILABLE' }
  const intent = o.intent || {}
  const conditions = o.conditions || {}
  const candidates = (o.candidates || []).filter((c) => c.status !== 'reject').slice(0, Math.min(20, o.limit || 12))
  if (!candidates.length) return { applied: false, error: 'NO_CANDIDATES' }

  const promptKey = JSON.stringify({ subject: intent.subject, keywords: intent.keywords, exclude: intent.exclude, sizes: [intent.minWidth, intent.minHeight], formats: intent.formats })
  const cacheKey = crypto.createHash('sha256').update('rerank|' + providers.status().defaultProvider.id + '|' + promptKey + '|' + candidates.map((c) => c.url).join('|')).digest('hex')

  const system = [
    '你是图片搜索候选网页审核器。只输出 JSON,不要解释。',
    '输入会给用户需求、生效条件、候选网页(标题/摘要/URL)。',
    '对每个候选判断它是否可能包含用户要的图片主体与限定条件。',
    '输出格式:{"results":[{"url":"...","decision":"accept|pending|reject","relevance":0~1,',
    '"matchedSubject":true|false,"matched":["命中的条件"],"missing":["未满足的必要条件"],',
    '"excluded":["命中的排除条件"],"reason":"一句话依据"}]}',
    '规则:1) 标题/摘要/URL 没有任何主体证据时不能给 accept,最多 pending;2) 命中排除条件必须 reject;',
    '3) 不要因为网站知名就接受;4) 证据不足写 pending 并说明原因;5) relevance 是文本匹配程度,不是图片内容识别概率。',
  ].join('\n')

  const user = JSON.stringify({
    demand: conditions.original || '',
    effectiveConditions: {
      subject: intent.subject, keywords: intent.keywords, styles: intent.styles,
      exclude: intent.exclude, minWidth: intent.minWidth, minHeight: intent.minHeight, formats: intent.formats,
    },
    candidates: candidates.map((c) => ({ url: c.url, title: c.title, snippet: c.snippet, query: c.query, engine: c.engine, rank: c.rank })),
  })

  const r = await providers.chat({
    purpose: 'rerank', json: true, maxTokens: 1200, temperature: 0, cacheKey,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  })
  if (!r.ok) return { applied: false, error: r.error || 'AI_FAILED' }
  const payload = extractJson(r.text)
  if (!payload) return { applied: false, error: 'AI_INVALID_JSON' }
  const items = validateRerankPayload(payload, candidates, intent)
  if (!items.length) return { applied: false, error: 'AI_EMPTY_RESULT' }
  return { applied: true, provider: r.provider, items, fromCache: !!r.fromCache, usage: r.usage }
}
