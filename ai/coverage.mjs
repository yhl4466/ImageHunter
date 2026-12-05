/**
 * 搜索覆盖管理(3.4.1)
 *
 * 覆盖状态来自真实工具目录与实际搜索事件,不是模型自述。
 * - 没工具 → no-tools,不能算覆盖;
 * - 搜到 0 条 → searched(零结果),不能算有效来源;
 * - 部分引擎失败/零结果 → partial;
 * - 适用但未搜索且有预算 → available-unsearched → gap。
 */

export const COVERAGE_STATUS = {
  UNEVALUATED: 'unevaluated',
  NOT_APPLICABLE: 'not-applicable',
  AVAILABLE_UNSEARCHED: 'available-unsearched',
  SEARCHING: 'searching',
  SEARCHED: 'searched',
  PARTIAL: 'partial',
  FAILED: 'failed',
  NO_TOOLS: 'no-tools',
  BUDGET_EXHAUSTED: 'budget-exhausted',
}

function lower(v) { return String(v == null ? '' : v).toLowerCase() }

const CATEGORY_ALIASES = {
  '官方资料': 'web_general', '官方资料/作品资料': 'web_general', '作品资料': 'web_general',
  '插画/创作社区': 'image_community', '插画社区': 'image_community', '创作社区': 'image_community',
  '通用图片搜索': 'image_general', '图片搜索': 'image_general',
  '通用网页搜索': 'web_general', '网页搜索': 'web_general',
  '开放授权/馆藏': 'open_archive', '开放授权': 'open_archive', '馆藏': 'open_archive',
  '授权图库 api': 'stock_api', '授权图库': 'stock_api', '图库api': 'stock_api',
  '授权图库api': 'stock_api', 'stock api': 'stock_api', 'stock_api': 'stock_api', '图库 API': 'stock_api',
  '自建聚合搜索': 'self_hosted',
}

export function canonicalCategory(id) {
  const key = String(id == null ? '' : id).trim()
  const compact = key.toLowerCase().replace(/\s+/g, '')
  return CATEGORY_ALIASES[key] || CATEGORY_ALIASES[key.toLowerCase()] || CATEGORY_ALIASES[compact] || key
}

export function inferApplicability(categoryId, intent) {
  const it = intent || {}
  const text = lower([it.mediaType, ...(it.styles || []), ...(it.keywords || []), ...(it.notes || [])].join(' '))
  const illustration = /(illustration|anime|manga|fanart|fan art|插画|动漫|动画|同人|二次元|绘画)/.test(text)
  const photo = /(photo|photography|wallpaper|wildlife|nature|animal|landscape|摄影|照片|壁纸|动物|风景|人物)/.test(text)
  switch (categoryId) {
    case 'web_general': return { applicable: true, reason: '所有需求都需要网页来源发现' }
    case 'image_general': return { applicable: true, reason: '图片搜索是主要候选来源' }
    case 'image_community': return illustration ? { applicable: true, reason: '插画/动漫类需求适合创作社区' } : { applicable: false, reason: '非插画/动漫类需求,创作社区优先级低' }
    case 'open_archive': return photo || !illustration ? { applicable: true, reason: '照片/自然/公共主题适合开放馆藏' } : { applicable: false, reason: '插画类需求,开放馆藏优先级低' }
    case 'stock_api': return photo ? { applicable: true, reason: '照片类需求适合授权图库' } : { applicable: false, reason: '非照片类需求,授权图库优先级低' }
    case 'self_hosted': return { applicable: true, reason: '自建聚合搜索可补充通用来源' }
    default: return { applicable: false, reason: '未评估' }
  }
}

