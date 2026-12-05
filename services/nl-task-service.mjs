import { IntentService } from '../ai/intent.mjs'
import { expandQueries, buildMatchTerms } from '../ai/expand.mjs'
import { rerankCandidates, applyRerank } from '../ai/rerank.mjs'
import { runSearchAgent, AGENT_DEFAULTS, PROMPT_VERSION, PROMPT_HASH } from '../ai/search-agent.mjs'
import { AIRunStore } from '../storage/ai-runs.mjs'
import { webSearchOne, webProviderIds } from '../search/web-search.mjs'
import { buildToolCatalog } from '../search/tool-catalog.mjs'
import { normalizeCoverage } from '../ai/coverage.mjs'
import { searchOne, ENGINES } from '../engines.mjs'
import { parseHtml } from '../core/parser.mjs'
import { findSources } from '../discovery/source-finder.mjs'
import { DiscoveryStore } from '../storage/discoveries.mjs'
import { normalizeUrl, hostOf } from '../core/url-utils.mjs'
import { TASK_STAGE, STAGE_STATUS, stageLabel } from './task-stages.mjs'

/**
 * 自然语言任务编排(3.4)
 *
 * 生命周期:
 *   创建任务(立即) → 需求解析 → AI 搜索规划/执行/检查/审核 → 建配置 → 爬虫 → 提取 → 筛选 → 下载。
 * AI 搜索在后台执行,HTTP 创建接口只负责:校验请求 → 建任务 → 建 AI Run → 启动后台流水线 → 立即返回 Task ID。
 */

function clamp(n, lo, hi, def) {
  const v = Number(n)
  if (!Number.isFinite(v)) return def
  return Math.max(lo, Math.min(hi, v))
}

export function normalizeDomainScore(raw) {
  return +Math.max(0.2, Math.min(1, 0.35 + Number(raw || 0) / 12)).toFixed(3)
}

export function buildCrawlConfig(intent, discovery, overrides) {
  const o = overrides || {}
  const seeds = (discovery.seeds || []).map((s) => s.url).filter(Boolean)
  const domains = Array.from(new Set((discovery.seeds || []).map((s) => s.domain || hostOf(s.url)).filter(Boolean)))
  const domainScores = {}
  const admitted = discovery.accepted || discovery.sources || []
  for (const s of admitted) {
    const d = s.domain
    const score = Math.max(domainScores[d] || 0, Number(s.relevance != null ? s.relevance * 0.9 : s.score) || 0)
    domainScores[d] = normalizeDomainScore(score)
  }

  const target = clamp(intent.maxImages, 1, 500, 40)
  const maxCandidates = clamp(o.maxCandidates || target * 10, 40, 5000, 400)
  const STREAM = /(^|\.)(flickr\.com|pinterest\.[a-z.]+|500px\.com|behance\.net|deviantart\.com|tumblr\.com|weheartit\.com)$/i
  const noRecurseDomains = Array.from(new Set(domains.filter((d) => STREAM.test(d))))
  return {
    seedUrls: seeds,
    allowedDomains: Array.isArray(o.allowedDomains) && o.allowedDomains.length ? o.allowedDomains : domains,
    allowSubdomains: true,
    maxDepth: clamp(o.maxDepth, 0, 5, 2),
    maxPages: clamp(o.maxPages, 5, 500, Math.min(200, 20 + target * 6)),
    maxImages: maxCandidates,
    maxCandidates,
    concurrency: clamp(o.concurrency, 1, 8, 4),
    perDomainConcurrency: 2,
    minIntervalMs: clamp(o.minIntervalMs, 0, 10000, 600),
    maxRetries: 2,
    pageTimeoutMs: 20000,
    respectRobots: true,
    autoDownload: o.autoDownload !== false,
    useSitemap: false,
    useProxy: !!o.useProxy,
    useBrowserFallback: o.useBrowserFallback !== false,
    maxBrowserRenders: clamp(o.maxBrowserRenders, 0, 200, 20),
    browserWaitMs: clamp(o.browserWaitMs, 500, 20000, 2500),
    domainFailureLimit: clamp(o.domainFailureLimit, 1, 10, 3),
    noRecurseDomains,
    keepFiltered: !!o.keepFiltered,
    pageRelevanceThreshold: clamp(o.pageRelevanceThreshold == null ? 0.12 : o.pageRelevanceThreshold, 0, 1, 0.12),
    minWidth: clamp(o.minWidth != null ? o.minWidth : intent.minWidth, 0, 8000, 0),
    minHeight: clamp(o.minHeight != null ? o.minHeight : intent.minHeight, 0, 8000, 0),
    formats: Array.isArray(o.formats) ? o.formats : (intent.formats || []),
    noAnimated: !!o.noAnimated,
    domainScores,
    downloadLimit: target,
    relevanceThreshold: clamp(o.relevanceThreshold != null ? o.relevanceThreshold : intent.relevanceThreshold, 0, 1, 0.35),
    pendingSources: !seeds.length || !!o.pendingSources,
    intent: intent,
  }
}

function reasonLabel(reason) {
  const map = {
    'user-disabled-ai': '用户关闭了 AI',
    'user-disabled-agent': '用户选择了规则搜索',
    'ai-not-configured': '未配置 AI Provider',
    'ai-no-enabled-provider': '没有启用的 AI Provider',
    'ai-error': 'AI 请求失败',
    timeout: 'AI 响应超时',
    'invalid-json': 'AI 输出不是合法 Action',
  }
  return map[reason] || reason || '未知原因'
}

export class NLTaskService {
  constructor(opts) {
    const o = opts || {}
    this.tasks = o.tasks
    this.db = o.db
    this.events = o.events || null
    this.providers = o.providers || null
    this.discoveries = o.discoveries || new DiscoveryStore(o.db)
    this.aiRuns = o.aiRuns || new AIRunStore(o.db)
    this.agentRunner = o.agentRunner || runSearchAgent
    this.agentTools = o.agentTools || null
    this.intentService = o.intentService || new IntentService({ providers: o.providers, events: o.events })
    this.ctxProvider = o.ctxProvider || (() => ({}))
    this.searchFn = o.searchFn || null
    this.enginesProvider = o.enginesProvider || (() => ['bing', 'wikimedia', 'openverse'])
    this.taskDefaults = o.taskDefaults || (() => ({}))
    this.finder = o.finder || findSources
    this.downloadLimit = o.downloadLimit || 60
    this.controls = new Map()
    this.workers = new Map()
    this.lastFailure = new Map()
  }

