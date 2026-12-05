import fs from 'node:fs'
import crypto from 'node:crypto'
import { normalizeUrl } from '../core/url-utils.mjs'
import { assessEntityEvidence } from '../discovery/entity-evidence.mjs'

const SYSTEM_PROMPT = fs.readFileSync(new URL('./prompts/search-agent.system.md', import.meta.url), 'utf8')

export const AGENT_DEFAULTS = {
  maxRounds: 4, maxSearches: 16, maxInspects: 6, maxQueriesPerRound: 6,
  perSearch: 10, tokenBudget: 60000, timeoutMs: 150000, allowInspect: true,
}

function nowIso() { return new Date().toISOString() }

export function parseAction(text) {
  const s = String(text || '').trim().replace(/^\x60{3}(?:json)?/i, '').replace(/\x60{3}$/, '').trim()
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let obj
  try { obj = JSON.parse(s.slice(start, end + 1)) } catch { return null }
  if (!obj || typeof obj !== 'object') return null
  const action = String(obj.action || '').toLowerCase()
  if (action !== 'search' && action !== 'inspect' && action !== 'finish') return null
  return Object.assign({}, obj, { action })
}

function hostOf(u) { try { return new URL(u).hostname } catch { return '' } }

/**
 * AI 搜索代理执行器。
 * tools: { engines:{web:[],image:[]}, search(mode,engine,query,limit), inspect(url) }
 */