export function createCoverage(catalog, intent) {
  const dirs = []
  for (const c of (catalog && catalog.categories) || []) {
    const app = inferApplicability(c.id, intent)
    dirs.push({
      id: c.id, label: c.label, applicable: app.applicable, applicableReason: app.reason,
      hasTools: !!c.hasTools, providers: (c.availableProviders || []).slice(),
      unavailable: (c.unavailableProviders || []).slice(),
      status: !app.applicable ? COVERAGE_STATUS.NOT_APPLICABLE : (c.hasTools ? COVERAGE_STATUS.AVAILABLE_UNSEARCHED : COVERAGE_STATUS.NO_TOOLS),
      queries: [], providersUsed: [], searchStarts: 0, searchOk: 0, searchFailed: 0,
      rawResults: 0, newCandidates: 0, duplicates: 0, inspects: 0, accepted: 0, rejected: 0,
      zeroResultSearches: 0, errors: [], reason: app.reason,
    })
  }
  return { catalog: catalog || null, directions: dirs, providerStats: {}, guardRounds: 0, budgetLimited: [] }
}

function ensureDirection(state, categoryId, label) {
  categoryId = canonicalCategory(categoryId)
  let d = state.directions.find((x) => x.id === categoryId)
  if (d) return d
  const cat = state.catalog && state.catalog.categories && state.catalog.categories.find((c) => c.id === categoryId)
  const hasTools = cat ? !!cat.hasTools : true
  d = {
    id: categoryId, label: label || (cat && cat.label) || categoryId, applicable: true, applicableReason: 'AI 覆盖计划指定',
    hasTools, providers: (cat && cat.availableProviders) || [], unavailable: (cat && cat.unavailableProviders) || [],
    status: hasTools ? COVERAGE_STATUS.AVAILABLE_UNSEARCHED : COVERAGE_STATUS.NO_TOOLS,
    queries: [], providersUsed: [], searchStarts: 0, searchOk: 0, searchFailed: 0,
    rawResults: 0, newCandidates: 0, duplicates: 0, inspects: 0, accepted: 0, rejected: 0,
    zeroResultSearches: 0, errors: [], reason: '',
  }
  state.directions.push(d)
  return d
}

/** 合并 AI 的覆盖计划;只影响"是否适用/原因/目标工具",不影响真实执行统计 */
export function applyCoveragePlan(state, plan) {
  if (!Array.isArray(plan)) return
  for (const item of plan.slice(0, 20)) {
    if (!item) continue
    const rawCategory = String(item.category || item.id || '').slice(0, 60)
    if (!rawCategory) continue
    let categoryId = canonicalCategory(rawCategory)
    if (!state.directions.some((x) => x.id === categoryId)) {
      const byLabel = state.directions.find((x) => x.label === item.label)
      if (byLabel) categoryId = byLabel.id
    }
    const d = ensureDirection(state, categoryId, item.label)
    if (item.applicable === false && d.searchStarts === 0) {
      d.applicable = false
      d.status = COVERAGE_STATUS.NOT_APPLICABLE
      d.reason = String(item.reason || 'AI 判断不适用').slice(0, 300)
      continue
    }
    d.applicable = true
    if (item.reason) d.reason = String(item.reason).slice(0, 300)
    if (Array.isArray(item.providers) && item.providers.length) {
      d.providers = Array.from(new Set(item.providers.map(String))).slice(0, 30)
      const catalog = state.catalog && state.catalog.byId
      d.hasTools = d.providers.some((p) => !catalog || (catalog[p] && catalog[p].available))
      if (d.hasTools && d.status === COVERAGE_STATUS.NO_TOOLS) d.status = COVERAGE_STATUS.AVAILABLE_UNSEARCHED
    }
    if (Array.isArray(item.queries)) d.plannedQueries = item.queries.map((q) => String(q).slice(0, 300)).slice(0, 10)
  }
}