  _emit(type, data, opts) {
    if (this.events) this.events.publish(type, data, opts)
  }

  _stage(taskId, stage, message, extra) {
    try {
      return this.tasks.setStage(taskId, stage, Object.assign({ message: message || stageLabel(stage) }, extra || {}))
    } catch { return null }
  }

  _aiSummary() {
    const st = this.providers ? this.providers.status() : { configured: false, mode: 'none', defaultProvider: null }
    return {
      configured: !!st.configured,
      mode: st.mode || 'none',
      defaultProvider: st.defaultProvider || null,
      agentAvailable: !!(st.defaultProvider && st.defaultProvider.enabled !== false),
      reason: st.configured ? (st.defaultProvider ? 'ready' : 'ai-no-enabled-provider') : 'ai-not-configured',
    }
  }

  /** 生产路径与测试路径共用:只依赖 provider 是否真的可用,绝不由旧 searchFn 是否存在决定 */
  _agentDecision(opts) {
    const o = opts || {}
    if (o.agent === false) return { enabled: false, reason: 'user-disabled-agent', provider: null }
    if (o.useAI === false) return { enabled: false, reason: 'user-disabled-ai', provider: null }
    if (!this.providers) return { enabled: false, reason: 'ai-not-configured', provider: null }
    let st
    try { st = this.providers.status() } catch { st = null }
    if (!st || !st.configured) return { enabled: false, reason: 'ai-not-configured', provider: null }
    if (!st.defaultProvider) return { enabled: false, reason: 'ai-no-enabled-provider', provider: null }
    return { enabled: true, reason: 'ready', provider: st.defaultProvider }
  }

  _makeControl(taskId) {
    const c = {
      taskId,
      paused: false,
      cancelled: false,
      waiters: new Set(),
      isPaused() { return this.paused },
      isCancelled() { return this.cancelled },
      pause() { this.paused = true },
      resume() { this.paused = false; for (const w of [...this.waiters]) { try { w() } catch { /* ignore */ } } this.waiters.clear() },
      cancel() { this.cancelled = true; this.paused = false; this.resume() },
      waitIfPaused() {
        if (!this.paused || this.cancelled) return Promise.resolve()
        return new Promise((resolve) => this.waiters.add(resolve))
      },
    }
    return c
  }

  hasControl(id) { return this.controls.has(String(id)) }
  isWorking(id) { return this.workers.has(String(id)) }

  /** 只解析,不创建任务(用于前端预览) */
  async parse(prompt, opts) {
    const o = opts || {}
    const { intent, meta } = await this.intentService.parse(prompt, {
      useAI: o.useAI !== false, taskId: o.taskId || null, runId: o.runId || null, stage: o.stage || 'intent',
    })
    const queryList = expandQueries(intent, { maxQueries: o.maxQueries || 5, rawPrompt: prompt })
    Object.assign(intent, buildMatchTerms(intent))
    return { intent, queries: queryList, meta, aiAvailable: this.intentService.aiAvailable }
  }

  _applyOverrides(input, ov) {
    const intent = Object.assign({}, input)
    if (!ov || typeof ov !== 'object') return intent
    if (ov.subject) intent.subject = String(ov.subject).slice(0, 80)
    if (Array.isArray(ov.keywords)) intent.keywords = ov.keywords.map((x) => String(x).slice(0, 40)).filter(Boolean).slice(0, 10)
    if (Array.isArray(ov.exclude)) intent.exclude = ov.exclude.map((x) => String(x).slice(0, 40)).filter(Boolean).slice(0, 12)
    if (ov.minWidth != null) intent.minWidth = clamp(ov.minWidth, 0, 8000, intent.minWidth)
    if (ov.minHeight != null) intent.minHeight = clamp(ov.minHeight, 0, 8000, intent.minHeight)
    if (Array.isArray(ov.formats)) intent.formats = ov.formats.map((f) => String(f).toUpperCase()).slice(0, 6)
    if (ov.relevanceThreshold != null) intent.relevanceThreshold = clamp(ov.relevanceThreshold, 0, 1, intent.relevanceThreshold)
    if (ov.styles && Array.isArray(ov.styles)) intent.styles = ov.styles.map((x) => String(x).slice(0, 30)).slice(0, 8)
    if (ov.mediaType) intent.mediaType = ['photo', 'illustration', 'wallpaper', 'icon', 'screenshot', 'any'].includes(ov.mediaType) ? ov.mediaType : intent.mediaType
    Object.assign(intent, buildMatchTerms(intent))
    return intent
  }

  /**
   * 立即创建任务并关联 AI Run。不做任何网络搜索。
   * 返回 {task, intent, conditions, queries, decision, runId, ctx, base}
   */
  async _createTask(opts) {
    const o = opts || {}
    const prompt = String(o.prompt || '').trim()
    if (!prompt) throw Object.assign(new Error('请描述你想要的图片'), { statusCode: 400 })
    if (prompt.length > 2000) throw Object.assign(new Error('需求描述过长(最多 2000 字)'), { statusCode: 400 })
    const overrides = o.overrides || o.config || {}

    // 创建时只用规则解析,保证接口快速返回;AI 解析在后台流水线里做
    const base = await this.parse(prompt, { useAI: false })
    let intent = this._applyOverrides(base.intent, overrides.intent)
    if (overrides.maxImages) intent.maxImages = clamp(overrides.maxImages, 1, 500, intent.maxImages)
    const conditions = {
      original: prompt.slice(0, 2000),
      ai: base.intent,
      manual: overrides.intent || null,
      effective: intent,
      priority: 'manual > ai > default',
    }
    const queries = expandQueries(intent, { maxQueries: overrides.maxQueries || 6, rawPrompt: prompt })
    const decision = this._agentDecision(o)
    const config = buildCrawlConfig(intent, { seeds: [], accepted: [] }, Object.assign({}, this.taskDefaults(), overrides))
    config.conditions = conditions
    config.queries = queries
    config.pendingSources = true
    config.agent = {
      enabled: decision.enabled, requested: o.agent !== false && o.useAI !== false,
      reason: decision.reason, provider: decision.provider || null, status: decision.enabled ? 'pending' : 'skipped',
    }
    config.fallbackReason = decision.enabled ? null : decision.reason

    const task = this.tasks.createTask({
      name: '智能采集:' + (intent.subject || prompt.slice(0, 18)),
      mode: 'auto', config, prompt: prompt.slice(0, 2000),
      intent: Object.assign({}, intent, { relevanceThreshold: config.relevanceThreshold }),
    })

    let runId = null
    if (decision.enabled) {
      try {
        runId = this.aiRuns.create({
          taskId: task.id, mode: 'agent', providerId: decision.provider && decision.provider.id,
          model: decision.provider && decision.provider.model, promptVersion: PROMPT_VERSION, promptHash: PROMPT_HASH,
        })
        this.tasks.update(task.id, { runId })
      } catch { runId = null }
    }
    this.controls.set(task.id, this._makeControl(task.id))
    // 任务从创建起就是"正在执行":AI 搜索阶段同样有正式 Task ID 与生命周期
    this._stage(task.id, TASK_STAGE.INTAKE, '任务已创建,开始解析需求', { stageStatus: STAGE_STATUS.RUNNING, status: 'RUNNING' })
    this._emit('nl:task-created', {
      taskId: task.id, intent, source: base.meta.source, runId,
      agent: { enabled: decision.enabled, reason: decision.reason, provider: decision.provider || null },
      message: '任务已创建' + (decision.enabled ? ',AI 搜索代理已就绪' : ',AI 未启用:' + reasonLabel(decision.reason)),
    })
    const fresh = this.tasks.getTask(task.id)
    return { task: fresh, intent, conditions, queries, decision, runId, ctx: this.ctxProvider(), base, overrides }
  }

