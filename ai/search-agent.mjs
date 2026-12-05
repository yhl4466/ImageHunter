import fs from 'node:fs'
import crypto from 'node:crypto'
import { normalizeUrl } from '../core/url-utils.mjs'
import { assessEntityEvidence } from '../discovery/entity-evidence.mjs'
import { pageContentKind } from '../discovery/page-kind.mjs'
import {
  createCoverage, applyCoveragePlan, applyFinishCoverage, recordSearchStart, recordSearchEnd,
  recordInspect, recordFinalStatus, markBudgetExhausted, coverageReport, COVERAGE_STATUS,
} from './coverage.mjs'

const SYSTEM_PROMPT = fs.readFileSync(new URL('./prompts/search-agent.system.md', import.meta.url), 'utf8')
export const PROMPT_VERSION = 'search-agent/3.4.1'
export const PROMPT_HASH = crypto.createHash('sha256').update(SYSTEM_PROMPT).digest('hex').slice(0, 16)

export const AGENT_DEFAULTS = {
  maxRounds: 5, maxSearches: 24, maxInspects: 6, maxQueriesPerRound: 6,
  perSearch: 10, tokenBudget: 60000, timeoutMs: 150000, allowInspect: true,
  searchTimeoutMs: 25000, inspectTimeoutMs: 20000,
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

function clip(s, n) { return String(s == null ? '' : s).slice(0, n) }

function withTimeout(promise, ms, label) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(label + ' 超时'), { code: 'TIMEOUT' })), ms)
  })
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer) })
}

function httpStatusOf(err) {
  const m = /HTTP\s+(\d{3})/i.exec(String((err && err.message) || err || ''))
  return m ? Number(m[1]) : null
}