export function applyFinishCoverage(state, coverage) {
  if (!coverage || typeof coverage !== 'object') return
  for (const item of (coverage.notApplicable || []).slice(0, 20)) {
    const d = ensureDirection(state, String(item.category || item.id || ''), item.label)
    if (d.searchStarts > 0) continue
    d.applicable = false
    d.status = COVERAGE_STATUS.NOT_APPLICABLE
    d.reason = String(item.reason || 'AI 说明不适用').slice(0, 300)
  }
  for (const item of (coverage.noTools || []).slice(0, 20)) {
    const d = ensureDirection(state, String(item.category || item.id || ''), item.label)
    d.hasTools = false
    d.status = COVERAGE_STATUS.NO_TOOLS
    d.reason = String(item.reason || '没有可用工具').slice(0, 300)
  }
  for (const item of (coverage.budgetLimited || []).slice(0, 20)) {
    const d = ensureDirection(state, String(item.category || item.id || ''), item.label)
    d.budgetLimited = true
    d.reason = String(item.reason || '预算不足').slice(0, 300)
    if (d.searchStarts > 0) {
      // 已真实搜索、只是没搜完:保留覆盖事实,记为 partial,不能改写成"未执行"。
      if (d.status === COVERAGE_STATUS.SEARCHED) d.status = COVERAGE_STATUS.PARTIAL
    } else {
      d.status = COVERAGE_STATUS.BUDGET_EXHAUSTED
    }
    if (!state.budgetLimited.includes(d.id)) state.budgetLimited.push(d.id)
  }
}

export function recordSearchStart(state, engine, mode, query, round) {
  const tool = state.catalog && state.catalog.byId && state.catalog.byId[engine]
  const d = ensureDirection(state, (tool && tool.category) || (mode === 'web' ? 'web_general' : 'image_general'), tool && tool.group)
  d.searchStarts += 1
  if (/^web_general|image_general|image_community|open_archive|stock_api|self_hosted/.test(d.id) && d.status === COVERAGE_STATUS.AVAILABLE_UNSEARCHED) d.status = COVERAGE_STATUS.SEARCHING
  if (!d.queries.some((q) => q.query === query && q.engine === engine)) d.queries.push({ query, engine, mode, round, at: new Date().toISOString() })
  if (!d.providersUsed.includes(engine)) d.providersUsed.push(engine)
  const ps = state.providerStats[engine] || (state.providerStats[engine] = { id: engine, name: (tool && tool.name) || engine, mode, category: d.id, queries: 0, ok: 0, failed: 0, rawResults: 0, newCandidates: 0, duplicates: 0, errors: [] })
  ps.queries += 1
  return { direction: d, provider: ps }
}

export function recordSearchEnd(state, engine, mode, result) {
  const tool = state.catalog && state.catalog.byId && state.catalog.byId[engine]
  const d = ensureDirection(state, (tool && tool.category) || (mode === 'web' ? 'web_general' : 'image_general'), tool && tool.group)
  const ps = state.providerStats[engine] || (state.providerStats[engine] = { id: engine, name: engine, mode, category: d.id, queries: 0, ok: 0, failed: 0, rawResults: 0, newCandidates: 0, duplicates: 0, errors: [] })
  const ok = !!(result && result.ok)
  if (ok) {
    d.searchOk += 1
    ps.ok += 1
    const raw = Number(result.rawResults || 0)
    const added = Number(result.newCandidates || 0)
    d.rawResults += raw
    d.newCandidates += added
    d.duplicates += Number(result.duplicates || 0)
    ps.rawResults += raw
    ps.newCandidates += added
    ps.duplicates += Number(result.duplicates || 0)
    if (!raw) d.zeroResultSearches += 1
  } else {
    d.searchFailed += 1
    ps.failed += 1
    const msg = String((result && (result.error || result.timeout)) || '搜索失败').slice(0, 300)
    d.errors.push({ engine, error: msg })
    ps.errors.push({ engine, error: msg })
  }
  if (d.searchFailed && !d.searchOk) d.status = COVERAGE_STATUS.FAILED
  else if (d.searchFailed) d.status = COVERAGE_STATUS.PARTIAL
  else if (d.searchOk) d.status = COVERAGE_STATUS.SEARCHED
  else d.status = COVERAGE_STATUS.AVAILABLE_UNSEARCHED
  return { direction: d, provider: ps }
}

export function recordInspect(state, candidate, ok) {
  const seen = new Set()
  for (const src of (candidate && candidate.sources) || []) {
    const tool = state.catalog && state.catalog.byId && state.catalog.byId[src.engine]
    const d = ensureDirection(state, (tool && tool.category) || (src.mode === 'web' ? 'web_general' : 'image_general'), tool && tool.group)
    if (seen.has(d.id)) continue
    seen.add(d.id)
    d.inspects += 1
  }
}