  /** 同步创建(兼容旧调用/测试):等待搜索与任务启动完成后返回完整结果 */
  async create(opts) {
    const prep = await this._createTask(opts)
    const out = await this._runPipeline(prep.task.id, Object.assign({}, opts, { _prep: prep }))
    // 旧同步调用方依赖"没有来源即失败"的契约;异步接口改为返回 task + stage,不抛错
    if (out && !out.cancelled && out.outcome && (out.outcome === TASK_STAGE.NO_SOURCES || out.outcome === TASK_STAGE.REVIEW)) {
      const f = out.failure || {}
      const err = Object.assign(new Error(f.message || '没有发现可用来源'), { statusCode: 422, code: f.code || 'NO_SOURCES' })
      err.details = Object.assign({ failure: f }, out.discovery || {})
      throw err
    }
    return out
  }

  /**
   * 异步创建(HTTP 接口使用):立即返回 Task ID,搜索/爬虫在后台运行。
   */
  async createAsync(opts) {
    const prep = await this._createTask(opts)
    const taskId = prep.task.id
    const promise = this._runPipeline(taskId, Object.assign({}, opts, { _prep: prep }))
      .catch((err) => this._onBackgroundError(taskId, err))
      .finally(() => {
        this.workers.delete(taskId)
        const c = this.controls.get(taskId)
        if (c && !c.paused) this.controls.delete(taskId)
      })
    this.workers.set(taskId, promise)
    const task = this.tasks.getTask(taskId)
    return {
      async: true,
      task,
      taskId,
      runId: prep.runId,
      stage: task.stage,
      stageLabel: stageLabel(task.stage),
      status: task.status,
      ai: Object.assign(this._aiSummary(), {
        agentEnabled: prep.decision.enabled, agentReason: prep.decision.reason,
        provider: prep.decision.provider,
      }),
      intent: prep.intent,
      conditions: prep.conditions,
      queries: prep.queries,
      message: '任务已创建,AI 搜索与采集在后台执行',
    }
  }

  _agentBudgets(raw) {
    const o = raw && typeof raw === 'object' ? raw : {}
    const num = (v, min, max, def) => {
      const n = Number(v)
      if (!Number.isFinite(n)) return def
      return Math.max(min, Math.min(max, n))
    }
    return {
      maxRounds: num(o.maxRounds, 1, 8, AGENT_DEFAULTS.maxRounds),
      maxSearches: num(o.maxSearches, 1, 40, AGENT_DEFAULTS.maxSearches),
      maxInspects: num(o.maxInspects, 2, 20, AGENT_DEFAULTS.maxInspects),
      maxQueriesPerRound: num(o.maxQueriesPerRound, 1, 6, AGENT_DEFAULTS.maxQueriesPerRound),
      perSearch: num(o.perSearch, 3, 20, AGENT_DEFAULTS.perSearch),
      tokenBudget: num(o.tokenBudget, 5000, 500000, AGENT_DEFAULTS.tokenBudget),
      timeoutMs: num(o.timeoutMs, 30000, 600000, AGENT_DEFAULTS.timeoutMs),
      allowInspect: o.allowInspect !== false,
    }
  }

  _agentTools(ctx) {
    const self = this
    const imageEngines = this.enginesProvider().filter((id) => !!ENGINES[id])
    const catalog = buildToolCatalog({ engineIds: imageEngines, ctx: ctx || {}, webIds: webProviderIds() })
    return {
      engines: { web: catalog.availableWeb, image: catalog.availableImage },
      catalog,
      search: async (mode, engine, query, limit) => {
        if (mode === 'web') return webSearchOne(engine, query, limit, ctx)
        return searchOne(engine, query, limit, ctx)
      },
      inspect: async (url) => {
        try {
          if (self.tasks && self.tasks.robots) {
            const verdict = await self.tasks.robots.check(url)
            if (!verdict.allowed) return { ok: false, error: 'robots 限制: ' + String(verdict.reason || '').slice(0, 120), httpStatus: 403 }
          }
          const res = await self.tasks.fetcher.fetch(url, {
            timeoutMs: 15000, maxBytes: 2 * 1024 * 1024, retries: 1,
            proxy: ctx.proxy || null, viaProxy: !!(ctx.proxy && ctx.useProxy),
          })
          if (!res.ok) return { ok: false, error: 'HTTP ' + res.status, httpStatus: res.status }
          const parsed = parseHtml(res.text, res.finalUrl)
          return {
            ok: true, httpStatus: res.status || 200,
            title: parsed.title, description: parsed.description || '',
            h1: String(parsed.h1 || '').slice(0, 300),
            text: String(parsed.text || '').slice(0, 2000),
            mainText: String(parsed.mainText || '').slice(0, 2000),
            images: (parsed.images || []).length, links: (parsed.links || []).length,
            tags: Array.isArray(parsed.tags) ? parsed.tags : [],
            imageAlts: (parsed.images || []).map((i) => String(i.alt || '')).filter(Boolean).slice(0, 30),
          }
        } catch (err) { return { ok: false, error: String(err.message || err).slice(0, 160) } }
      },
    }
  }

