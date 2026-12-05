import { EventService } from './event-service.mjs'

/** 统一响应:成功 {ok:true,data},失败 {ok:false,error:{code,message}} */
export function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' })
  res.end(body)
}
export function sendOk(res, data, code) { sendJson(res, code || 200, { ok: true, data }) }
export function sendErr(res, code, errorCode, message) {
  sendJson(res, code, { ok: false, error: { code: errorCode, message } })
}

export function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > (limit || 1024 * 1024)) { reject(Object.assign(new Error('请求体过大'), { statusCode: 413 })); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text) return resolve({})
      try { resolve(JSON.parse(text)) } catch { reject(Object.assign(new Error('JSON 解析失败'), { statusCode: 400 })) }
    })
    req.on('error', reject)
  })
}

function intParam(u, name, def) {
  const v = Number(u.searchParams.get(name))
  return Number.isFinite(v) && v >= 0 ? v : def
}

/**
 * 新 API 路由。返回 true 表示已处理。
 * 旧接口(/api/search /api/thumb /api/download /api/reveal /api/config)仍由 server.mjs 自己处理。
 */
export function createApiRouter(ctx) {
  const routes = []
  const add = (method, pattern, handler) => routes.push({ method, pattern, handler })

  add('POST', /^\/api\/tasks$/, async (req, res, m) => {
    const body = await readJsonBody(req)
    const task = ctx.tasks.createTask({
      name: body.name, mode: body.mode, config: body.config, autoStart: !!body.autoStart,
    })
    return sendOk(res, task, 201)
  })

  add('GET', /^\/api\/tasks$/, async (req, res, m, u) => {
    const items = ctx.tasks.listTasks({ status: u.searchParams.get('status') || undefined, limit: intParam(u, 'limit', 50), offset: intParam(u, 'offset', 0) })
    return sendOk(res, { items, total: items.length })
  })

  add('GET', /^\/api\/tasks\/([\w-]+)$/, async (req, res, m) => {
    const task = ctx.tasks.getTask(m[1])
    if (!task) return sendErr(res, 404, 'TASK_NOT_FOUND', '任务不存在')
    let activity = null
    const store = ctx.activities || (ctx.events && ctx.events.store)
    if (store) {
      try {
        const last = store.list({ taskId: m[1], limit: 1, order: 'desc' })
        activity = { count: store.count(m[1]), last: last.items[0] || null }
      } catch { activity = null }
    }
    return sendOk(res, Object.assign({}, task, {
      stats: ctx.tasks.stats(m[1]),
      activity,
      actions: {
        canPause: !!task.running || !!(ctx.nl && ctx.nl.hasControl(m[1])),
        canResume: task.status === 'PAUSED' || task.status === 'INTERRUPTED',
        canRerun: !task.running && !(ctx.nl && ctx.nl.hasControl(m[1])),
      },
    }))
  })

  add('POST', /^\/api\/tasks\/([\w-]+)\/(start|pause|resume|cancel|retry)$/, async (req, res, m) => {
    const id = m[1]
    const action = m[2]
    const task = ctx.tasks.getTask(id)
    if (!task) return sendErr(res, 404, 'TASK_NOT_FOUND', '任务不存在')
    // AI 搜索阶段由 NL 服务控制;爬虫阶段由 TaskService 控制
    if (action === 'pause') {
      if (ctx.nl && ctx.nl.hasControl(id)) return sendOk(res, ctx.nl.pauseTask(id))
      return sendOk(res, ctx.tasks.pause(id))
    }
    if (action === 'resume') {
      if (ctx.nl && ctx.nl.hasControl(id)) return sendOk(res, await ctx.nl.resumeTask(id))
      if (task.status === 'INTERRUPTED') return sendOk(res, await ctx.nl.resumeTask(id))
      return sendOk(res, await ctx.tasks.resume(id))
    }
    if (action === 'cancel') {
      // AI 控制、爬虫和下载队列都要停止,不能只停在其中一个阶段。
      if (ctx.nl && ctx.nl.hasControl(id)) { try { ctx.nl.cancelTask(id) } catch { /* 继续取消爬虫 */ } }
      return sendOk(res, ctx.tasks.cancel(id))
    }
    const fn = ctx.tasks[action]
    if (!fn) return sendErr(res, 400, 'BAD_ACTION', '不支持的操作')
    return sendOk(res, await fn.call(ctx.tasks, id))
  })

  add('DELETE', /^\/api\/tasks\/([\w-]+)$/, async (req, res, m) => {
    if (!ctx.tasks.getTask(m[1])) return sendErr(res, 404, 'TASK_NOT_FOUND', '任务不存在')
    return sendOk(res, ctx.tasks.remove(m[1]))
  })

  add('GET', /^\/api\/tasks\/([\w-]+)\/stats$/, async (req, res, m) => {
    const s = ctx.tasks.stats(m[1])
    if (!s) return sendErr(res, 404, 'TASK_NOT_FOUND', '任务不存在')
    return sendOk(res, s)
  })

  add('GET', /^\/api\/tasks\/([\w-]+)\/queue$/, async (req, res, m, u) => {
    const items = ctx.tasks.queue(m[1], { status: u.searchParams.get('status') || undefined, limit: intParam(u, 'limit', 100), offset: intParam(u, 'offset', 0) })
    return sendOk(res, { items })
  })

  add('GET', /^\/api\/tasks\/([\w-]+)\/pages$/, async (req, res, m, u) => {
    const items = ctx.tasks.queue(m[1], { status: 'done', limit: intParam(u, 'limit', 200), offset: intParam(u, 'offset', 0) })
    return sendOk(res, { items })
  })

  add('GET', /^\/api\/tasks\/([\w-]+)\/logs$/, async (req, res, m, u) => {
    const data = ctx.tasks.logs.list({
      taskId: m[1], level: u.searchParams.get('level') || undefined,
      q: u.searchParams.get('q') || undefined,
      limit: intParam(u, 'limit', 200), offset: intParam(u, 'offset', 0),
    })
    return sendOk(res, data)
  })

  /** 探索树:按 parent_url 组装 */
  add('GET', /^\/api\/tasks\/([\w-]+)\/tree$/, async (req, res, m) => {
    const rows = ctx.tasks.urls.loadByTask(m[1])
    const byUrl = new Map(rows.map((r) => [r.url, { url: r.url, depth: r.depth, status: r.status, children: [] }]))
    const roots = []
    for (const r of rows) {
      const node = byUrl.get(r.url)
      const parent = r.parentUrl ? byUrl.get(r.parentUrl) : null
      if (parent && parent !== node) parent.children.push(node)
      else roots.push(node)
    }
    return sendOk(res, { roots, total: rows.length })
  })

  add('GET', /^\/api\/assets$/, async (req, res, m, u) => {
    const baseOpts = {
      taskId: u.searchParams.get('taskId') || undefined,
      q: u.searchParams.get('q') || undefined,
      format: u.searchParams.get('format') || undefined,
      domain: u.searchParams.get('domain') || undefined,
    }
    const data = ctx.tasks.assets.list({
      taskId: u.searchParams.get('taskId') || undefined,
      q: u.searchParams.get('q') || undefined,
      minWidth: Number(u.searchParams.get('minWidth')) || undefined,
      minHeight: Number(u.searchParams.get('minHeight')) || undefined,
      format: u.searchParams.get('format') || undefined,
      domain: u.searchParams.get('domain') || undefined,
      downloaded: u.searchParams.get('downloaded') === null ? undefined : u.searchParams.get('downloaded') === 'true',
      minRelevance: Number(u.searchParams.get('minRelevance')) || undefined,
      passedOnly: u.searchParams.get('passedOnly') === 'true',
      filteredOnly: u.searchParams.get('filteredOnly') === 'true',
      sort: u.searchParams.get('sort') || undefined,
      limit: intParam(u, 'limit', 60), offset: intParam(u, 'offset', 0),
    })
    return sendOk(res, Object.assign({}, data, { counts: ctx.tasks.assets.statusCounts(baseOpts) }))
  })

  add('GET', /^\/api\/assets\/([\w-]+)$/, async (req, res, m) => {
    const a = ctx.tasks.assets.get(m[1])
    if (!a) return sendErr(res, 404, 'ASSET_NOT_FOUND', '资源不存在')
    return sendOk(res, a)
  })

  add('DELETE', /^\/api\/assets\/([\w-]+)$/, async (req, res, m) => {
    const changed = ctx.tasks.assets.delete(m[1])
    if (!changed) return sendErr(res, 404, 'ASSET_NOT_FOUND', '资源不存在')
    return sendOk(res, { deleted: true })
  })

  add('GET', /^\/api\/assets\/([\w-]+)\/thumb$/, async (req, res, m) => {
    const a = ctx.tasks.assets.get(m[1])
    if (!a) return sendErr(res, 404, 'ASSET_NOT_FOUND', '资源不存在')
    try {
      const hit = await ctx.thumb(a.imageUrl, a.sourcePage)
      res.writeHead(200, { 'content-type': hit.type, 'content-length': hit.buf.length, 'cache-control': 'public, max-age=3600' })
      res.end(hit.buf)
    } catch (err) {
      sendErr(res, 502, 'THUMB_FAILED', String(err.message || err))
    }
  })

  add('GET', /^\/api\/assets\/([\w-]+)\/file$/, async (req, res, m) => {
    const a = ctx.tasks.assets.get(m[1])
    if (!a) return sendErr(res, 404, 'ASSET_NOT_FOUND', '资源不存在')
    if (!a.localPath) return sendErr(res, 404, 'FILE_NOT_DOWNLOADED', '该资源尚未下载')
    try {
      const buf = ctx.readLocal(a.localPath)
      res.writeHead(200, { 'content-type': a.mimeType || 'application/octet-stream', 'content-length': buf.length, 'cache-control': 'private, max-age=60' })
      res.end(buf)
    } catch (err) {
      sendErr(res, 404, 'FILE_MISSING', String(err.message || err))
    }
  })

  add('POST', /^\/api\/assets\/([\w-]+)\/feedback$/, async (req, res, m) => {
    const body = await readJsonBody(req, 64 * 1024)
    if (typeof body.relevant !== 'boolean') return sendErr(res, 400, 'BAD_FEEDBACK', 'relevant 必须是布尔值')
    const a = ctx.tasks.assets.setFeedback(m[1], body.relevant)
    if (!a) return sendErr(res, 404, 'ASSET_NOT_FOUND', '资源不存在')
    return sendOk(res, a)
  })

  add('POST', /^\/api\/assets\/batch-download$/, async (req, res) => {
    const body = await readJsonBody(req)
    const out = await ctx.downloadBatch({ ids: body.ids, taskId: body.taskId, limit: body.limit })
    return sendOk(res, out)
  })

  add('GET', /^\/api\/events$/, async (req, res, m, u) => {
    ctx.events.subscribe(req, res, {
      taskId: u.searchParams.get('taskId') || null,
      after: Number(u.searchParams.get('after') || 0) || 0,
    })
    return true
  })

  add('GET', /^\/api\/system\/health$/, async (req, res) => {
    const mem = process.memoryUsage()
    return sendOk(res, {
      status: 'ok',
      version: ctx.version || 'unknown',
      uptimeSec: Math.round(process.uptime()),
      node: process.version,
      db: ctx.dbPath || 'memory',
      memoryMB: Math.round(mem.rss / 1048576),
      sseClients: ctx.events.clientCount(),
      runningTasks: ctx.tasks.runners.size,
      browser: ctx.browserStatus ? ctx.browserStatus() : null,
    })
  })

  add('GET', /^\/api\/system\/stats$/, async (req, res) => {
    const assets = ctx.tasks.assets.stats()
    const urls = ctx.db.prepare('SELECT status, COUNT(*) AS n FROM urls GROUP BY status').all()
    const tasks = ctx.db.prepare('SELECT status, COUNT(*) AS n FROM tasks GROUP BY status').all()
    return sendOk(res, {
      assets,
      tasks: Object.fromEntries(tasks.map((r) => [r.status, Number(r.n)])),
      urls: Object.fromEntries(urls.map((r) => [r.status, Number(r.n)])),
      sources: ctx.tasks.sources.list(20),
      runningTasks: ctx.tasks.runners.size,
      sseClients: ctx.events.clientCount(),
    })
  })

  add('GET', /^\/api\/system\/config$/, async (req, res) => {
    return sendOk(res, ctx.systemConfig())
  })

  /* ---------- 3.0:自然语言任务 ---------- */

  add('POST', /^\/api\/nl\/parse$/, async (req, res) => {
    const body = await readJsonBody(req, 64 * 1024)
    if (!body.prompt || !String(body.prompt).trim()) return sendErr(res, 400, 'EMPTY_PROMPT', '请描述你想要的图片')
    const out = await ctx.nl.parse(String(body.prompt), { useAI: body.useAI !== false })
    return sendOk(res, out)
  })

  add('POST', /^\/api\/nl\/tasks$/, async (req, res) => {
    const body = await readJsonBody(req, 256 * 1024)
    if (!body.prompt || !String(body.prompt).trim()) return sendErr(res, 400, 'EMPTY_PROMPT', '请描述你想要的图片')
    const params = {
      prompt: String(body.prompt), overrides: body.overrides || body.config || {},
      autoStart: body.autoStart !== false, useAI: body.useAI !== false,
      allowFallback: body.allowFallback !== false, agent: body.agent,
    }
    // 默认异步:立即返回 Task ID;显式 async:false 时保留旧的同步语义(内部/测试用)
    if (body.async === false) {
      const out = await ctx.nl.create(params)
      return sendOk(res, out, 201)
    }
    const out = await ctx.nl.createAsync(params)
    return sendOk(res, out, 201)
  })

  /** 任务活动流:数据库分页读取,刷新/断线/重启后可完整恢复 */
  add('GET', /^\/api\/tasks\/([\w-]+)\/activities$/, async (req, res, m, u) => {
    const task = ctx.tasks.getTask(m[1])
    if (!task) return sendErr(res, 404, 'TASK_NOT_FOUND', '任务不存在')
    const store = ctx.activities || (ctx.events && ctx.events.store)
    if (!store) return sendOk(res, { items: [], hasMore: false, nextCursor: 0, count: 0, stage: task.stage })
    const afterRaw = u.searchParams.get('after')
    const beforeRaw = u.searchParams.get('before')
    const out = store.list({
      taskId: m[1],
      after: afterRaw == null || afterRaw === '' ? undefined : Number(afterRaw),
      before: beforeRaw == null || beforeRaw === '' ? undefined : Number(beforeRaw),
      limit: intParam(u, 'limit', 100),
      order: u.searchParams.get('order') === 'desc' ? 'desc' : 'asc',
      types: u.searchParams.get('type') ? [u.searchParams.get('type')] : undefined,
    })
    return sendOk(res, Object.assign({}, out, {
      count: store.count(m[1]),
      stage: task.stage || null,
      stageStatus: task.stageStatus || null,
      stageStartedAt: task.stageStartedAt || null,
      stages: store.stageSummary(m[1]),
      taskStatus: task.status,
      runId: task.runId || null,
      failure: (task.config && task.config.failure) || null,
    }))
  })

  add('POST', /^\/api\/tasks\/([\w-]+)\/rerun-search$/, async (req, res, m) => {
    if (!ctx.tasks.getTask(m[1])) return sendErr(res, 404, 'TASK_NOT_FOUND', '任务不存在')
    const out = ctx.nl.restartTask(m[1], { reason: 'manual-rerun' })
    return sendOk(res, out)
  })

  add('GET', /^\/api\/tasks\/([\w-]+)\/ai-trace$/, async (req, res, m, u) => {
    const task = ctx.tasks.getTask(m[1])
    if (!task) return sendErr(res, 404, 'TASK_NOT_FOUND', '任务不存在')
    const afterStep = Number(u.searchParams.get('afterStep') || 0) || 0
    const runs = ctx.nl.aiRuns.byTask(m[1], { afterStep })
    const withPrompt = runs.find((r) => r.promptVersion) || runs[0] || null
    return sendOk(res, {
      taskId: m[1], runId: task.runId || null, stage: task.stage || null,
      agent: (task.config && task.config.agent) || null,
      usage: ctx.ai.taskUsage(m[1]),
      runs,
      prompt: {
        version: withPrompt ? withPrompt.promptVersion : null,
        hash: withPrompt ? withPrompt.promptHash : null,
      },
    })
  })

  add('GET', /^\/api\/nl\/tasks\/([\w-]+)\/diagnostics$/, async (req, res, m) => {
    const d = ctx.nl.diagnostics(m[1])
    if (!d) return sendErr(res, 404, 'TASK_NOT_FOUND', '任务不存在')
    return sendOk(res, d)
  })

  add('GET', /^\/api\/nl\/tasks\/([\w-]+)\/sources$/, async (req, res, m) => {
    if (!ctx.tasks.getTask(m[1])) return sendErr(res, 404, 'TASK_NOT_FOUND', '任务不存在')
    return sendOk(res, { items: ctx.nl.sources(m[1]) })
  })

  /* ---------- 3.0:AI Provider 管理 ---------- */

  add('GET', /^\/api\/ai\/status$/, async (req, res) => {
    return sendOk(res, { status: ctx.ai.status(), usage: ctx.ai.usage() })
  })

  add('GET', /^\/api\/ai\/providers$/, async (req, res) => {
    return sendOk(res, { items: ctx.ai.list(), status: ctx.ai.status() })
  })

  add('POST', /^\/api\/ai\/providers$/, async (req, res) => {
    const body = await readJsonBody(req, 64 * 1024)
    const out = ctx.ai.create({
      name: body.name, kind: body.kind, baseUrl: body.baseUrl, model: body.model,
      apiKey: body.apiKey, timeoutMs: body.timeoutMs, temperature: body.temperature,
      enabled: body.enabled, isDefault: !!body.isDefault,
    })
    return sendOk(res, out, 201)
  })

  add('PATCH', /^\/api\/ai\/providers\/([\w-]+)$/, async (req, res, m) => {
    const body = await readJsonBody(req, 64 * 1024)
    const out = ctx.ai.update(m[1], body)
    if (!out) return sendErr(res, 404, 'PROVIDER_NOT_FOUND', 'Provider 不存在')
    return sendOk(res, out)
  })

  add('DELETE', /^\/api\/ai\/providers\/([\w-]+)$/, async (req, res, m) => {
    const n = ctx.ai.remove(m[1])
    if (!n) return sendErr(res, 404, 'PROVIDER_NOT_FOUND', 'Provider 不存在')
    return sendOk(res, { deleted: true })
  })

  add('POST', /^\/api\/ai\/providers\/([\w-]+)\/test$/, async (req, res, m) => {
    const out = await ctx.ai.test(m[1])
    return sendOk(res, out)
  })

  add('POST', /^\/api\/ai\/providers\/([\w-]+)\/default$/, async (req, res, m) => {
    const out = ctx.ai.setDefault(m[1])
    if (!out) return sendErr(res, 404, 'PROVIDER_NOT_FOUND', 'Provider 不存在')
    return sendOk(res, out)
  })

  add('GET', /^\/api\/ai\/usage$/, async (req, res) => {
    return sendOk(res, ctx.ai.usage())
  })

  return async function handle(req, res, u) {
    for (const r of routes) {
      if (r.method !== req.method) continue
      const m = r.pattern.exec(u.pathname)
      if (!m) continue
      try {
        const handled = await r.handler(req, res, m, u)
        return handled === undefined ? true : handled
      } catch (err) {
        const code = err && err.statusCode ? err.statusCode : 500
        if (err && err.details) {
          return sendJson(res, code, { ok: false, error: { code: (err.code || 'INTERNAL'), message: String(err.message || err), details: err.details } })
        }
        return sendErr(res, code, (err && err.code) || 'INTERNAL', String(err && err.message || err))
      }
    }
    return false
  }
}