/**
 * AI 搜索代理执行器(3.4)
 *
 * 每一轮都完整记录:模型请求 → 模型原始返回 → Action JSON → 工具输入 → 工具真实结果 → 下一轮决策。
 * tools: { engines:{web:[],image:[]}, search(mode,engine,query,limit), inspect(url) }
 * control: { waitIfPaused(), isCancelled(), isPaused() }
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
  const control = o.control || null
  const onStage = typeof o.onStage === 'function' ? o.onStage : null
  const start = Date.now()

  const runId = (trace && trace.runId) || ('run_' + crypto.randomUUID().slice(0, 12))
  const candidates = new Map()
  const order = []
  const queries = []
  const usage = { promptTokens: 0, completionTokens: 0, cachedCalls: 0, calls: 0 }
  const stats = { rounds: 0, searches: 0, inspects: 0, skippedNoPage: 0, searchFailures: 0, inspectFailures: 0, rawResults: 0, duplicateResults: 0 }
  const limitations = []
  let summary = ''
  let finished = false
  let finalPayload = null
  let error = null
  let status = 'done'
  let budgetStopped = null
  let providerInfo = null

  const enginesWeb = (tools.engines && tools.engines.web) || []
  const enginesImage = (tools.engines && tools.engines.image) || []
  const catalog = tools.catalog || null
  const coverage = createCoverage(catalog, intent)

  function emit(type, data) {
    const payload = Object.assign({ taskId, runId }, data || {})
    if (events && events.publish) { try { events.publish(type, payload) } catch { /* ignore */ } }
  }

  function stage(name, message) {
    if (onStage) { try { onStage(name, message) } catch { /* ignore */ } }
  }

  async function gate() {
    if (!control) return
    if (control.waitIfPaused) await control.waitIfPaused()
    if (control.isCancelled && control.isCancelled()) {
      throw Object.assign(new Error('任务已取消'), { code: 'TASK_CANCELLED' })
    }
  }

  function totalTokens() { return usage.promptTokens + usage.completionTokens }

  function addCandidate(item, meta) {
    const mode = meta.mode
    const rawPage = String((item && (item.page || item.pageUrl)) || '').trim()
    const rawImage = String((item && (item.imageUrl || item.url)) || '').trim()
    const page = normalizeUrl(rawPage || (mode === 'web' ? rawImage : ''))
    const imageUrl = normalizeUrl(mode === 'image' ? rawImage : (item.imageUrl || ''))
    if (!page && !imageUrl) { stats.skippedNoPage += 1; return null }
    const key = page || imageUrl
    let c = candidates.get(key)
    const isNew = !c
    if (!c) {
      c = {
        id: 'cand_' + String(order.length + 1).padStart(3, '0'),
        kind: page && imageUrl ? 'page+image' : (page ? 'page' : 'image-direct'),
        pageUrl: page || '',
        url: page || imageUrl,
        imageUrl: imageUrl || '',
        previewUrl: normalizeUrl(item.thumb || item.previewUrl || '') || imageUrl || '',
        domain: hostOf(page || imageUrl),
        title: clip(item.title, 200),
        snippet: clip(item.snippet || item.desc || item.description, 300),
        image: imageUrl ? {
          url: imageUrl,
          previewUrl: normalizeUrl(item.thumb || item.previewUrl || '') || imageUrl,
          title: clip(item.imageTitle || item.title, 200),
          description: clip(item.imageDescription || item.description, 300),
          alt: clip(item.alt, 300),
          tags: Array.isArray(item.tags) ? item.tags.map((t) => clip(t, 40)).slice(0, 12) : [],
          width: Number(item.width) || null,
          height: Number(item.height) || null,
          format: clip(item.format || '', 12) || null,
        } : null,
        sources: [],
        inspected: null,
        foundAt: nowIso(),
      }
      candidates.set(key, c)
      order.push(key)
    }
    c.sources.push({ engine: meta.engine, query: meta.query, mode, rank: meta.rank, at: nowIso() })
    if (!c.title && item.title) c.title = clip(item.title, 200)
    if (!c.snippet && (item.snippet || item.desc)) c.snippet = clip(item.snippet || item.desc, 300)
    if (!c.imageUrl && imageUrl) { c.imageUrl = imageUrl; c.previewUrl = normalizeUrl(item.thumb || '') || imageUrl }
    if (!c.image && imageUrl) {
      c.image = {
        url: imageUrl, previewUrl: normalizeUrl(item.thumb || '') || imageUrl,
        title: clip(item.title, 200), description: clip(item.description || item.desc, 300),
        alt: clip(item.alt, 300), tags: Array.isArray(item.tags) ? item.tags.slice(0, 12) : [],
        width: Number(item.width) || null, height: Number(item.height) || null, format: clip(item.format || '', 12) || null,
      }
    }
    return { candidate: c, isNew }
  }

  function byId(id) { for (const u of order) { const c = candidates.get(u); if (c.id === id) return c } return null }

  function candidatesPayload() {
    return order.map((u) => {
      const c = candidates.get(u)
      return {
        id: c.id, kind: c.kind, title: c.title, snippet: c.snippet,
        pageUrl: c.pageUrl, imageUrl: c.imageUrl, previewUrl: c.previewUrl,
        domain: c.domain,
        image: c.image ? { title: c.image.title, alt: c.image.alt, tags: c.image.tags, width: c.image.width, height: c.image.height, format: c.image.format } : null,
        inspected: c.inspected ? {
          ok: true, title: c.inspected.title, description: c.inspected.description,
          textSummary: clip(c.inspected.mainText || c.inspected.text, 300), images: c.inspected.images, links: c.inspected.links,
          verified: !!(c.inspected.title || c.inspected.text),
        } : null,
        sources: c.sources.slice(-4),
      }
    })
  }

  function coverageBrief() {
    const rep = coverageReport(coverage, {
      budget: { searches: stats.searches, maxSearches: budgets.maxSearches, rounds: stats.rounds, maxRounds: budgets.maxRounds, tokens: totalTokens(), tokenBudget: budgets.tokenBudget },
    })
    return { totals: rep.totals, coverageRate: rep.coverageRate, gaps: rep.gaps.map((g) => ({ id: g.id, label: g.label, status: g.status })) }
  }

  async function doSearch(action) {
    const list = Array.isArray(action.searches) ? action.searches.slice(0, budgets.maxQueriesPerRound) : []
    if (!list.length) return { ok: false, error: 'searches 不能为空' }
    applyCoveragePlan(coverage, action.coveragePlan)
    stage('search', '执行搜索计划')
    const results = []
    for (const s of list) {
      await gate()
      const mode = s.mode === 'image' ? 'image' : 'web'
      const allowed = mode === 'web' ? enginesWeb : enginesImage
      const engines = (Array.isArray(s.engines) && s.engines.length ? s.engines.filter((e) => allowed.includes(e)) : allowed.slice(0, 2))
      const query = clip(s.query, 200).trim()
      const reason = clip(s.reason, 300)
      const entry = { query, mode, engines, reason, results: 0, newCandidates: [], duplicates: 0, errors: [], ms: 0, ok: false }
      if (!engines.length) { entry.errors.push({ error: '没有可用的引擎' }); results.push(entry); continue }
      if (!query) { entry.errors.push({ error: 'query 为空' }); results.push(entry); continue }
      queries.push({ q: query, mode, engines, reason, kind: 'agent', round: stats.rounds, createdAt: nowIso() })
      emit('ai:decision', {
        taskId, runId, round: stats.rounds, stage: 'search', decision: 'search',
        reason, plan: { query, mode, engines, reason },
        message: 'AI 决定搜索「' + query + '」(' + engines.join(',') + ')',
      })
      const started = Date.now()
      let anyOk = false
      const parts = await Promise.all(engines.map(async (engine) => {
        if (stats.searches >= budgets.maxSearches) {
          budgetStopped = budgetStopped || 'maxSearches'
          // 预算跳过不是 Provider 失败,不能把已搜索方向降级为 partial。
          return { engine, ok: false, error: '搜索预算已用尽', budget: true }
        }
        stats.searches += 1
        recordSearchStart(coverage, engine, mode, query, stats.rounds)
        const t0 = Date.now()
        emit('search:start', { taskId, runId, stage: 'search', engine, mode, query, round: stats.rounds, message: '开始搜索 [' + engine + '] ' + query })
        try {
          const r = await withTimeout(Promise.resolve(tools.search(mode, engine, query, budgets.perSearch)), budgets.searchTimeoutMs, '搜索 ' + engine)
          const items = Array.isArray(r && r.items) ? r.items : []
          let added = 0
          const newIds = []
          for (const it of items) {
            const got = addCandidate(it, { mode, engine, query, rank: entry.results + added + 1 })
            if (got && got.isNew) { added += 1; newIds.push(got.candidate.id) }
          }
          entry.results += items.length
          entry.newCandidates.push(...newIds)
          entry.duplicates += Math.max(0, items.length - added)
          stats.rawResults += items.length
          stats.duplicateResults += Math.max(0, items.length - added)
          recordSearchEnd(coverage, engine, mode, { ok: true, rawResults: items.length, newCandidates: added, duplicates: Math.max(0, items.length - added) })
          emit('search:end', {
            taskId, runId, stage: 'search', engine, mode, query, round: stats.rounds,
            status: 'ok', ok: true, results: items.length, rawResults: items.length,
            newCandidates: added, duplicates: Math.max(0, items.length - added),
            durationMs: Date.now() - t0, ms: Date.now() - t0, httpStatus: null,
            message: '[' + engine + '] 返回 ' + items.length + ' 条,新增候选 ' + added,
          })
          return Object.assign({ engine, ms: Date.now() - t0 }, r, { items })
        } catch (err) {
          const msg = clip(err && err.message || err, 300)
          const httpStatus = httpStatusOf(err)
          const isTimeout = !!(err && err.code === 'TIMEOUT') || /超时|timeout|aborted/i.test(msg)
          entry.errors.push({ engine, error: msg, httpStatus, timeout: isTimeout })
          stats.searchFailures += 1
          recordSearchEnd(coverage, engine, mode, { ok: false, error: msg, timeout: isTimeout, httpStatus })
          emit('search:error', {
            taskId, runId, stage: 'search', engine, mode, query, round: stats.rounds,
            status: 'failed', ok: false, error: msg, httpStatus, timeout: isTimeout,
            durationMs: Date.now() - t0, ms: Date.now() - t0,
            message: '[' + engine + '] 搜索失败:' + msg,
          })
          return { engine, ok: false, error: msg, httpStatus, timeout: isTimeout }
        }
      }))
      for (const p of parts) {
        if (p && p.ok) { anyOk = true; continue }
        if (p && p.budget) entry.errors.push({ engine: p.engine, error: p.error })
        else if (p && !p.ok) entry.errors.push({ engine: p.engine, error: p.error, httpStatus: p.httpStatus, timeout: p.timeout })
      }
      entry.ms = Date.now() - started
      entry.ok = anyOk
      results.push(entry)
      emit('ai:search', {
        taskId, runId, stage: 'search', round: stats.rounds, query, mode, engines,
        results: entry.results, newCandidates: entry.newCandidates.length, duplicates: entry.duplicates,
        errors: entry.errors, ok: anyOk, durationMs: entry.ms, ms: entry.ms,
        message: '搜索「' + query + '」完成:' + entry.results + ' 条结果,' + entry.newCandidates.length + ' 个新候选',
      })
      emit('ai:coverage', {
        taskId, runId, stage: 'search', status: 'update', brief: coverageBrief(),
        message: '覆盖更新:已搜索 ' + coverageBrief().totals.searched + ' 个方向,未搜索 ' + coverageBrief().totals.unsearched + ' 个',
      })
    }
    return { ok: true, searches: results, totalCandidates: candidates.size, coverage: coverageBrief() }
  }

  async function doInspect(action) {
    if (!budgets.allowInspect) return { ok: false, error: '系统配置禁止网页检查' }
    const ids = Array.isArray(action.candidateIds) ? Array.from(new Set(action.candidateIds)).slice(0, budgets.maxInspects) : []
    if (!ids.length) return { ok: false, error: 'candidateIds 不能为空' }
    stage('inspect', '验证候选网页')
    const out = []
    for (const id of ids) {
      await gate()
      const c = byId(id)
      if (!c) { out.push({ id, ok: false, error: '候选 ID 不存在' }); continue }
      if (!c.pageUrl) { out.push({ id, ok: false, error: '图片直链没有来源网页,无法检查' }); continue }
      if (c.inspected) {
        recordInspect(coverage, c, true)
        out.push({ id, ok: true, cached: true, title: c.inspected.title, description: c.inspected.description, text: clip(c.inspected.text, 600), images: c.inspected.images, links: c.inspected.links })
        continue
      }
      if (stats.inspects >= budgets.maxInspects) {
        budgetStopped = budgetStopped || 'maxInspects'
        out.push({ id, ok: false, error: '检查预算已用尽' })
        emit('ai:budget', { taskId, runId, stage: 'inspect', reason: 'maxInspects', message: '网页检查预算已用尽', objectId: id })
        continue
      }
      stats.inspects += 1
      const t0 = Date.now()
      emit('ai:inspect:start', {
        taskId, runId, stage: 'inspect', round: stats.rounds, candidateId: id, url: c.pageUrl,
        message: '检查候选网页 ' + c.pageUrl,
      })
      try {
        const r = await withTimeout(Promise.resolve(tools.inspect(c.pageUrl)), budgets.inspectTimeoutMs, '网页检查')
        if (r && r.ok) {
          c.inspected = {
            ok: true,
            title: clip(r.title, 200),
            h1: clip(r.h1, 200),
            description: clip(r.description, 300),
            text: clip(r.text, 1500),
            mainText: clip(r.mainText || r.text, 1500),
            images: Number(r.images || 0),
            links: Number(r.links || 0),
            tags: Array.isArray(r.tags) ? r.tags.slice(0, 12) : [],
            imageAlts: Array.isArray(r.imageAlts) ? r.imageAlts.slice(0, 20) : [],
            httpStatus: r.httpStatus || r.status || 200,
            checkedAt: nowIso(),
          }
          recordInspect(coverage, c, true)
          out.push({ id, ok: true, title: c.inspected.title, description: c.inspected.description, text: clip(c.inspected.text, 600), images: c.inspected.images, links: c.inspected.links })
          emit('ai:inspect', {
            taskId, runId, stage: 'inspect', round: stats.rounds, candidateId: id, url: c.pageUrl,
            status: 'ok', ok: true, httpStatus: c.inspected.httpStatus, title: c.inspected.title,
            description: c.inspected.description, textSummary: clip(c.inspected.mainText || c.inspected.text, 500),
            images: c.inspected.images, links: c.inspected.links, durationMs: Date.now() - t0, ms: Date.now() - t0,
            message: '网页检查成功:' + (c.inspected.title || c.pageUrl) + ' · 图片 ' + c.inspected.images + ' · 链接 ' + c.inspected.links,
          })
        } else {
          const msg = clip((r && (r.error || '检查失败')) || '检查失败', 200)
          stats.inspectFailures += 1
          recordInspect(coverage, c, false)
          out.push({ id, ok: false, error: msg, httpStatus: r && r.status })
          emit('ai:inspect', {
            taskId, runId, stage: 'inspect', round: stats.rounds, candidateId: id, url: c.pageUrl,
            status: 'failed', ok: false, error: msg, httpStatus: (r && r.status) || httpStatusOf({ message: msg }),
            durationMs: Date.now() - t0, ms: Date.now() - t0, message: '网页检查失败:' + msg,
          })
        }
      } catch (err) {
        const msg = clip(err && err.message || err, 200)
        stats.inspectFailures += 1
        recordInspect(coverage, c, false)
        out.push({ id, ok: false, error: msg, timeout: err && err.code === 'TIMEOUT' })
        emit('ai:inspect', {
          taskId, runId, stage: 'inspect', round: stats.rounds, candidateId: id, url: c.pageUrl,
          status: 'failed', ok: false, error: msg, timeout: err && err.code === 'TIMEOUT',
          durationMs: Date.now() - t0, ms: Date.now() - t0, message: '网页检查异常:' + msg,
        })
      }
    }
    return { ok: true, inspected: out }
  }

  function evidenceOf(c, extraContext) {
    const ctx = []
    for (const q of queries) ctx.push(q.q)
    for (const s of (c.sources || [])) ctx.push(s.query)
    if (Array.isArray(extraContext)) ctx.push(...extraContext)
    else if (extraContext) ctx.push(String(extraContext))
    const uniq = Array.from(new Set(ctx.filter(Boolean).map((x) => String(x).slice(0, 300)))).slice(0, 80)
    return assessEntityEvidence(c, intent, { extraContext: uniq })
  }

  /** 最终决策前,用剩余检查预算自动验证 AI 想接受的候选(检查失败/预算不足不假装验证) */
  async function autoInspectFinalists(action) {
    if (!budgets.allowInspect) return
    const remain = budgets.maxInspects - stats.inspects
    if (remain <= 0) return
    const ids = Array.from(new Set((action.accepted || []).map((x) => String((x && x.candidateId) || '')).filter(Boolean)))
    const todo = ids.map(byId).filter((c) => c && c.pageUrl && !c.inspected).slice(0, Math.min(4, remain)).map((c) => c.id)
    if (!todo.length) return
    emit('ai:decision', {
      taskId, runId, round: stats.rounds, stage: 'inspect', decision: 'inspect',
      reason: '最终审核前系统自动检查重要候选(剩余预算 ' + remain + ')',
      plan: { candidateIds: todo },
      message: '系统自动检查 ' + todo.length + ' 个拟接受候选的网页',
    })
    await doInspect({ candidateIds: todo })
  }

  function describe(c, statusText, reasonText, extra) {
    const ev = extra && extra.evidence ? extra.evidence : evidenceOf(c, extra && extra.context)
    return Object.assign({
      id: c.id, url: c.url, pageUrl: c.pageUrl, imageUrl: c.imageUrl, previewUrl: c.previewUrl,
      domain: c.domain, title: c.title, snippet: c.snippet, image: c.image,
      reason: clip(reasonText, 400),
      evidence: ev,
      pageKind: c.pageKind || null,
      inspected: c.inspected ? {
        title: c.inspected.title, description: c.inspected.description, textSummary: clip(c.inspected.mainText || c.inspected.text, 500),
        images: c.inspected.images, links: c.inspected.links, httpStatus: c.inspected.httpStatus,
      } : null,
      sources: c.sources.slice(0, 6),
      status: statusText,
    }, extra && extra.extra ? extra.extra : {})
  }

  function annotateDecision(c, aiDecision, aiReason, finalStatus, reasonText, ev, extra) {
    c.aiDecision = aiDecision
    c.aiReason = clip(aiReason || '', 400)
    c.finalStatus = finalStatus
    c.localDecision = finalStatus
    c.localReason = clip(reasonText || '', 400)
    const trace = [
      { layer: 'ai', decision: aiDecision, reason: c.aiReason },
      { layer: 'local', decision: finalStatus, evidence: ev.strength, verified: !!ev.verified, contradiction: ev.contradiction || null, reasons: ev.reasons },
      { layer: 'final', status: finalStatus, reason: c.localReason },
    ]
    if (extra && extra.trace) trace.push(...extra.trace)
    if (extra && extra.localConflict) c.localConflict = true
    if (extra && extra.conflictNote) c.conflictNote = extra.conflictNote
    if (extra && extra.localPromoted) c.localPromoted = true
    if (extra && extra.localDowngraded) c.localDowngraded = true
    c.decisionTrace = trace
    recordFinalStatus(coverage, c)
  }

  function mapIds(list, bucket) {
    const out = []
    for (const item of list) {
      const id = String((item && item.candidateId) || '')
      const c = byId(id)
      if (!c) { limitations.push('忽略不存在的候选 ID: ' + id); continue }
      // AI 给的 evidence 只有在页面文本真实出现时才会计入上下文;模型不能凭空造证据。
      const ev = evidenceOf(c, item.evidence)
      c.pageKind = pageContentKind(c)
      const aiReason = clip((item && item.reason) || '', 400)
      const push = (statusText, reasonText, extra) => {
        annotateDecision(c, bucket, aiReason, statusText, reasonText, ev, extra)
        out.push(describe(c, statusText, reasonText, {
          evidence: ev,
          extra: Object.assign({
            aiDecision: bucket, aiReason, localDecision: statusText, finalStatus: statusText,
            decisionTrace: c.decisionTrace, aiEvidence: Array.isArray(item.evidence) ? item.evidence : [],
          }, extra || {}),
        }))
      }
      if (bucket === 'accepted') {
        if (ev.strength === 'conflict') { push('reject', '本地复核拒绝:' + ev.reasons.join('; '), { localConflict: true }); continue }
        if (ev.strength !== 'strong') { push('pending', '本地复核:证据不足,转待验证(' + ev.reasons.join('; ') + ')', { localDowngraded: true }); continue }
        if (c.kind === 'image-direct') { push('pending', '只有图片直链,缺少来源网页,无法作为爬虫来源', { localDowngraded: true }); continue }
        if (c.pageKind.imageSource === false) { push('pending', '主体明确,但页面类型是' + c.pageKind.kind + '(商品/新闻/视频/书籍/资料页),不是图片源', { localDowngraded: true }); continue }
        push('accept', aiReason || ('主体证据:' + ev.reasons.join('; ')), { finalAccepted: true })
        continue
      }
      if (bucket === 'pending') {
        if (ev.strength === 'strong' && ev.verified && c.kind !== 'image-direct' && c.pageKind.imageSource !== false) {
          push('accept', '本地复核:网页检查已确认主体(' + ev.reasons.join('; ') + ');AI 未明确接受但证据达标', { localPromoted: true })
          continue
        }
        push('pending', aiReason || ('证据不足:' + ev.reasons.join('; ')), {})
        continue
      }
      push('reject', aiReason || ('拒绝:' + ev.reasons.join('; ')), {
        aiRejected: true,
        localConflict: ev.strength === 'strong',
        conflictNote: ev.strength === 'strong' ? 'AI 拒绝但本地存在强主体证据,保留冲突信息供人工复核' : null,
      })
    }
    return out
  }

  function buildFunnel(aiPayload, all, accepted, pending, rejected) {
    const ids = (arr) => new Set((arr || []).map((x) => String((x && x.candidateId) || '')).filter(Boolean))
    const aiA = ids(aiPayload.accepted)
    const aiP = ids(aiPayload.pending)
    const aiR = ids(aiPayload.rejected)
    const allIds = new Set(all.map((c) => c.id))
    const valid = (set) => Array.from(set).filter((id) => allIds.has(id)).length
    const uniqueAccepted = new Set(accepted.map((x) => x.pageUrl || x.url).filter(Boolean))
    return {
      rawResults: stats.rawResults,
      duplicateResults: stats.duplicateResults,
      candidates: all.length,
      aiAccepted: valid(aiA),
      aiPending: valid(aiP),
      aiRejected: valid(aiR),
      aiUnmentioned: all.filter((c) => !c.aiDecision || c.aiDecision === 'unmentioned').length,
      aiForced: all.filter((c) => c.aiDecision === 'forced').length,
      localAccepted: uniqueAccepted.size,
      localPending: pending.length,
      localRejected: rejected.length,
      localDowngraded: all.filter((c) => c.aiDecision === 'accepted' && c.finalStatus !== 'accept').length,
      localPromoted: all.filter((c) => c.aiDecision === 'pending' && c.finalStatus === 'accept').length,
      finalSeeds: uniqueAccepted.size,
      crawledSources: null,
    }
  }

  function finalCoverageReport(candidates, reason) {
    if (reason) markBudgetExhausted(coverage, reason)
    return coverageReport(coverage, {
      candidates,
      budget: { searches: stats.searches, maxSearches: budgets.maxSearches, rounds: stats.rounds, maxRounds: budgets.maxRounds, tokens: totalTokens(), tokenBudget: budgets.tokenBudget },
    })
  }

  function finalize(payload, mode) {
    applyFinishCoverage(coverage, payload.coverage)
    const rawAccepted = mapIds(payload.accepted || [], 'accepted')
    const rawPending = mapIds(payload.pending || [], 'pending')
    const accepted = rawAccepted.filter((x) => x.status === 'accept')
      .concat(rawPending.filter((x) => x.status === 'accept'))
    const pending = rawAccepted.filter((x) => x.status === 'pending')
      .concat(rawPending.filter((x) => x.status === 'pending'))
    const rejected = rawAccepted.filter((x) => x.status === 'reject')
      .concat(rawPending.filter((x) => x.status === 'reject'))
      .concat(mapIds(payload.rejected || [], 'rejected'))
    const mentioned = new Set(accepted.map((x) => x.id).concat(pending.map((x) => x.id)).concat(rejected.map((x) => x.id)))
    for (const u of order) {
      const c = candidates.get(u)
      if (mentioned.has(c.id)) continue
      const ev = evidenceOf(c)
      c.pageKind = pageContentKind(c)
      const reasonText = 'AI 未在最终答复中提及,保留待验证'
      annotateDecision(c, 'unmentioned', '', 'pending', reasonText, ev)
      pending.push(describe(c, 'pending', reasonText, {
        evidence: ev,
        extra: {
          aiDecision: 'unmentioned', aiReason: '', localDecision: 'pending', finalStatus: 'pending',
          decisionTrace: c.decisionTrace,
        },
      }))
    }
    summary = clip(payload.summary || '', 2000)
    if (Array.isArray(payload.limitations)) for (const x of payload.limitations.slice(0, 10)) limitations.push(clip(x, 300))
    const all = order.map((u) => candidates.get(u))
    const funnel = buildFunnel(payload, all, accepted, pending, rejected)
    const exhausted = (stats.rounds >= budgets.maxRounds || stats.searches >= budgets.maxSearches || totalTokens() >= budgets.tokenBudget)
      ? '预算/轮次耗尽,未覆盖方向未执行' : null
    const cov = finalCoverageReport(all, exhausted)
    if (cov.gaps.length) limitations.push('覆盖缺口: ' + cov.gaps.map((g) => g.label).join(', '))
    if (funnel.aiAccepted > 0 && funnel.localAccepted === 0) {
      limitations.push('AI 接受了 ' + funnel.aiAccepted + ' 个候选,但本地证据/页面类型复核后 0 个通过;不要把这批候选当成已采到图片')
    }
    finished = true
    finalPayload = { mode: mode || 'ai', accepted, pending, rejected, summary, limitations, funnel, coverage: cov }
    return finalPayload
  }

  function forcedFinalize(reason) {
    const accepted = []
    const pending = []
    const rejected = []
    for (const u of order) {
      const c = candidates.get(u)
      const ev = evidenceOf(c)
      c.pageKind = pageContentKind(c)
      let statusText = 'reject'
      let reasonText = ''
      if (c.kind === 'image-direct') {
        reasonText = '只有图片直链,缺少来源网页'
      } else if (ev.strength === 'strong' && c.pageKind.imageSource === true) {
        statusText = 'accept'
        reasonText = '预算/轮次耗尽,按本地证据接受' + (ev.verified ? '(已检查页面证据)' : '(未经网页检查)')
      } else if (ev.strength === 'strong') {
        statusText = 'pending'
        reasonText = '主体明确,但页面类型是' + c.pageKind.kind + '(商品/新闻/视频/书籍/资料页),不是明确图片源;待人工复核'
      } else if (ev.strength === 'weak') {
        statusText = 'pending'
        reasonText = '仅弱证据,待验证:' + ev.reasons.join('; ')
      } else {
        reasonText = '缺少主体证据:' + ev.reasons.join('; ')
      }
      annotateDecision(c, 'forced', '', statusText, reasonText, ev, { trace: [{ layer: 'system', decision: 'forced-finalize', reason: String(reason || '') }] })
      const desc = describe(c, statusText, reasonText, {
        evidence: ev,
        extra: {
          aiDecision: 'forced', aiReason: '', localDecision: statusText, finalStatus: statusText,
          decisionTrace: c.decisionTrace, forceReason: String(reason || ''),
        },
      })
      if (statusText === 'accept') accepted.push(desc)
      else if (statusText === 'pending') pending.push(desc)
      else rejected.push(desc)
    }
    finished = true
    summary = '搜索在预算或轮次内未由 AI 收尾,已按本地证据收尾(' + reason + ')'
    limitations.push('AI 未在预算内给出 finish')
    const all = order.map((u) => candidates.get(u))
    const funnel = buildFunnel({ accepted: [], pending: [], rejected: [] }, all, accepted, pending, rejected)
    const cov = finalCoverageReport(all, String(reason || status || 'budget'))
    if (cov.gaps.length) limitations.push('覆盖缺口: ' + cov.gaps.map((g) => g.label).join(', '))
    finalPayload = { mode: 'forced', accepted, pending, rejected, summary, limitations, funnel, coverage: cov }
    return finalPayload
  }

  const toolCatalog = {
    webEngines: enginesWeb,
    imageEngines: enginesImage,
    catalog: catalog ? {
      tools: catalog.tools,
      categories: catalog.categories,
      availableWeb: catalog.availableWeb,
      availableImage: catalog.availableImage,
      summary: { total: catalog.totalCount, available: catalog.configuredCount, unavailable: catalog.unavailableCount },
    } : null,
    coverage: coverageBrief(),
    modes: ['web', 'image'],
    budget: budgets,
  }
  const contextMsg = JSON.stringify({
    userPrompt: prompt,
    effectiveConditions: {
      subject: intent.subject, subjectTerms: intent.subjectTerms, keywords: intent.keywords, styles: intent.styles,
      exclude: intent.exclude, mediaType: intent.mediaType, minWidth: intent.minWidth, minHeight: intent.minHeight,
      formats: intent.formats, maxImages: intent.maxImages, relevanceThreshold: intent.relevanceThreshold,
    },
    manualOverrides: conditions.manual || null,
    tools: toolCatalog,
    protocol: '每轮只输出一个 JSON 动作(search/inspect/finish),不要输出其他文字。search 可带 coveragePlan:[{category,applicable,reason,providers,queries}];finish 可带 coverage:{notApplicable:[{category,reason}],noTools:[...],budgetLimited:[...],searched:[...]}。',
  }, null, 2)

  const messages = [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: contextMsg }]

  stage('agent-planning', 'AI 正在分析需求并规划搜索')
  emit('ai:started', {
    taskId, runId, stage: 'agent-planning', status: 'running',
    provider: (() => { try { const st = providers.status(); return st.defaultProvider } catch { return null } })(),
    model: (() => { try { const st = providers.status(); return st.defaultProvider && st.defaultProvider.model } catch { return null } })(),
    budgets, engines: { web: enginesWeb, image: enginesImage },
    catalog: catalog ? { total: catalog.totalCount, available: catalog.configuredCount, unavailable: catalog.unavailableCount, web: catalog.availableWeb, image: catalog.availableImage } : null,
    coverage: coverageBrief(),
    promptVersion: PROMPT_VERSION, promptHash: PROMPT_HASH,
    message: 'AI 搜索代理已启动',
  })

  let consecutiveInvalid = 0
  let budgetNoticeRound = 0
  try {
    while (stats.rounds < budgets.maxRounds) {
      await gate()
      const nextRound = stats.rounds + 1
      if ((nextRound >= budgets.maxRounds || budgets.maxSearches - stats.searches <= 1) && budgetNoticeRound !== nextRound) {
        budgetNoticeRound = nextRound
        messages.push({
          role: 'user',
          content: JSON.stringify({ notice: '预算即将耗尽。如果已有足够候选,本轮必须输出 finish,不要再发起新的搜索;缺少证据的候选放 pending。' }),
        })
      }
      if (Date.now() - start > budgets.timeoutMs) { status = 'timeout'; budgetStopped = 'timeout'; break }
      if (totalTokens() >= budgets.tokenBudget) { status = 'token-budget'; budgetStopped = 'tokenBudget'; break }
      stats.rounds += 1
      const round = stats.rounds
      const roundStage = round === 1 ? 'agent-planning' : 'refine'
      const requestMeta = {
        round, stage: roundStage, systemPromptVersion: PROMPT_VERSION, systemPromptHash: PROMPT_HASH,
        messageCount: messages.length, contextChars: messages.reduce((n, m) => n + String(m.content || '').length, 0),
      }
      emit('ai:request', {
        taskId, runId, round, stage: roundStage, status: 'running',
        message: '第 ' + round + ' 轮:已向模型发出请求',
        request: requestMeta,
      })
      let chat
      try {
        chat = await withTimeout(providers.chat({
          purpose: 'search-agent', stage: roundStage, round, taskId, runId, json: true,
          maxTokens: 4096, temperature: 0.1, messages,
        }), Math.min(budgets.timeoutMs, 90000), '模型响应')
      } catch (err) {
        chat = { ok: false, error: clip(err && err.message || err, 300), code: err && err.code, latencyMs: Date.now() - start }
      }
      usage.calls += 1
      const pt = (chat.usage && chat.usage.promptTokens) || 0
      const ct = (chat.usage && chat.usage.completionTokens) || 0
      usage.promptTokens += pt
      usage.completionTokens += ct
      if (chat.fromCache) usage.cachedCalls += 1
      if (!providerInfo && chat.provider) providerInfo = chat.provider
      const stepBase = {
        runId, taskId, round, stage: roundStage, action: 'chat', ok: !!chat.ok,
        request: requestMeta,
        promptTokens: pt, completionTokens: ct, latencyMs: chat.latencyMs || 0, cached: !!chat.fromCache,
      }
      if (!chat.ok) {
        error = chat.error || chat.code || 'AI_CALL_FAILED'
        status = 'ai-error'
        if (trace && trace.store) {
          try {
            trace.store.step(Object.assign({}, stepBase, { response: { ok: false, error }, error }))
          } catch { /* ignore */ }
        }
        emit('ai:error', {
          taskId, runId, round, stage: roundStage, status: 'failed', ok: false,
          error, code: chat.code || null, latencyMs: chat.latencyMs || 0,
          message: 'AI 调用失败:' + error,
        })
        break
      }
      emit('ai:response', {
        taskId, runId, round, stage: roundStage, status: 'ok', ok: true,
        latencyMs: chat.latencyMs || 0, promptTokens: pt, completionTokens: ct, cached: !!chat.fromCache,
        raw: clip(chat.text, 6000),
        message: '模型返回(' + (chat.latencyMs || 0) + 'ms,' + (pt + ct) + ' tokens)',
      })
      const rawText = String(chat.text || '')
      const action = parseAction(rawText)
      if (trace && trace.store) {
        try {
          trace.store.step(Object.assign({}, stepBase, {
            rawResponse: rawText.slice(0, 8000),
            response: { raw: clip(rawText, 8000), action: action || null, parsed: !!action },
            error: action ? null : '响应不是合法 JSON 动作',
            ok: !!action,
          }))
        } catch { /* ignore */ }
      }
      if (!action) {
        consecutiveInvalid += 1
        emit('ai:error', {
          taskId, runId, round, stage: roundStage, status: 'failed', ok: false,
          error: '响应不是合法 JSON 动作', code: 'INVALID_ACTION', raw: clip(rawText, 2000),
          message: '模型输出不是合法 JSON 动作(' + consecutiveInvalid + '/2)',
        })
        messages.push({ role: 'assistant', content: clip(rawText, 2000) })
        messages.push({ role: 'user', content: JSON.stringify({ error: '上一条不是合法 JSON 动作,请严格按协议输出单个 JSON 对象' }) })
        if (consecutiveInvalid >= 2) { status = 'invalid-json'; break }
        continue
      }
      consecutiveInvalid = 0
      emit('ai:action', {
        taskId, runId, round, stage: roundStage, status: 'ok', ok: true,
        action: action, decision: action.action,
        message: '模型 Action:' + action.action,
      })
      let toolResult
      const toolStarted = Date.now()
      if (action.action === 'search') {
        toolResult = await doSearch(action)
        stage('search', '搜索执行中')
      } else if (action.action === 'inspect') {
        toolResult = await doInspect(action)
        stage('inspect', '网页验证中')
      } else {
        stage('source-review', 'AI 正在做最终来源决策')
        await autoInspectFinalists(action)
        applyFinishCoverage(coverage, action.coverage)
        const preCoverage = coverageReport(coverage, {
          candidates: order.map((u) => candidates.get(u)),
          budget: { searches: stats.searches, maxSearches: budgets.maxSearches, rounds: stats.rounds, maxRounds: budgets.maxRounds, tokens: totalTokens(), tokenBudget: budgets.tokenBudget },
        })
        const hasBudget = stats.rounds < budgets.maxRounds && stats.searches < budgets.maxSearches && totalTokens() < budgets.tokenBudget
        if (catalog && preCoverage.gaps.length && coverage.guardRounds < 1 && hasBudget) {
          coverage.guardRounds += 1
          const gapText = preCoverage.gaps.map((g) => g.label + '(' + (g.providers || []).join('/') + ')').join('、')
          emit('ai:coverage', {
            taskId, runId, round, stage: 'source-review', status: 'gap',
            brief: { totals: preCoverage.totals, coverageRate: preCoverage.coverageRate, gaps: preCoverage.gaps },
            gaps: preCoverage.gaps,
            message: '覆盖检查发现未探索方向:' + gapText + ',要求 AI 继续搜索或说明原因',
          })
          if (trace && trace.store) {
            try {
              trace.store.step({
                runId, taskId, round, stage: 'coverage-review', action: 'coverage-guard', ok: true,
                toolInput: { gaps: preCoverage.gaps },
                toolResult: { gaps: preCoverage.gaps.length, instruction: 'continue-or-explain' },
              })
            } catch { /* ignore */ }
          }
          messages.push({ role: 'assistant', content: JSON.stringify(action).slice(0, 4000) })
          messages.push({
            role: 'user',
            content: JSON.stringify({
              coverageGaps: preCoverage.gaps,
              instruction: '覆盖检查:以上方向适用且当前有可用工具,但尚未实际搜索。请继续 search 补充;如果确认不适用/没有工具/预算不足,请在 finish 的 coverage.notApplicable / noTools / budgetLimited 中逐项说明原因,不要无理由结束。',
            }).slice(0, 6000),
          })
          continue
        }
        finalize(action, 'ai')
        if (trace && trace.store) {
          try {
            trace.store.step({
              runId, taskId, round, stage: 'final-decision', action: 'finish', ok: true,
              toolInput: { accepted: action.accepted || [], pending: action.pending || [], rejected: action.rejected || [], coverage: action.coverage || null },
              toolResult: {
                accepted: finalPayload.accepted.length, pending: finalPayload.pending.length,
                rejected: finalPayload.rejected.length, summary: finalPayload.summary,
                funnel: finalPayload.funnel, coverage: finalPayload.coverage && finalPayload.coverage.totals,
              },
              candidates: candidates.size,
            })
          } catch { /* ignore */ }
        }
        emit('ai:decision', {
          taskId, runId, round, stage: 'source-review', decision: 'finish', reason: clip(action.summary, 500),
          plan: {
            accepted: (action.accepted || []).length, pending: (action.pending || []).length,
            rejected: (action.rejected || []).length,
          },
          message: 'AI 决定结束搜索:' + (action.summary || ''),
        })
        break
      }
      if (trace && trace.store) {
        try {
          trace.store.step({
            runId, taskId, round, stage: roundStage, action: 'tool:' + action.action, ok: !(toolResult && toolResult.error),
            toolInput: action, toolResult: toolResult, candidates: candidates.size,
            latencyMs: Date.now() - toolStarted,
          })
        } catch { /* ignore */ }
      }
      emit('ai:tool', {
        taskId, runId, round, stage: roundStage, status: 'ok', ok: true,
        tool: action.action, input: action, result: toolResult,
        durationMs: Date.now() - toolStarted,
        message: '工具执行完成:' + action.action,
      })
      messages.push({ role: 'assistant', content: JSON.stringify(action).slice(0, 4000) })
      messages.push({
        role: 'user',
        content: JSON.stringify({
          toolResult, candidates: candidatesPayload().slice(-40),
          budgetLeft: {
            rounds: budgets.maxRounds - stats.rounds, searches: budgets.maxSearches - stats.searches,
            inspects: budgets.maxInspects - stats.inspects,
            tokens: budgets.tokenBudget - totalTokens(),
          },
        }).slice(0, 12000),
      })
      if (totalTokens() >= budgets.tokenBudget) { status = 'token-budget'; budgetStopped = 'tokenBudget'; break }
      if (stats.searches >= budgets.maxSearches && action.action === 'search') budgetStopped = budgetStopped || 'maxSearches'
    }
  } catch (err) {
    if (err && err.code === 'TASK_CANCELLED') {
      status = 'cancelled'
      error = '任务已取消'
      emit('ai:error', { taskId, runId, status: 'cancelled', error, code: 'TASK_CANCELLED', message: 'AI 搜索已按用户请求停止' })
      throw err
    }
    throw err
  }

  if (!finished) {
    const wasAiError = status === 'ai-error'
    const wasInvalid = status === 'invalid-json'
    const wasTimeout = status === 'timeout'
    const wasToken = status === 'token-budget'
    const wasRounds = stats.rounds >= budgets.maxRounds
    forcedFinalize(error || status || (wasRounds ? 'maxRounds' : 'unknown'))
    if (budgetStopped || wasTimeout || wasToken || wasRounds) {
      emit('ai:budget', {
        taskId, runId, status: 'budget', reason: budgetStopped || (wasTimeout ? 'timeout' : (wasToken ? 'tokenBudget' : 'maxRounds')),
        usage: { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, totalTokens: totalTokens() },
        rounds: stats.rounds, searches: stats.searches, inspects: stats.inspects,
        message: wasTimeout ? '达到时间预算,停止搜索' : (wasToken ? '达到 Token 预算,停止搜索' : (wasRounds ? '达到轮次预算,停止搜索' : '达到搜索/检查预算,停止搜索')),
      })
    }
    status = wasAiError ? 'ai-error' : (wasInvalid ? 'invalid-json' : (wasTimeout ? 'timeout' : (wasToken ? 'token-budget' : 'budget')))
  }

  if (finalPayload) {
    for (const x of finalPayload.accepted) {
      emit('source:candidate', { taskId, runId, stage: 'source-review', status: 'accept', candidateId: x.id, url: x.pageUrl || x.url, title: x.title, reason: x.reason, evidence: x.evidence, message: '来源通过准入:' + (x.title || x.url) })
    }
    for (const x of finalPayload.pending) {
      emit('source:candidate', { taskId, runId, stage: 'source-review', status: 'pending', candidateId: x.id, url: x.pageUrl || x.url, title: x.title, reason: x.reason, evidence: x.evidence, message: '来源待人工复核:' + (x.title || x.url) })
    }
    for (const x of finalPayload.rejected) {
      emit('source:candidate', { taskId, runId, stage: 'source-review', status: 'reject', candidateId: x.id, url: x.pageUrl || x.url, title: x.title, reason: x.reason, evidence: x.evidence, message: '来源被拒绝:' + (x.title || x.url) })
    }
    emit('ai:coverage', {
      taskId, runId, stage: 'source-review', status: 'final', report: finalPayload.coverage,
      brief: finalPayload.coverage ? { totals: finalPayload.coverage.totals, coverageRate: finalPayload.coverage.coverageRate, gaps: finalPayload.coverage.gaps } : null,
      message: '搜索覆盖报告:已覆盖 ' + (finalPayload.coverage ? finalPayload.coverage.totals.searched : 0) + ' 个方向,缺口 ' + (finalPayload.coverage ? finalPayload.coverage.totals.unsearched : 0) + ' 个',
    })
    emit('ai:finish', {
      taskId, runId, stage: 'source-review', status: 'done', ok: true,
      accepted: finalPayload.accepted.length, pending: finalPayload.pending.length, rejected: finalPayload.rejected.length,
      summary: finalPayload.summary, limitations: finalPayload.limitations, mode: finalPayload.mode,
      funnel: finalPayload.funnel,
      coverage: finalPayload.coverage ? { totals: finalPayload.coverage.totals, coverageRate: finalPayload.coverage.coverageRate, gaps: finalPayload.coverage.gaps } : null,
      rounds: stats.rounds, searches: stats.searches, inspects: stats.inspects,
      usage: { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, totalTokens: totalTokens() },
      message: 'AI 搜索结束:接受 ' + finalPayload.accepted.length + ' · 待验证 ' + finalPayload.pending.length + ' · 拒绝 ' + finalPayload.rejected.length,
    })
  }

  return {
    ok: !!(finalPayload && (finalPayload.accepted.length || finalPayload.pending.length || finalPayload.rejected.length)),
    runId, status: finished && status === 'done' ? 'done' : status,
    rounds: stats.rounds, searches: stats.searches, inspects: stats.inspects,
    usage: {
      promptTokens: usage.promptTokens, completionTokens: usage.completionTokens,
      totalTokens: totalTokens(), calls: usage.calls, cachedCalls: usage.cachedCalls,
    },
    accepted: finalPayload.accepted, pending: finalPayload.pending, rejected: finalPayload.rejected,
    candidates: candidatesPayload(), candidateDetails: order.map((u) => candidates.get(u)),
    queries, summary, limitations, error, mode: finalPayload.mode,
    skippedNoPage: stats.skippedNoPage,
    searchFailures: stats.searchFailures, inspectFailures: stats.inspectFailures,
    provider: providerInfo, promptVersion: PROMPT_VERSION, promptHash: PROMPT_HASH,
    budgetStopped, funnel: finalPayload.funnel, coverage: finalPayload.coverage,
  }
}