  /** 主流水线:可在同步/后台两种模式运行 */
  async _runPipeline(taskId, opts) {
    const o = opts || {}
    const prep = o._prep || null
    const task0 = this.tasks.getTask(taskId)
    if (!task0) throw Object.assign(new Error('任务不存在'), { statusCode: 404 })
    const prompt = String(o.prompt || task0.prompt || '').trim()
    const overrides = Object.assign({}, o.overrides || (prep && prep.overrides) || {})
    const ctx = this.ctxProvider()
    const control = this.controls.get(taskId) || this._makeControl(taskId)
    this.controls.set(taskId, control)
    const agentBudgets = this._agentBudgets(o.agent || overrides.agent)
    let runId = (prep && prep.runId) || task0.runId || null
    if (o.freshRun) runId = null

    let agentInfo = { enabled: false, requested: o.agent !== false && o.useAI !== false, reason: 'pending', runId: null, provider: null }
    let discovery = null
    let rerank = { applied: false }
    let meta = (prep && prep.base && prep.base.meta) || { source: 'rules' }
    let intent = (prep && prep.intent) || null
    let conditions = (prep && prep.conditions) || null
    let execQueries = (prep && prep.queries) || []

    try {
      /* ---------- 1. 需求解析(最终条件) ---------- */
      this._stage(taskId, TASK_STAGE.INTENT, '解析需求与最终条件')
      if (!(o.useAI === false && prep)) {
        const parsed = await this.parse(prompt, { useAI: o.useAI !== false, taskId, runId, stage: 'intent' })
        intent = this._applyOverrides(parsed.intent, overrides.intent)
        meta = parsed.meta
      }
      if (overrides.maxImages) intent.maxImages = clamp(overrides.maxImages, 1, 500, intent.maxImages)
      conditions = {
        original: prompt.slice(0, 2000),
        ai: (prep && prep.base && prep.base.intent) || intent,
        manual: overrides.intent || null,
        effective: intent,
        priority: 'manual > ai > default',
      }
      const queries = expandQueries(intent, { maxQueries: overrides.maxQueries || 6, rawPrompt: prompt })
      const cfg0 = buildCrawlConfig(intent, { seeds: [], accepted: [] }, Object.assign({}, this.taskDefaults(), overrides))
      cfg0.conditions = conditions
      cfg0.queries = queries
      cfg0.pendingSources = true
      this.tasks.update(taskId, {
        name: '智能采集:' + (intent.subject || prompt.slice(0, 18)),
        intent: Object.assign({}, intent, { relevanceThreshold: cfg0.relevanceThreshold }),
        config: Object.assign({}, (this.tasks.getTask(taskId) || {}).config, cfg0),
      })
      this._emit('nl:intent', {
        taskId, stage: 'intent', status: 'ok',
        conditions, queries: queries.map((q) => q.q), source: meta.source,
        message: '需求解析完成:主体=' + (intent.subject || '') + ',' + queries.length + ' 条查询',
      })

      /* ---------- 2. AI 搜索或规则降级 ---------- */
      const decision = this._agentDecision(o)
      agentInfo = {
        enabled: decision.enabled, requested: o.agent !== false && o.useAI !== false,
        reason: decision.reason, provider: decision.provider || null, runId,
        status: decision.enabled ? 'running' : 'skipped', fallback: false, fallbackReason: null,
      }
      if (decision.enabled) {
        if (!runId) {
          runId = this.aiRuns.create({
            taskId, mode: 'agent', providerId: decision.provider && decision.provider.id,
            model: decision.provider && decision.provider.model, promptVersion: PROMPT_VERSION, promptHash: PROMPT_HASH,
          })
          this.tasks.update(taskId, { runId })
          agentInfo.runId = runId
        }
        this._stage(taskId, TASK_STAGE.AGENT_PLANNING, 'AI 正在分析需求并规划搜索')
        this._emit('ai:run', {
          taskId, runId, stage: 'agent-planning', status: 'running',
          provider: decision.provider, model: decision.provider && decision.provider.model,
          message: '已启动 AI 搜索代理(' + (decision.provider && (decision.provider.name || decision.provider.model) || '默认模型') + ')',
        })
        const t0 = Date.now()
        try {
          const res = await this.agentRunner({
            providers: this.providers, prompt, conditions, intent, budgets: agentBudgets,
            events: this.events, taskId, runId, trace: { store: this.aiRuns, runId },
            tools: this.agentTools || this._agentTools(ctx), control,
            onStage: (stage, message) => this._stage(taskId, stage, message),
          })
          const outcome = res.accepted && res.accepted.length ? 'done' : (res.status === 'done' ? 'no-sources' : res.status)
          this.aiRuns.finish(runId, {
            status: res.status === 'done' ? outcome : res.status,
            rounds: res.rounds, searches: res.searches, inspects: res.inspects,
            promptTokens: res.usage.promptTokens, completionTokens: res.usage.completionTokens,
            summary: res.summary, limitations: res.limitations, error: res.error, outcome,
          })
          agentInfo = Object.assign(agentInfo, {
            enabled: true, status: res.status, outcome, rounds: res.rounds, searches: res.searches,
            inspects: res.inspects, usage: res.usage, summary: res.summary, limitations: res.limitations,
            mode: res.mode, error: res.error || null, elapsedMs: Date.now() - t0,
            accepted: (res.accepted || []).length, pending: (res.pending || []).length,
            rejected: (res.rejected || []).length, candidates: (res.candidates || []).length,
            budgetStopped: res.budgetStopped || null, searchFailures: res.searchFailures || 0,
            inspectFailures: res.inspectFailures || 0,
            promptVersion: res.promptVersion, promptHash: res.promptHash,
            provider: res.provider || decision.provider,
            funnel: res.funnel || null,
            coverage: res.coverage || null,
            coverageSummary: res.coverage ? { totals: res.coverage.totals, coverageRate: res.coverage.coverageRate, gaps: res.coverage.gaps } : null,
          })
          if ((res.accepted && res.accepted.length) || (res.pending && res.pending.length)) {
            discovery = this._discoveryFromAgent(res, intent)
            this._stage(taskId, TASK_STAGE.SOURCE_REVIEW, 'AI 已给出来源选择,执行本地准入复核')
          }
        } catch (err) {
          if (err && err.code === 'TASK_CANCELLED') throw err
          const msg = String((err && err.message) || err).slice(0, 400)
          try { this.aiRuns.finish(runId, { status: 'error', error: msg, rounds: 0, outcome: 'error' }) } catch { /* ignore */ }
          agentInfo = Object.assign(agentInfo, { enabled: true, status: 'ai-error', error: msg, outcome: 'error' })
          this._emit('ai:error', {
            taskId, runId, stage: 'agent-planning', status: 'failed', ok: false,
            error: msg, message: 'AI 搜索代理失败:' + msg,
          })
        }
      } else {
        this._emit('ai:skipped', {
          taskId, stage: 'intent', reason: decision.reason,
          message: '未启动 AI 搜索代理:' + reasonLabel(decision.reason),
        })
      }

      /* ---------- 3. 降级判定:只在 AI 不可用/技术故障且用户允许时 ---------- */
      let fallbackReason = null
      if (!discovery) {
        const technical = decision.enabled && ['ai-error', 'timeout', 'invalid-json'].includes(agentInfo.status)
        const notConfigured = !decision.enabled && (decision.reason === 'ai-not-configured' || decision.reason === 'ai-no-enabled-provider')
        const userChoseRules = !decision.enabled && (decision.reason === 'user-disabled-ai' || decision.reason === 'user-disabled-agent')
        if (userChoseRules) fallbackReason = decision.reason
        else if (notConfigured) fallbackReason = decision.reason
        else if (technical) fallbackReason = agentInfo.status
        // 注意:AI 正常完成(done/budget/token-budget)但没有合格来源时,绝不回退规则搜索凑数
        if (fallbackReason && o.allowFallback === false && !userChoseRules) {
          this._stage(taskId, TASK_STAGE.FAILED, 'AI 不可用且用户禁止降级', { status: 'FAILED', stageStatus: STAGE_STATUS.FAILED })
          throw Object.assign(new Error('AI 不可用(' + reasonLabel(fallbackReason) + '),且未允许降级规则搜索'), { statusCode: 503, code: 'AI_UNAVAILABLE' })
        }
      }
      if (!discovery && fallbackReason) {
        this._stage(taskId, TASK_STAGE.SEARCH, '降级到规则搜索:' + reasonLabel(fallbackReason))
        this._emit('nl:fallback', {
          taskId, stage: 'search', status: 'fallback', reason: fallbackReason,
          message: 'AI 不可用或发生技术故障,按设置降级为规则搜索:' + reasonLabel(fallbackReason),
        })
        try {
          discovery = await this.finder(intent, execQueries.length ? execQueries : expandQueries(intent, { maxQueries: 6, rawPrompt: prompt }), {
            engines: Array.isArray(overrides.engines) && overrides.engines.length ? overrides.engines : this.enginesProvider(),
            perQuery: clamp(overrides.perQuery, 3, 30, 10),
            maxQueries: 4,
            maxSeeds: clamp(overrides.maxSeeds, 1, 20, 8),
            ctx,
            searchFn: this.searchFn || undefined,
          })
        } catch (err) {
          const msg = String((err && err.message) || err).slice(0, 400)
          throw Object.assign(new Error('规则来源发现失败:' + msg), { code: 'FINDER_FAILED' })
        }
        agentInfo.fallback = true
        agentInfo.fallbackReason = fallbackReason
        agentInfo.fallbackAt = new Date().toISOString()
      }
      if (!discovery) discovery = { seeds: [], accepted: [], pending: [], rejected: [], candidates: [], queries: [], queryDetails: [], errors: [] }

      let execList = (discovery.queryDetails && discovery.queryDetails.length)
        ? discovery.queryDetails
        : (queries && queries.length ? queries : (discovery.queries || []).map((q) => ({ q, kind: 'rules' })))
      execQueries = execList.length ? execList : expandQueries(intent, { maxQueries: 6, rawPrompt: prompt })

      /* ---------- 4. 文本型二次排序(可选,失败保留规则结果) ---------- */
      const cfgForRerank = (this.tasks.getTask(taskId) || {}).config || {}
      // AI Search Agent 已经做过证据化准入;规则模式或 AI 降级时才需要第二次文本重排。
      // 这样不会因为第二次 AI 复核把 Agent 已确认的来源全部降级成"单一来源"。
      const canRerank = !agentInfo.enabled || agentInfo.fallback
      if (canRerank && o.rerank !== false && this.providers && this.providers.status().configured && (discovery.candidates || []).length) {
        try {
          const rr = await rerankCandidates({
            providers: this.providers, intent, conditions, candidates: discovery.candidates,
            taskId, runId, stage: 'rerank',
          })
          if (rr.applied) {
            applyRerank(discovery, rr.items, intent)
            rerank = { applied: true, provider: rr.provider, count: rr.items.length, fromCache: !!rr.fromCache, usage: rr.usage }
            this._emit('ai:rerank', {
              taskId, runId, stage: 'source-review', status: 'ok',
              count: rr.items.length, cached: !!rr.fromCache,
              message: 'AI 复核 ' + rr.items.length + ' 个候选(可降级,不可提升)',
            })
          } else {
            rerank = { applied: false, error: rr.error }
          }
        } catch (err) {
          rerank = { applied: false, error: String((err && err.message) || err).slice(0, 300) }
        }
      } else if (cfgForRerank) { rerank = { applied: false, reason: canRerank ? 'skipped' : 'agent-mode-authoritative' } }

      /* ---------- 5. 持久化候选与准入证据 ---------- */
      this._persistDiscoveries(taskId, prompt, discovery)
      const accepted = (discovery.seeds || []).filter((s) => s && s.url)
      const discarded = {
        accepted: accepted.length,
        pending: (discovery.pending || []).length,
        rejected: (discovery.rejected || []).length,
        candidates: (discovery.candidates || []).length,
      }
      const failure = accepted.length ? null : this._failureInfo(discovery, agentInfo, fallbackReason)

      this._emit('source:discovered', {
        taskId, stage: 'source-review',
        queries: (discovery.queries || []).slice(0, 20),
        sources: (discovery.accepted || []).slice(0, 10),
        seeds: accepted.length, results: discovery.results || (discovery.candidates || []).length,
        admitted: accepted.length,
        pending: discarded.pending,
        rejected: discarded.rejected,
        fallback: !!agentInfo.fallback,
        message: '来源审核完成:通过 ' + accepted.length + ' · 待复核 ' + discarded.pending + ' · 拒绝 ' + discarded.rejected,
      })

      /* ---------- 6. 没有合格来源:明确结束,不启动爬虫 ---------- */
      if (!accepted.length) {
        const cfgNo = buildCrawlConfig(intent, discovery, Object.assign({}, this.taskDefaults(), overrides))
        cfgNo.conditions = conditions
        cfgNo.queries = execQueries
        cfgNo.pendingSources = true
        cfgNo.agent = agentInfo
        cfgNo.coverage = agentInfo.coverage || null
        cfgNo.funnel = agentInfo.funnel || null
        cfgNo.rerank = rerank
        cfgNo.pendingCandidates = (discovery.pending || []).slice(0, 20)
        cfgNo.failure = failure
        cfgNo.fallbackReason = agentInfo.fallbackReason
        const stage = failure && failure.code === 'needs-review' ? TASK_STAGE.REVIEW : TASK_STAGE.NO_SOURCES
        this.tasks.update(taskId, {
          intent: Object.assign({}, intent, { relevanceThreshold: cfgNo.relevanceThreshold }),
          config: cfgNo, errorMessage: failure ? failure.message : undefined,
        })
        this.tasks.setStage(taskId, stage, {
          status: 'COMPLETED', stageStatus: STAGE_STATUS.SKIPPED,
          message: failure ? failure.message : '没有合格来源',
          errorMessage: failure ? failure.message : undefined,
        })
        this._emit('task:completed', {
          taskId, stage, status: 'COMPLETED', outcome: stage,
          counts: discarded, failure,
          message: failure ? failure.message : '没有合格来源',
        })
        this.lastFailure.set(taskId, failure)
        return {
          task: this.tasks.getTask(taskId), intent, queries: execQueries, conditions, rerank,
          discovery: this._publicDiscovery(discovery, discarded), meta,
          aiAvailable: this.intentService.aiAvailable, agent: agentInfo, runId,
          outcome: stage, failure,
        }
      }

      /* ---------- 7. 用合格来源完成配置并启动爬虫 ---------- */
      const config = buildCrawlConfig(intent, discovery, Object.assign({}, this.taskDefaults(), overrides))
      config.conditions = conditions
      config.queries = execQueries
      config.agent = agentInfo
      config.coverage = agentInfo.coverage || null
      config.funnel = agentInfo.funnel || null
      config.rerank = rerank
      config.fallbackReason = agentInfo.fallbackReason || null
      config.pendingCandidates = (discovery.pending || []).slice(0, 20)
      config.pendingSources = false
      config.failure = null
      this.tasks.update(taskId, {
        name: '智能采集:' + (intent.subject || prompt.slice(0, 18)),
        intent: Object.assign({}, intent, { relevanceThreshold: config.relevanceThreshold }),
        config,
      })
      this._stage(taskId, TASK_STAGE.SOURCE_REVIEW, '来源审核通过 ' + accepted.length + ' 个,准备采集')
      if (o.autoStart !== false) {
        await this.tasks.start(taskId)
      }
      return {
        task: this.tasks.getTask(taskId), intent, queries: execQueries, conditions, rerank,
        discovery: this._publicDiscovery(discovery, discarded), meta,
        aiAvailable: this.intentService.aiAvailable, agent: agentInfo, runId,
        outcome: 'running',
      }
    } catch (err) {
      if (err && err.code === 'TASK_CANCELLED') {
        try { if (runId) this.aiRuns.finish(runId, { status: 'cancelled', error: '任务已取消', outcome: 'cancelled' }) } catch { /* ignore */ }
        this.tasks.setStage(taskId, TASK_STAGE.CANCELLED, {
          status: 'CANCELLED', stageStatus: STAGE_STATUS.SKIPPED, message: '用户取消', errorMessage: '用户取消',
        })
        this._emit('task:cancelled', { taskId, stage: TASK_STAGE.CANCELLED, message: '任务已取消' })
        return { task: this.tasks.getTask(taskId), cancelled: true, intent, queries: execQueries, conditions, discovery: null, meta, agent: agentInfo, runId }
      }
      const msg = String((err && err.message) || err).slice(0, 500)
      try { if (runId) this.aiRuns.finish(runId, { status: 'error', error: msg, outcome: 'error' }) } catch { /* ignore */ }
      try {
        this.tasks.setStage(taskId, TASK_STAGE.FAILED, {
          status: 'FAILED', stageStatus: STAGE_STATUS.FAILED, message: '执行失败:' + msg, errorMessage: msg,
        })
      } catch { /* ignore */ }
      this._emit('task:failed', { taskId, stage: TASK_STAGE.FAILED, error: msg, message: '任务失败:' + msg })
      this.lastFailure.set(taskId, { stage: TASK_STAGE.FAILED, code: (err && err.code) || 'PIPELINE_ERROR', message: msg })
      throw err
    }
  }