export async function runSearchAgent(opts) {
  const o = opts || {}
  const providers = o.providers
  const tools = o.tools || {}
  const budgets = Object.assign({}, AGENT_DEFAULTS, o.budgets || {})
  const prompt = String(o.prompt || '')
  const conditions = o.conditions || {}
  const intent = o.intent || {}
  const events = o.events || null
  const trace = o.trace || null
  const taskId = o.taskId || null
  const start = Date.now()

  const runId = trace ? trace.runId : ('run_' + crypto.randomUUID().slice(0, 12))
  const candidates = new Map()
  const order = []
  const queries = []
  const usage = { promptTokens: 0, completionTokens: 0 }
  const stats = { rounds: 0, searches: 0, inspects: 0, skippedNoPage: 0 }
  const limitations = []
  let summary = ''
  let finished = false
  let finalPayload = null
  let error = null
  let status = 'done'

  const enginesWeb = (tools.engines && tools.engines.web) || []
  const enginesImage = (tools.engines && tools.engines.image) || []

  function emit(type, data) {
    if (events && events.publish) { try { events.publish(type, data) } catch { /* ignore */ } }
    if (trace && trace.store) { try { trace.store.step(Object.assign({ runId, taskId }, data)) } catch { /* ignore */ } }
  }

  function addCandidate(item, meta) {
    const page = normalizeUrl(meta.mode === 'web' ? (item.url || item.page) : (item.page || ''))
    if (!page) { stats.skippedNoPage += 1; return null }
    let c = candidates.get(page)
    if (!c) {
      c = {
        id: 'cand_' + String(order.length + 1).padStart(3, '0'),
        url: page, domain: hostOf(page),
        title: String(item.title || '').slice(0, 200),
        snippet: String(item.snippet || item.desc || item.description || '').slice(0, 300),
        imageUrl: String(item.url || '').slice(0, 500),
        sources: [], foundAt: nowIso(),
      }
      candidates.set(page, c)
      order.push(page)
    }
    c.sources.push({ engine: meta.engine, query: meta.query, mode: meta.mode, rank: meta.rank })
    if (!c.title && item.title) c.title = String(item.title).slice(0, 200)
    if (!c.snippet && (item.snippet || item.desc)) c.snippet = String(item.snippet || item.desc).slice(0, 300)
    return c
  }

  function byId(id) { for (const u of order) { const c = candidates.get(u); if (c.id === id) return c } return null }

  function candidatesPayload() {
    return order.map((u) => {
      const c = candidates.get(u)
      return { id: c.id, title: c.title, snippet: c.snippet, url: c.url, domain: c.domain, sources: c.sources.slice(0, 4) }
    })
  }

  async function doSearch(action) {
    const list = Array.isArray(action.searches) ? action.searches.slice(0, budgets.maxQueriesPerRound) : []
    if (!list.length) return { ok: false, error: 'searches 不能为空' }
    const results = []
    for (const s of list) {
      const mode = s.mode === 'image' ? 'image' : 'web'
      const allowed = mode === 'web' ? enginesWeb : enginesImage
      const engines = (Array.isArray(s.engines) && s.engines.length ? s.engines.filter((e) => allowed.includes(e)) : allowed.slice(0, 2))
      const query = String(s.query || '').trim().slice(0, 200)
      const entry = { query, mode, engines, reason: String(s.reason || '').slice(0, 300), results: 0, newCandidates: [], errors: [], ms: 0 }
      if (!engines.length) { entry.errors.push({ error: '没有可用的引擎' }); results.push(entry); continue }
      if (!query) { entry.errors.push({ error: 'query 为空' }); results.push(entry); continue }
      queries.push({ q: query, mode, engines, reason: entry.reason, kind: 'agent', createdAt: nowIso() })
      const started = Date.now()
      let anyOk = false
      const parts = await Promise.all(engines.map(async (engine) => {
        if (stats.searches >= budgets.maxSearches) return { engine, ok: false, error: '搜索预算已用尽' }
        stats.searches += 1
        try { return Object.assign({ engine }, await tools.search(mode, engine, query, budgets.perSearch)) }
        catch (err) { return { engine, ok: false, error: String(err.message || err) } }
      }))
      for (const p of parts) {
        if (!p || !p.ok) { entry.errors.push({ engine: p && p.engine, error: p && p.error }); continue }
        anyOk = true
        for (const it of (p.items || [])) {
          entry.results += 1
          const c = addCandidate(it, { mode, engine: p.engine, query, rank: entry.results })
          if (c) entry.newCandidates.push(c.id)
        }
      }
      entry.ms = Date.now() - started
      entry.ok = anyOk
      results.push(entry)
      emit('ai:search', { taskId, action: 'search', query, mode, engines, results: entry.results, errors: entry.errors })
    }
    return { ok: true, searches: results, totalCandidates: candidates.size }
  }

  async function doInspect(action) {
    if (!budgets.allowInspect) return { ok: false, error: '系统配置禁止网页检查' }
    const ids = Array.isArray(action.candidateIds) ? Array.from(new Set(action.candidateIds)).slice(0, budgets.maxInspects) : []
    if (!ids.length) return { ok: false, error: 'candidateIds 不能为空' }
    const out = []
    for (const id of ids) {
      const c = byId(id)
      if (!c) { out.push({ id, ok: false, error: '候选 ID 不存在' }); continue }
      if (stats.inspects >= budgets.maxInspects) { out.push({ id, ok: false, error: '检查预算已用尽' }); continue }
      stats.inspects += 1
      try {
        const r = await tools.inspect(c.url)
        if (r && r.ok) {
          c.inspected = {
            title: String(r.title || '').slice(0, 200),
            description: String(r.description || '').slice(0, 300),
            text: String(r.text || '').slice(0, 1500),
            images: Number(r.images || 0), links: Number(r.links || 0),
          }
          out.push({ id, ok: true, title: c.inspected.title, description: c.inspected.description, text: c.inspected.text, images: c.inspected.images })
        } else out.push({ id, ok: false, error: (r && r.error) || '检查失败' })
      } catch (err) { out.push({ id, ok: false, error: String(err.message || err).slice(0, 160) }) }
      emit('ai:inspect', { taskId, action: 'inspect', candidateId: id, url: c.url, ok: out[out.length - 1].ok })
    }
    return { ok: true, inspected: out }
  }

  function mapIds(list, bucket) {
    const out = []
    for (const item of list) {
      const id = String(item && item.candidateId || '')
      const c = byId(id)
      if (!c) { limitations.push('忽略不存在的候选 ID: ' + id); continue }
      if (bucket === 'accepted') {
        const ev = assessEntityEvidence({ title: c.title, snippet: c.snippet, url: c.url }, intent)
        if (ev.strength === 'conflict') {
          out.push({ id, url: c.url, domain: c.domain, title: c.title, reason: '本地复核拒绝: ' + ev.reasons.join('; '), status: 'rejected' })
          continue
        }
        if (ev.strength !== 'strong') {
          out.push({ id, url: c.url, domain: c.domain, title: c.title, reason: '本地复核:证据不足,转待验证(' + ev.reasons.join('; ') + ')', status: 'pending' })
          continue
        }
      }
      out.push({
        id, url: c.url, domain: c.domain, title: c.title, snippet: c.snippet,
        reason: String(item.reason || '').slice(0, 400),
        evidence: Array.isArray(item.evidence) ? item.evidence.slice(0, 10) : [],
        sources: c.sources.slice(0, 4),
        status: bucket === 'accepted' ? 'accept' : (bucket === 'pending' ? 'pending' : 'reject'),
      })
    }
    return out
  }

  function finalize(payload, mode) {
    const rawAccepted = mapIds(payload.accepted || [], 'accepted')
    const accepted = rawAccepted.filter((x) => x.status === 'accept')
    const pending = rawAccepted.filter((x) => x.status !== 'accept')
      .concat(mapIds(payload.pending || [], 'pending'))
    const rejected = mapIds(payload.rejected || [], 'rejected')
    const mentioned = new Set(accepted.map((x) => x.id).concat(pending.map((x) => x.id)).concat(rejected.map((x) => x.id)))
    for (const u of order) {
      const c = candidates.get(u)
      if (!mentioned.has(c.id)) pending.push({ id: c.id, url: c.url, domain: c.domain, title: c.title, reason: 'AI 未在最终答复中提及,保留待验证', status: 'pending' })
    }
    summary = String(payload.summary || '').slice(0, 2000)
    if (Array.isArray(payload.limitations)) for (const x of payload.limitations.slice(0, 10)) limitations.push(String(x).slice(0, 300))
    finished = true
    finalPayload = { mode: mode || 'ai', accepted, pending, rejected, summary, limitations }
    return finalPayload
  }

  function forcedFinalize(reason) {
    const accepted = []
    const pending = []
    const rejected = []
    for (const u of order) {
      const c = candidates.get(u)
      const ev = assessEntityEvidence({ title: c.title, snippet: c.snippet, url: c.url }, intent)
      const base = { id: c.id, url: c.url, domain: c.domain, title: c.title, sources: c.sources.slice(0, 4) }
      if (ev.strength === 'strong') accepted.push(Object.assign(base, { reason: '预算/轮次耗尽,按本地证据接受', status: 'accept' }))
      else if (ev.strength === 'weak') pending.push(Object.assign(base, { reason: '仅弱证据,待验证', status: 'pending' }))
      else rejected.push(Object.assign(base, { reason: '缺少主体证据', status: 'reject' }))
    }
    finished = true
    summary = '搜索在预算或轮次内未由 AI 收尾,已按规则收尾(' + reason + ')'
    limitations.push('AI 未在预算内给出 finish')
    finalPayload = { mode: 'forced', accepted, pending, rejected, summary, limitations }
    return finalPayload
  }

  const toolCatalog = { webEngines: enginesWeb, imageEngines: enginesImage, modes: ['web', 'image'], budget: budgets }
  const contextMsg = JSON.stringify({
    userPrompt: prompt,
    effectiveConditions: {
      subject: intent.subject, subjectTerms: intent.subjectTerms, keywords: intent.keywords, styles: intent.styles,
      exclude: intent.exclude, mediaType: intent.mediaType, minWidth: intent.minWidth, minHeight: intent.minHeight,
      formats: intent.formats, maxImages: intent.maxImages, relevanceThreshold: intent.relevanceThreshold,
    },
    manualOverrides: conditions.manual || null,
    tools: toolCatalog,
    protocol: '每轮只输出一个 JSON 动作(search/inspect/finish),不要输出其他文字',
  }, null, 2)

  const messages = [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: contextMsg }]

  let consecutiveInvalid = 0
  while (stats.rounds < budgets.maxRounds) {
    if (Date.now() - start > budgets.timeoutMs) { status = 'timeout'; break }
    if (usage.promptTokens + usage.completionTokens >= budgets.tokenBudget) { status = 'token-budget'; break }
    stats.rounds += 1
    const round = stats.rounds
    const chat = await providers.chat({
      purpose: 'search-agent', stage: round === 1 ? 'search-planning' : 'query-refinement',
      round, taskId, json: true, maxTokens: 1200, temperature: 0.1, messages: messages,
    })
    usage.promptTokens += (chat.usage && chat.usage.promptTokens) || 0
    usage.completionTokens += (chat.usage && chat.usage.completionTokens) || 0
    const stepBase = {
      taskId, round, stage: round === 1 ? 'search-planning' : 'query-refinement', action: 'chat',
      promptTokens: (chat.usage && chat.usage.promptTokens) || 0,
      completionTokens: (chat.usage && chat.usage.completionTokens) || 0,
      latencyMs: chat.latencyMs || 0, cached: !!chat.fromCache, ok: !!chat.ok,
      request: { round, messages: messages.length },
    }
    if (!chat.ok) { emit('step', Object.assign(stepBase, { error: chat.error || 'AI 调用失败' })); error = chat.error || 'AI_CALL_FAILED'; status = 'ai-error'; break }
    const action = parseAction(chat.text)
    if (!action) {
      consecutiveInvalid += 1
      emit('step', Object.assign(stepBase, { action: 'invalid', response: String(chat.text || '').slice(0, 1500), error: '响应不是合法 JSON 动作' }))
      messages.push({ role: 'assistant', content: String(chat.text || '').slice(0, 2000) })
      messages.push({ role: 'user', content: JSON.stringify({ error: '上一条不是合法 JSON 动作,请严格按协议输出单个 JSON 对象' }) })
      if (consecutiveInvalid >= 2) { status = 'invalid-json'; break }
      continue
    }
    consecutiveInvalid = 0
    let toolResult
    if (action.action === 'search') toolResult = await doSearch(action)
    else if (action.action === 'inspect') toolResult = await doInspect(action)
    else {
      emit('step', Object.assign(stepBase, {
        action: 'finish', stage: 'final-decision',
        response: { accepted: (action.accepted || []).length, pending: (action.pending || []).length, rejected: (action.rejected || []).length, summary: action.summary },
      }))
      finalize(action, 'ai')
      break
    }
    emit('step', Object.assign(stepBase, {
      action: action.action,
      response: { searches: toolResult.searches, inspected: toolResult.inspected, totalCandidates: candidates.size, error: toolResult.error },
    }))
    messages.push({ role: 'assistant', content: JSON.stringify(action).slice(0, 4000) })
    messages.push({
      role: 'user',
      content: JSON.stringify({
        toolResult, candidates: candidatesPayload().slice(-40),
        budgetLeft: {
          rounds: budgets.maxRounds - stats.rounds, searches: budgets.maxSearches - stats.searches,
          inspects: budgets.maxInspects - stats.inspects,
          tokens: budgets.tokenBudget - (usage.promptTokens + usage.completionTokens),
        },
      }).slice(0, 12000),
    })
  }

  if (!finished) {
    const wasAiError = status === 'ai-error'
    const wasInvalid = status === 'invalid-json'
    forcedFinalize(error || status)
    status = wasAiError ? 'ai-error' : (wasInvalid ? 'invalid-json' : 'budget')
  }

  return {
    ok: !!(finalPayload && (finalPayload.accepted.length || finalPayload.pending.length || finalPayload.rejected.length)),
    runId, status: finished && status === 'done' ? 'done' : status,
    rounds: stats.rounds, searches: stats.searches, inspects: stats.inspects,
    usage: { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, totalTokens: usage.promptTokens + usage.completionTokens },
    accepted: finalPayload.accepted, pending: finalPayload.pending, rejected: finalPayload.rejected,
    candidates: candidatesPayload(), queries, summary, limitations, error, mode: finalPayload.mode,
    skippedNoPage: stats.skippedNoPage,
  }
}