export function recordFinalStatus(state, candidate) {
  const final = candidate.finalStatus || candidate.status
  const seen = new Set()
  for (const src of (candidate.sources) || []) {
    const tool = state.catalog && state.catalog.byId && state.catalog.byId[src.engine]
    const d = ensureDirection(state, (tool && tool.category) || (src.mode === 'web' ? 'web_general' : 'image_general'), tool && tool.group)
    if (seen.has(d.id)) continue
    seen.add(d.id)
    if (final === 'accept') d.accepted += 1
    else if (final === 'reject') d.rejected += 1
  }
}

export function markBudgetExhausted(state, reason) {
  for (const d of state.directions) {
    if (d.applicable && d.hasTools && [COVERAGE_STATUS.AVAILABLE_UNSEARCHED, COVERAGE_STATUS.UNEVALUATED, COVERAGE_STATUS.SEARCHING].includes(d.status)) {
      d.status = COVERAGE_STATUS.BUDGET_EXHAUSTED
      d.reason = String(reason || '搜索/Token 预算不足').slice(0, 300)
      if (!state.budgetLimited.includes(d.id)) state.budgetLimited.push(d.id)
    }
  }
}

function domainStatsFromCandidates(candidates) {
  const map = new Map()
  for (const c of candidates || []) {
    const d = c.domain || ''
    if (!d) continue
    const x = map.get(d) || { domain: d, candidates: 0, accepted: 0, pending: 0, rejected: 0, engines: [] }
    x.candidates += 1
    const st = c.finalStatus || c.status
    if (st === 'accept') x.accepted += 1
    else if (st === 'reject') x.rejected += 1
    else x.pending += 1
    for (const s of (c.sources || [])) if (!x.engines.includes(s.engine)) x.engines.push(s.engine)
    map.set(d, x)
  }
  return Array.from(map.values()).sort((a, b) => b.candidates - a.candidates || b.accepted - a.accepted)
}

export function coverageReport(state, opts) {
  const o = opts || {}
  const dirs = state.directions.map((d) => Object.assign({}, d, {
    statusLabel: statusLabel(d.status),
    isGap: !!(d.applicable && d.hasTools && [COVERAGE_STATUS.AVAILABLE_UNSEARCHED, COVERAGE_STATUS.UNEVALUATED, COVERAGE_STATUS.SEARCHING].includes(d.status)),
  }))
  const gaps = dirs.filter((d) => d.isGap)
  const searched = dirs.filter((d) => d.status === COVERAGE_STATUS.SEARCHED)
  const partial = dirs.filter((d) => d.status === COVERAGE_STATUS.PARTIAL)
  const failed = dirs.filter((d) => d.status === COVERAGE_STATUS.FAILED)
  const noTools = dirs.filter((d) => d.status === COVERAGE_STATUS.NO_TOOLS)
  const budget = dirs.filter((d) => d.status === COVERAGE_STATUS.BUDGET_EXHAUSTED)
  const notApplicable = dirs.filter((d) => d.status === COVERAGE_STATUS.NOT_APPLICABLE)
  const applicable = dirs.filter((d) => d.applicable)
  const applicableWithTools = dirs.filter((d) => d.applicable && d.hasTools)
  return {
    generatedAt: new Date().toISOString(),
    totals: {
      planned: dirs.length,
      applicable: applicable.length,
      applicableWithTools: applicableWithTools.length,
      searched: searched.length,
      partial: partial.length,
      unsearched: gaps.length,
      noTools: noTools.length,
      failed: failed.length,
      budgetExhausted: budget.length,
      notApplicable: notApplicable.length,
      providersAvailable: Object.keys(state.providerStats).length,
      queries: Object.values(state.providerStats).reduce((n, p) => n + p.queries, 0),
    },
    coverageRate: applicableWithTools.length ? +(((searched.length + partial.length) / applicableWithTools.length).toFixed(3)) : null,
    directions: dirs,
    gaps: gaps.map((g) => ({ id: g.id, label: g.label, status: g.status, providers: g.providers, reason: g.reason })),
    providers: Object.values(state.providerStats),
    domains: domainStatsFromCandidates(o.candidates),
    budget: o.budget || null,
    guardRounds: state.guardRounds,
    budgetLimited: state.budgetLimited.slice(),
    searchedDirectionIds: searched.concat(partial).map((d) => d.id),
    unsearchedDirectionIds: gaps.map((d) => d.id),
  }
}