  _publicDiscovery(discovery, counts) {
    return {
      queries: discovery.queries || [],
      engines: discovery.engines || [],
      results: discovery.results || 0,
      candidates: (discovery.candidates || []).length,
      accepted: counts.accepted, pending: counts.pending, rejected: counts.rejected,
      sources: (discovery.accepted || []).slice(0, 10),
      pendingItems: (discovery.pending || []).slice(0, 10),
      rejectedItems: (discovery.rejected || []).slice(0, 10),
      seeds: discovery.seeds || [],
      errors: discovery.errors || [],
      fallback: !!discovery.fallback,
    }
  }

  _discoveryFromAgent(res, intent) {
    const seen = new Set()
    const mk = (x, status) => {
      const url = normalizeUrl(x.pageUrl || x.url || '')
      if (!url || seen.has(url)) return null
      seen.add(url)
      const src = (x.sources && x.sources[0]) || {}
      return {
        url, domain: x.domain || hostOf(url),
        title: x.title || '', snippet: x.snippet || '',
        status, relevance: status === 'accept' ? 0.65 : (status === 'pending' ? 0.3 : 0.05),
        reasons: [x.reason].filter(Boolean),
        engine: src.engine, query: src.query, rank: src.rank,
        evidence: x.evidence || null, inspected: x.inspected || null,
        aiDecision: x.aiDecision || (status === 'accept' ? 'accepted' : (status === 'pending' ? 'pending' : 'rejected')),
        aiReason: x.aiReason || x.reason || '',
        aiEvidence: Array.isArray(x.aiEvidence) ? x.aiEvidence : [],
        localDecision: status, finalStatus: status,
        decisionTrace: Array.isArray(x.decisionTrace) ? x.decisionTrace : [],
        admission: x.evidence ? {
          strength: x.evidence.strength, verified: !!x.evidence.verified,
          contradiction: x.evidence.contradiction || null, reasons: x.evidence.reasons || [],
        } : null,
        imageUrl: x.imageUrl || '', image: x.image || null,
        sources: x.sources || [],
      }
    }
    const candidates = []
      .concat((res.accepted || []).map((x) => mk(x, 'accept')))
      .concat((res.pending || []).map((x) => mk(x, 'pending')))
      .concat((res.rejected || []).map((x) => mk(x, 'reject')))
      .filter(Boolean)
    const seeds = []
    for (const x of (res.accepted || [])) {
      const c = candidates.find((y) => y.url === normalizeUrl(x.pageUrl || x.url || '') && y.status === 'accept')
      if (!c) continue
      seeds.push({
        url: c.url, domain: c.domain, score: c.relevance, status: 'accept',
        provenance: {
          query: (x.sources && x.sources[0] && x.sources[0].query) || '', engine: (x.sources && x.sources[0] && x.sources[0].engine) || '',
          rank: (x.sources && x.sources[0] && x.sources[0].rank) || null,
          title: x.title, snippet: x.snippet, relevance: c.relevance,
          reasons: [x.reason].filter(Boolean), sources: x.sources || [], decidedBy: 'ai-agent',
          evidence: x.evidence || null,
        },
      })
    }
    const queryDetails = (res.queries || []).map((q) => ({
      q: q.q, kind: 'agent', mode: q.mode, engines: q.engines, reason: q.reason,
      includesSubject: true, subject: intent.subject, createdAt: q.createdAt,
    }))
    return {
      queries: queryDetails.map((q) => q.q),
      queryDetails,
      engines: Array.from(new Set((res.queries || []).flatMap((q) => q.engines || []))),
      results: (res.funnel && res.funnel.rawResults) || (res.candidates || []).length,
      candidates,
      seeds,
      pending: candidates.filter((c) => c.status === 'pending'),
      rejected: candidates.filter((c) => c.status === 'reject'),
      accepted: candidates.filter((c) => c.status === 'accept'),
      errors: [],
      funnel: res.funnel || null,
      coverage: res.coverage || null,
      agent: {
        runId: res.runId, status: res.status, summary: res.summary, limitations: res.limitations, usage: res.usage,
        funnel: res.funnel || null,
        coverage: res.coverage ? { totals: res.coverage.totals, coverageRate: res.coverage.coverageRate, gaps: res.coverage.gaps } : null,
      },
    }
  }

