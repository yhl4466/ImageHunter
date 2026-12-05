import crypto from 'node:crypto'
import { assessEntityEvidence } from '../discovery/entity-evidence.mjs'

/**
 * 文本型候选网页二次排序(3.2.1)
 *
 * 边界:AI 只能"降级/保持",不能把弱证据候选升级为 accept,也不能复活 reject。
 * 主体证据统一由 discovery/entity-evidence.mjs 判定;AI 返回的 matchedSubject 不作为证据。
 */

const ALLOWED = new Set(['accept', 'pending', 'reject'])

function extractJson(text) {
  const s = String(text || '')
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try { return JSON.parse(s.slice(start, end + 1)) } catch { return null }
}

/** 结构校验:URL 必须在候选集合内、decision 白名单、relevance 归一 */
export function validateRerankPayload(payload, candidates) {
  const byUrl = new Map(candidates.map((c) => [c.url, c]))
  const items = []
  const list = payload && Array.isArray(payload.results) ? payload.results : []
  for (const raw of list.slice(0, 30)) {
    const url = String(raw && raw.url || '')
    if (!byUrl.has(url)) continue
    const decision = ALLOWED.has(raw.decision) ? raw.decision : 'pending'
    const relevance = Math.max(0, Math.min(1, Number(raw.relevance) || 0))
    items.push({
      url,
      decision,
      relevance,
      matched: Array.isArray(raw.matched) ? raw.matched.slice(0, 8).map(String) : [],
      missing: Array.isArray(raw.missing) ? raw.missing.slice(0, 8).map(String) : [],
      excluded: Array.isArray(raw.excluded) ? raw.excluded.slice(0, 8).map(String) : [],
      reason: String(raw.reason || '').slice(0, 300),
    })
  }
  return items
}

/**
 * 状态转换(确定性规则优先):
 *  - reject 永不恢复
 *  - pending 只能保持 pending 或被 AI 降为 reject,不能升 accept
 *  - accept 可被 AI 降级为 pending/reject,但 AI 的 accept 不能改变规则判定
 *  - 本地排除词/同名实体冲突始终一票否决
 */
export function applyRerank(discovery, items, intent) {
  if (!items || !items.length) return discovery
  const byUrl = new Map(items.map((i) => [i.url, i]))
  for (const c of discovery.candidates || []) {
    const r = byUrl.get(c.url)
    const ruleStatus = c.ruleStatus || c.status
    c.ruleStatus = ruleStatus
    const ev = assessEntityEvidence(c, intent || {})
    if (ev.strength === 'conflict') {
      c.status = 'reject'
      c.reasons = (c.reasons || []).concat(['本地复核: ' + ev.reasons.join('; ')])
      continue
    }
    if (!r) continue
    c.ai = { decision: r.decision, relevance: r.relevance, reason: r.reason }
    if (ruleStatus === 'reject') c.status = 'reject'
    else if (ruleStatus === 'pending') {
      c.status = r.decision === 'reject' ? 'reject' : 'pending'
      if (r.decision === 'accept') c.reasons = (c.reasons || []).concat(['AI 建议接受,但证据不足,保持待验证'])
    } else {
      c.status = r.decision === 'reject' ? 'reject' : (r.decision === 'pending' ? 'pending' : 'accept')
      if (r.decision === 'accept') c.reasons = (c.reasons || []).concat(['AI 复核通过'])
    }
    if (r.decision !== 'accept') c.reasons = (c.reasons || []).concat(['AI: ' + (r.reason || r.decision)])
  }
  const accepted = (discovery.candidates || []).filter((c) => c.status === 'accept')
  const pending = (discovery.candidates || []).filter((c) => c.status === 'pending')
  const rejected = (discovery.candidates || []).filter((c) => c.status === 'reject')
  const maxSeeds = Math.max(1, (discovery.seeds || []).length || 8)
  const seeds = []
  for (const c of accepted) {
    if (seeds.length >= maxSeeds) break
    seeds.push({
      url: c.url, domain: c.domain, score: c.relevance, status: 'accept',
      provenance: { query: c.query, engine: c.engine, rank: c.rank, title: c.title, snippet: c.snippet, relevance: c.relevance, reasons: c.reasons, sources: c.evidence },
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
 * opts: {providers, intent, conditions, candidates, limit}
 * 返回 {applied, provider, items, error, fromCache}
 */
export async function rerankCandidates(opts) {
  const o = opts || {}
  const providers = o.providers
  if (!providers || !providers.status().configured) return { applied: false, error: 'AI_UNAVAILABLE' }
  const intent = o.intent || {}
  const conditions = o.conditions || {}
  const candidates = (o.candidates || [])
    .filter((c) => c.status === 'accept' || c.status === 'pending')
    .slice(0, Math.min(20, o.limit || 12))
  if (!candidates.length) return { applied: false, error: 'NO_CANDIDATES' }

  const promptKey = JSON.stringify({ subject: intent.subject, keywords: intent.keywords, exclude: intent.exclude, sizes: [intent.minWidth, intent.minHeight], formats: intent.formats })
  const cacheKey = crypto.createHash('sha256').update('rerank|' + providers.status().defaultProvider.id + '|' + promptKey + '|' + candidates.map((c) => c.url).join('|')).digest('hex')

  const system = [
    '你是图片搜索候选网页审核器。只输出 JSON。',
    '你只能帮助降级或确认证据,不能把证据不足的页面判为接受。',
    '输出:{"results":[{"url":"...","decision":"accept|pending|reject","relevance":0~1,"matched":[],"missing":[],"excluded":[],"reason":"依据"}]}',
    '规则:标题/摘要/URL 没有用户主体原文或已确认别名时,不能 accept;命中排除条件必须 reject;',
    '同名物种、cosplay、其他作品人物等冲突必须 reject;证据不足写 pending。',
    'relevance 是文本匹配程度,不是图片内容识别概率。',
  ].join('\n')

  const user = JSON.stringify({
    demand: conditions.original || '',
    effectiveConditions: {
      subject: intent.subject, aliases: intent.subjectTerms, keywords: intent.keywords, styles: intent.styles,
      exclude: intent.exclude, minWidth: intent.minWidth, minHeight: intent.minHeight, formats: intent.formats,
    },
    candidates: candidates.map((c) => ({
      url: c.url, title: c.title, snippet: c.snippet, tags: c.tags || [], query: c.query, engine: c.engine, rank: c.rank,
      inspected: c.inspected ? { title: c.inspected.title, description: c.inspected.description, textSummary: String(c.inspected.text || '').slice(0, 300), images: c.inspected.images } : null,
    })),
  })

  const r = await providers.chat({
    purpose: 'rerank', json: true, maxTokens: 1200, temperature: 0, cacheKey,
    taskId: o.taskId || null, runId: o.runId || null, stage: o.stage || 'rerank',
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  })
  if (!r.ok) return { applied: false, error: r.error || 'AI_FAILED' }
  const payload = extractJson(r.text)
  if (!payload) return { applied: false, error: 'AI_INVALID_JSON' }
  const items = validateRerankPayload(payload, candidates)
  if (!items.length) return { applied: false, error: 'AI_EMPTY_RESULT' }
  return { applied: true, provider: r.provider, items, fromCache: !!r.fromCache, usage: r.usage }
}