/** 兼容旧任务/旧 AI 计划:按 canonical id 合并重复方向,并重算展示统计 */
export function normalizeCoverage(cov) {
  if (!cov || !Array.isArray(cov.directions)) return cov
  const map = new Map()
  for (const d of cov.directions) {
    const id = canonicalCategory(d.id)
    if (!map.has(id)) {
      map.set(id, Object.assign({}, d, { id }))
      continue
    }
    const a = map.get(id)
    a.applicable = !!(a.applicable && d.applicable)
    a.hasTools = !!(a.hasTools || d.hasTools)
    a.providers = Array.from(new Set([...(a.providers || []), ...(d.providers || [])]))
    a.providersUsed = Array.from(new Set([...(a.providersUsed || []), ...(d.providersUsed || [])]))
    a.queries = [...(a.queries || []), ...(d.queries || [])]
    a.errors = [...(a.errors || []), ...(d.errors || [])]
    for (const k of ['searchStarts', 'searchOk', 'searchFailed', 'rawResults', 'newCandidates', 'duplicates', 'inspects', 'accepted', 'rejected', 'zeroResultSearches']) a[k] = (a[k] || 0) + (d[k] || 0)
    if (!a.reason && d.reason) a.reason = d.reason
    if (d.status === COVERAGE_STATUS.SEARCHED || d.status === COVERAGE_STATUS.PARTIAL) a.status = d.status
  }
  const dirs = Array.from(map.values()).map((d) => {
    if (!d.applicable) d.status = COVERAGE_STATUS.NOT_APPLICABLE
    else if (!d.hasTools) d.status = COVERAGE_STATUS.NO_TOOLS
    d.statusLabel = statusLabel(d.status)
    d.isGap = !!(d.applicable && d.hasTools && [COVERAGE_STATUS.AVAILABLE_UNSEARCHED, COVERAGE_STATUS.UNEVALUATED, COVERAGE_STATUS.SEARCHING].includes(d.status))
    return d
  })
  const searched = dirs.filter((d) => d.status === COVERAGE_STATUS.SEARCHED)
  const partial = dirs.filter((d) => d.status === COVERAGE_STATUS.PARTIAL)
  const applicable = dirs.filter((d) => d.applicable)
  const applicableWithTools = dirs.filter((d) => d.applicable && d.hasTools)
  const gaps = dirs.filter((d) => d.isGap)
  return Object.assign({}, cov, {
    directions: dirs,
    gaps: gaps.map((g) => ({ id: g.id, label: g.label, status: g.status, providers: g.providers, reason: g.reason })),
    totals: Object.assign({}, cov.totals, {
      planned: dirs.length,
      applicable: applicable.length,
      applicableWithTools: applicableWithTools.length,
      searched: searched.length,
      partial: partial.length,
      unsearched: gaps.length,
      noTools: dirs.filter((d) => d.status === COVERAGE_STATUS.NO_TOOLS).length,
      notApplicable: dirs.filter((d) => d.status === COVERAGE_STATUS.NOT_APPLICABLE).length,
      budgetExhausted: dirs.filter((d) => d.status === COVERAGE_STATUS.BUDGET_EXHAUSTED).length,
    }),
    coverageRate: applicableWithTools.length ? +(((searched.length + partial.length) / applicableWithTools.length).toFixed(3)) : null,
  })
}

export function statusLabel(status) {
  return {
    'unevaluated': '未评估', 'not-applicable': '不适用', 'available-unsearched': '有工具未搜索',
    'searching': '搜索中', 'searched': '已搜索', 'partial': '部分覆盖', 'failed': '搜索失败',
    'no-tools': '没有可用工具', 'budget-exhausted': '预算不足',
  }[status] || status
}