  _persistDiscoveries(taskId, prompt, discovery) {
    const all = (discovery.candidates || []).slice(0, 200)
    for (const c of all) {
      try {
        this.discoveries.add({
          taskId, prompt: String(prompt || '').slice(0, 500), domain: c.domain,
          url: c.url, kind: 'search', score: c.relevance,
          reason: { reasons: c.reasons || [], admission: c.admission || null, access: c.access || null },
          engine: c.engine, query: c.query, rank: c.rank, title: c.title, snippet: c.snippet,
          status: c.status, relevance: c.relevance,
          imageUrl: c.imageUrl || null, imageMeta: c.image || null,
          evidence: c.evidence || null, inspected: c.inspected || null,
          aiDecision: c.aiDecision || null, localDecision: c.localDecision || null,
          finalStatus: c.finalStatus || c.status || null, decisionTrace: c.decisionTrace || null,
        })
      } catch { /* 来源记录失败不影响任务 */ }
    }
  }

  _failureInfo(discovery, agentInfo, fallbackReason) {
    const cand = discovery.candidates || []
    const accepted = (discovery.seeds || []).filter((s) => s && s.url).length
    const pending = (discovery.pending || []).length
    const rejected = (discovery.rejected || []).length
    const errors = discovery.errors || []
    if (agentInfo && agentInfo.enabled && agentInfo.status === 'ai-error') {
      return { stage: TASK_STAGE.AGENT_PLANNING, code: 'ai-error', message: 'AI 请求失败(' + (agentInfo.error || '') + '),没有产生搜索计划' }
    }
    if (!cand.length && errors.length) {
      return { stage: TASK_STAGE.SEARCH, code: 'search-engines-failed', message: '搜索引擎全部失败或没有返回结果:' + errors.slice(0, 3).map((e) => (e.engine || '') + ' ' + (e.error || '')).join('; ').slice(0, 400) }
    }
    if (!cand.length) {
      return { stage: TASK_STAGE.SEARCH, code: 'no-candidates', message: '搜索引擎没有返回任何候选网页(查询:' + (discovery.queries || []).slice(0, 3).join(' / ') + ')' }
    }
    if (!accepted && pending) {
      return { stage: TASK_STAGE.SOURCE_REVIEW, code: 'needs-review', message: '有 ' + pending + ' 个候选证据不足,已进入待人工复核;没有来源通过准入审查,未启动爬虫' }
    }
    if (!accepted) {
      return { stage: TASK_STAGE.SOURCE_REVIEW, code: 'all-rejected', message: '候选网页全部未通过准入审查(' + rejected + ' 个被拒绝),未启动爬虫' }
    }
    if (fallbackReason) return { stage: TASK_STAGE.SOURCE_REVIEW, code: 'fallback-no-sources', message: '规则搜索降级后仍没有合格来源' }
    return null
  }

  _onBackgroundError(taskId, err) {
    if (err && err.code === 'TASK_CANCELLED') return
    const msg = String((err && err.message) || err).slice(0, 500)
    const task = this.tasks.getTask(taskId)
    if (task && (task.status === 'CANCELLED' || task.status === 'COMPLETED')) return
    try {
      this.tasks.setStage(taskId, TASK_STAGE.FAILED, {
        status: 'FAILED', stageStatus: STAGE_STATUS.FAILED, message: '后台执行失败:' + msg, errorMessage: msg,
      })
    } catch { /* ignore */ }
    this._emit('task:failed', { taskId, stage: TASK_STAGE.FAILED, error: msg, message: '后台执行失败:' + msg })
  }

  /* ---------- 生命周期控制 ---------- */

  pauseTask(id) {
    const task = this.tasks.getTask(id)
    if (!task) throw Object.assign(new Error('任务不存在'), { statusCode: 404 })
    const c = this.controls.get(String(id))
    if (c) {
      c.pause()
      this.tasks.setStage(id, task.stage || TASK_STAGE.AGENT_PLANNING, {
        status: 'PAUSED', stageStatus: STAGE_STATUS.PAUSED, message: '用户暂停',
      })
      this._emit('task:paused', { taskId: id, stage: task.stage, message: '任务已暂停' })
      return this.tasks.getTask(id)
    }
    return this.tasks.pause(id)
  }

  async resumeTask(id) {
    const task = this.tasks.getTask(id)
    if (!task) throw Object.assign(new Error('任务不存在'), { statusCode: 404 })
    const c = this.controls.get(String(id))
    if (c) {
      c.resume()
      this.tasks.setStage(id, task.stage || TASK_STAGE.AGENT_PLANNING, {
        status: 'RUNNING', stageStatus: STAGE_STATUS.RUNNING, message: '任务继续执行', errorMessage: undefined,
      })
      this._emit('task:resumed', { taskId: id, stage: task.stage, message: '任务继续执行' })
      return this.tasks.getTask(id)
    }
    if ((task.config && (task.config.seedUrls || []).length) && (task.status === 'PAUSED' || task.status === 'INTERRUPTED' || task.status === 'FAILED')) {
      return this.tasks.resume(id)
    }
    if (task.status === 'PAUSED' || task.status === 'INTERRUPTED' || task.status === 'FAILED') {
      return this.restartTask(id, { reason: 'resume' })
    }
    return this.tasks.resume(id)
  }

  async stopAll(graceMs) {
    for (const c of this.controls.values()) { try { c.cancel() } catch { /* ignore */ } }
    const workers = Array.from(this.workers.values())
    if (workers.length) {
      await Promise.race([
        Promise.allSettled(workers.map((p) => Promise.resolve(p).catch(() => {}))),
        new Promise((resolve) => setTimeout(resolve, graceMs || 3000)),
      ])
    }
    for (const id of Array.from(this.workers.keys())) {
      try {
        const t = this.tasks.getTask(id)
        if (!t || !['RUNNING', 'RESUMING'].includes(t.status)) continue
        this.tasks.setStage(id, t.stage || 'interrupted', {
          status: 'INTERRUPTED', stageStatus: 'interrupted',
          errorMessage: '服务关闭时任务仍在执行(最后阶段:' + (t.stage || '未知') + ')',
        })
        this._emit('task:interrupted', { taskId: id, stage: t.stage, reason: 'service-shutdown' })
      } catch { /* ignore */ }
    }
  }

  cancelTask(id) {
    const task = this.tasks.getTask(id)
    if (!task) throw Object.assign(new Error('任务不存在'), { statusCode: 404 })
    const c = this.controls.get(String(id))
    if (c) {
      c.cancel()
      this._emit('task:cancelling', { taskId: id, stage: task.stage, message: '正在取消任务' })
      return this.tasks.getTask(id)
    }
    return this.tasks.cancel(id)
  }

  /** 重新执行 AI 阶段(中断/失败/无来源),保留任务与历史活动 */
  restartTask(id, opts) {
    const task = this.tasks.getTask(id)
    if (!task) throw Object.assign(new Error('任务不存在'), { statusCode: 404 })
    if (this.workers.has(String(id))) throw Object.assign(new Error('任务仍在执行,请先取消'), { statusCode: 409 })
    const manual = (task.config && task.config.conditions && task.config.conditions.manual) || null
    const control = this._makeControl(id)
    this.controls.set(String(id), control)
    this.tasks.update(id, { runId: null })
    this.tasks.setStage(id, TASK_STAGE.INTAKE, {
      status: 'QUEUED', stageStatus: STAGE_STATUS.RUNNING, message: '重新执行搜索阶段', errorMessage: undefined,
    })
    this._emit('task:restarted', { taskId: id, stage: TASK_STAGE.INTAKE, message: '重新执行任务搜索阶段' })
    const prompt = task.prompt || ''
    const pipelineOpts = {
      prompt,
      overrides: { intent: manual || {}, ...(opts && opts.overrides ? opts.overrides : {}) },
      autoStart: true, useAI: true, freshRun: true,
    }
    const promise = this._runPipeline(id, pipelineOpts)
      .catch((err) => this._onBackgroundError(id, err))
      .finally(() => {
        this.workers.delete(String(id))
        const c = this.controls.get(String(id))
        if (c && !c.paused) this.controls.delete(String(id))
      })
    this.workers.set(String(id), promise)
    return { task: this.tasks.getTask(id), restarted: true, mode: 'async' }
  }

  sources(taskId) {
    return this.discoveries.listByTask(taskId)
  }

  diagnostics(taskId) {
    const task = this.tasks.getTask(taskId)
    if (!task) return null
    const items = this.discoveries.listByTask(taskId)
    const cfg = task.config || {}
    const counts = {}
    for (const it of items) counts[it.status || 'unknown'] = (counts[it.status || 'unknown'] || 0) + 1
    const st = this.tasks.stats(taskId) || {}
    return {
      taskId,
      stage: task.stage || null,
      stageLabel: task.stage ? stageLabel(task.stage) : null,
      stageStatus: task.stageStatus || null,
      stageStartedAt: task.stageStartedAt || null,
      failure: cfg.failure || this.lastFailure.get(taskId) || null,
      fallbackReason: task.fallbackReason || cfg.fallbackReason || null,
      conditions: cfg.conditions || { original: task.prompt, ai: null, manual: null, effective: task.intent },
      queries: cfg.queries || [],
      candidates: items.slice(0, 180),
      counts,
      coverage: normalizeCoverage(cfg.coverage || (cfg.agent && cfg.agent.coverage) || null),
      coverageSummary: (() => {
        const c = normalizeCoverage(cfg.coverage || (cfg.agent && cfg.agent.coverage) || null)
        return c ? { totals: c.totals, coverageRate: c.coverageRate, gaps: c.gaps } : null
      })(),
      aiFunnel: cfg.funnel || (cfg.agent && cfg.agent.funnel) || null,
      funnel: {
        candidates: items.length,
        accepted: counts.accept || 0,
        pending: counts.pending || 0,
        rejected: counts.reject || 0,
        rateLimited: counts['rate-limited'] || 0,
        restricted: counts.restricted || 0,
        unreachable: counts.unreachable || 0,
        seeds: (cfg.seedUrls || []).length,
        pagesFetched: (st.live || st.stored || {}).pagesFetched || 0,
        imagesStored: (st.assets || {}).total || 0,
      },
      agent: cfg.agent || null,
      aiRuns: this.aiRuns.byTask(taskId).map((r) => ({
        id: r.id, status: r.status, rounds: r.rounds, searches: r.searches, inspects: r.inspects,
        promptTokens: r.promptTokens, completionTokens: r.completionTokens, totalTokens: r.totalTokens,
        summary: r.summary, limitations: r.limitations, error: r.error, outcome: r.outcome,
        promptVersion: r.promptVersion, promptHash: r.promptHash,
        startedAt: r.startedAt, finishedAt: r.finishedAt,
      })),
      discoveryStats: this.discoveries.stats(taskId),
    }
  }
}
