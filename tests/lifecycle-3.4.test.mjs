import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../storage/db.mjs'
import { EventService } from '../services/event-service.mjs'
import { ActivityStore } from '../storage/activity.mjs'
import { TaskService } from '../services/task-service.mjs'
import { NLTaskService } from '../services/nl-task-service.mjs'
import { DownloadService } from '../services/download-service.mjs'
import { DiscoveryStore } from '../storage/discoveries.mjs'
import { AIRunStore } from '../storage/ai-runs.mjs'
import { AIProviderManager } from '../ai/providers.mjs'
import { Fetcher } from '../core/fetcher.mjs'

function mockAI(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      let body = ''
      for await (const c of req) body += c
      let parsed = {}
      try { parsed = JSON.parse(body) } catch { parsed = {} }
      const out = handler(parsed, req) || { text: '{}', usage: { prompt_tokens: 10, completion_tokens: 5 } }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: out.text } }], usage: out.usage || { prompt_tokens: 10, completion_tokens: 5 } }))
    })
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }))
  })
}

const INTENT_JSON = JSON.stringify({
  subject: '伊蕾娜', keywords: ['伊蕾娜', '魔女之旅'], exclude: [], styles: ['illustration'],
  mediaType: 'illustration', minWidth: 300, minHeight: 200, formats: [], language: 'zh', timeRange: null,
  locations: [], maxImages: 6, quality: 'high', relevanceThreshold: 0.35, notes: [],
})

async function setup(agentRunner, opts) {
  const o = opts || {}
  const mock = await mockAI((body) => {
    const sys = String(body.messages && body.messages[0] && body.messages[0].content || '')
    if (sys.indexOf('图片采集需求解析器') >= 0) return { text: INTENT_JSON }
    return { text: o.agentReply || JSON.stringify({ action: 'finish', accepted: [], pending: [], rejected: [], summary: 'no', limitations: [] }) }
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-life-'))
  const db = openDb(':memory:')
  const activities = new ActivityStore(db)
  const events = new EventService({ store: activities })
  const tasks = new TaskService({ db, events, fetcher: new Fetcher({ allowPrivate: true, retries: 0 }) })
  const providers = new AIProviderManager({ db, secretFile: path.join(dir, 's') })
  providers.create({ name: 'mock', kind: 'cloud', baseUrl: 'http://127.0.0.1:' + mock.port + '/v1', model: 'm', apiKey: 'k' })
  const runs = new AIRunStore(db)
  const discoveries = new DiscoveryStore(db)
  return { mock, dir, db, activities, events, tasks, providers, runs, discoveries }
}

async function waitFor(fn, ms, label) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error('等待超时: ' + label)
}

const ACCEPTED = (url) => ({
  id: 'cand_001', url, pageUrl: url, domain: new URL(url).hostname, title: '伊蕾娜 插画', snippet: '',
  evidence: { strength: 'strong', verified: true, reasons: ['标题命中'], matched: ['伊蕾娜'] },
  inspected: { title: '伊蕾娜 插画', description: '', textSummary: '伊蕾娜 魔女之旅 插画', images: 3, links: 4, httpStatus: 200 },
  sources: [{ engine: 'bing-web', query: '伊蕾娜 插画', rank: 1 }], status: 'accept',
})

test('异步创建:立即返回 Task ID,后台才调用模型;searchFn 的存在不阻止 AI', { timeout: 30000 }, async (t) => {
  let agentCalls = 0
  const agentRunner = async (opts) => {
    agentCalls += 1
    await new Promise((r) => setTimeout(r, 300))
    return {
      runId: opts.trace.runId, status: 'done', rounds: 2, searches: 1, inspects: 1,
      usage: { promptTokens: 100, completionTokens: 40, totalTokens: 140 },
      accepted: [ACCEPTED('https://a.example/elaina')], pending: [], rejected: [],
      candidates: [ACCEPTED('https://a.example/elaina')],
      queries: [{ q: '伊蕾娜 插画', mode: 'web', engines: ['bing-web'], reason: '主体' }],
      summary: '完成', limitations: [], mode: 'ai', promptVersion: 'search-agent/3.4', promptHash: 'abc',
    }
  }
  const ctx = await setup(agentRunner)
  let finderCalls = 0
  const nl = new NLTaskService({
    db: ctx.db, tasks: ctx.tasks, events: ctx.events, discoveries: ctx.discoveries, providers: ctx.providers,
    aiRuns: ctx.runs, agentRunner,
    // 关键回归:生产服务器会注入 searchFn;它绝不能影响 Agent 是否启动
    searchFn: async () => { throw new Error('旧版搜索不应被调用') },
    finder: async () => { finderCalls += 1; return { seeds: [], accepted: [], pending: [], rejected: [], candidates: [], queries: [], errors: [] } },
    enginesProvider: () => ['bing'], ctxProvider: () => ({}),
  })
  t.after(async () => { await ctx.tasks.close(500); ctx.mock.srv.close(); ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true }) })

  const t0 = Date.now()
  const out = await nl.createAsync({ prompt: '伊蕾娜 插画', useAI: true, autoStart: false, overrides: { intent: { minWidth: 300, minHeight: 200 } } })
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 1500, '创建接口不应等待 AI 完成,实际 ' + elapsed + 'ms')
  assert.ok(out.taskId, '必须立即返回 Task ID')
  assert.ok(['intake', 'intent', 'agent-planning'].includes(out.task.stage), '初始阶段:' + out.task.stage)
  assert.equal(out.ai.agentEnabled, true, '注入 searchFn 后 AI 仍必须启动')
  assert.equal(finderCalls, 0, 'AI 可用时不得先跑规则搜索')

  await waitFor(() => agentCalls > 0, 5000, 'agent 启动')
  await waitFor(() => {
    const cfg = ctx.tasks.getTask(out.taskId).config
    return cfg.agent && cfg.agent.enabled && cfg.agent.fallback !== undefined && (cfg.seedUrls || []).length > 0
  }, 5000, 'agent 配置')
  const task = ctx.tasks.getTask(out.taskId)
  assert.equal(task.config.agent.enabled, true)
  assert.equal(task.config.agent.fallback, false)
  assert.ok(task.runId, '任务必须关联 AI Run')
  assert.equal(task.config.seedUrls[0], 'https://a.example/elaina')
  assert.equal(finderCalls, 0, 'AI 正常完成时不得回退规则搜索')

  const acts = ctx.activities.list({ taskId: out.taskId, limit: 200, order: 'asc' })
  assert.ok(acts.items.some((x) => x.type === 'nl:task-created'))
  assert.ok(acts.items.some((x) => x.type === 'ai:run'))
  assert.ok(acts.items.some((x) => x.type === 'source:discovered'))
  assert.ok(acts.items.every((x) => x.taskId === out.taskId))
  const usage = ctx.db.prepare('SELECT task_id FROM ai_usage WHERE task_id = ?').all(out.taskId)
  assert.ok(usage.length >= 1, 'AI intent 调用也必须带 task_id')
  const run = ctx.runs.get(task.runId)
  assert.equal(run.taskId, out.taskId)
  await waitFor(() => !nl.isWorking(out.taskId), 5000, '后台流水线结束')
})

test('活动持久化:新实例可按 eventId 补齐,支持 before 分页', async (t) => {
  const ctx = await setup(async () => ({}))
  t.after(async () => { await ctx.tasks.close(200); ctx.mock.srv.close(); ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true }) })
  const task = ctx.tasks.createTask({ name: 'x', mode: 'site', config: { seedUrls: ['https://a.example/'] } })
  for (let i = 1; i <= 5; i++) ctx.events.publish('task:stage', { taskId: task.id, stage: 'search', message: 'e' + i, seq: i })
  const total = ctx.activities.count(task.id)
  assert.equal(total, 6, 'task:created + 5 条阶段事件都应落库')
  const first = ctx.activities.list({ taskId: task.id, limit: 2, order: 'asc' })
  assert.equal(first.items.length, 2)
  const rest = ctx.activities.list({ taskId: task.id, after: first.nextCursor, limit: 10, order: 'asc' })
  assert.equal(rest.items.length, 4)
  assert.ok(rest.items[0].eventId > first.items[1].eventId)
  const older = ctx.activities.list({ taskId: task.id, before: rest.items[0].eventId, limit: 10, order: 'asc' })
  assert.equal(older.items.length, 2)

  // 模拟服务重启:新的 EventService 仍然能从数据库补发
  const events2 = new EventService({ store: new ActivityStore(ctx.db) })
  const frames = []
  const client = { res: { write: (s) => frames.push(s) } }
  events2.backfill(client, first.nextCursor, task.id)
  assert.equal(frames.length, 4, '重连后应补发 4 条')
  assert.ok(frames[0].indexOf('id: ' + rest.items[0].eventId) >= 0)
})

test('AI 正常完成但没有来源:明确结束,不启动规则搜索凑数', { timeout: 20000 }, async (t) => {
  let finderCalls = 0
  const agentRunner = async (opts) => ({
    runId: opts.trace.runId, status: 'done', rounds: 2, searches: 2, inspects: 0,
    usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
    accepted: [], pending: [], rejected: [], candidates: [],
    queries: [{ q: '伊蕾娜 插画', mode: 'web', engines: ['bing-web'], reason: 'r' }],
    summary: '没有相关来源', limitations: [], mode: 'ai',
  })
  const ctx = await setup(agentRunner)
  const nl = new NLTaskService({
    db: ctx.db, tasks: ctx.tasks, events: ctx.events, discoveries: ctx.discoveries, providers: ctx.providers,
    aiRuns: ctx.runs, agentRunner, finder: async () => { finderCalls += 1; throw new Error('不应调用') },
    searchFn: async () => { throw new Error('不应调用') }, enginesProvider: () => ['bing'], ctxProvider: () => ({}),
  })
  t.after(async () => { await ctx.tasks.close(300); ctx.mock.srv.close(); ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true }) })
  const created = await nl.createAsync({ prompt: '伊蕾娜 插画', useAI: true, autoStart: false })
  await waitFor(() => ['COMPLETED', 'FAILED'].includes(ctx.tasks.getTask(created.taskId).status), 8000, '结束')
  const task = ctx.tasks.getTask(created.taskId)
  assert.equal(task.stage, 'no-sources')
  assert.equal(finderCalls, 0)
  assert.ok(!ctx.activities.list({ taskId: created.taskId, types: ['nl:fallback'] }).items.length, '不得出现降级事件')
})

test('AI 技术故障 + 允许降级:调用规则搜索并记录原因', { timeout: 20000 }, async (t) => {
  let finderCalls = 0
  const agentRunner = async () => { throw new Error('mock provider 500') }
  const ctx = await setup(agentRunner)
  const nl = new NLTaskService({
    db: ctx.db, tasks: ctx.tasks, events: ctx.events, discoveries: ctx.discoveries, providers: ctx.providers,
    aiRuns: ctx.runs, agentRunner,
    finder: async () => {
      finderCalls += 1
      return {
        queries: ['伊蕾娜 插画'], engines: ['fake'], results: 1,
        candidates: [{ url: 'https://a.example/x', domain: 'a.example', status: 'accept', relevance: 0.7, title: '伊蕾娜 插画', snippet: '', engine: 'fake', query: 'q', rank: 1 }],
        seeds: [{ url: 'https://a.example/x', domain: 'a.example', score: 0.7, status: 'accept', provenance: {} }],
        accepted: [{ url: 'https://a.example/x', domain: 'a.example', relevance: 0.7 }], pending: [], rejected: [], errors: [],
      }
    },
    enginesProvider: () => ['bing'], ctxProvider: () => ({}),
  })
  t.after(async () => { await ctx.tasks.close(300); ctx.mock.srv.close(); ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true }) })
  const out = await nl.create({ prompt: '伊蕾娜 插画', useAI: true, autoStart: false })
  assert.equal(finderCalls, 1)
  assert.equal(out.task.config.agent.fallback, true)
  assert.equal(out.task.config.agent.fallbackReason, 'ai-error')
  const fb = ctx.activities.list({ taskId: out.task.id, types: ['nl:fallback'] }).items
  assert.equal(fb.length, 1, '必须展示降级原因')
  assert.match(fb[0].message, /AI 请求失败|降级/)
})

test('暂停/恢复/取消:AI 阶段不再发起新的模型或搜索动作', { timeout: 30000 }, async (t) => {
  let calls = 0
  let release = null
  const agentRunner = async (opts) => {
    const control = opts.control
    for (let i = 0; i < 50; i++) {
      await control.waitIfPaused()
      if (control.isCancelled()) throw Object.assign(new Error('任务已取消'), { code: 'TASK_CANCELLED' })
      calls += 1
      await new Promise((r) => { release = r; setTimeout(r, 30) })
    }
    return { runId: opts.trace.runId, status: 'done', rounds: 0, searches: 0, inspects: 0, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, accepted: [], pending: [], rejected: [], candidates: [], queries: [], summary: '', limitations: [], mode: 'ai' }
  }
  const ctx = await setup(agentRunner)
  const nl = new NLTaskService({
    db: ctx.db, tasks: ctx.tasks, events: ctx.events, discoveries: ctx.discoveries, providers: ctx.providers,
    aiRuns: ctx.runs, agentRunner, finder: async () => ({ seeds: [], accepted: [], pending: [], rejected: [], candidates: [], queries: [], errors: [] }),
    enginesProvider: () => ['bing'], ctxProvider: () => ({}),
  })
  t.after(async () => { await ctx.tasks.close(300); ctx.mock.srv.close(); ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true }) })
  const out = await nl.createAsync({ prompt: '伊蕾娜 插画', useAI: true, autoStart: false })
  await waitFor(() => calls >= 2, 5000, 'agent 运行')
  nl.pauseTask(out.taskId)
  assert.equal(ctx.tasks.getTask(out.taskId).status, 'PAUSED')
  const atPause = calls
  await new Promise((r) => setTimeout(r, 180))
  assert.equal(calls, atPause, '暂停后不得继续发起动作')
  await nl.resumeTask(out.taskId)
  await waitFor(() => calls > atPause, 3000, '恢复后继续')
  nl.cancelTask(out.taskId)
  await waitFor(() => ctx.tasks.getTask(out.taskId).status === 'CANCELLED', 5000, '取消完成')
  const afterCancel = calls
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(calls, afterCancel, '取消后不得再发起动作')
})

test('下载超时:不会无限挂起,写失败状态并记录事件', { timeout: 15000 }, async (t) => {
  const ctx = await setup(async () => ({}))
  t.after(async () => { await ctx.tasks.close(200); ctx.mock.srv.close(); ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true }) })
  const task = ctx.tasks.createTask({ name: 'dl', mode: 'site', config: { seedUrls: ['https://a.example/'] } })
  const id = ctx.tasks.assets.upsert({ taskId: task.id, imageUrl: 'https://a.example/x.jpg', sourcePage: 'https://a.example/', sourceDomain: 'a.example' })
  const dl = new DownloadService({
    assets: ctx.tasks.assets,
    fetcher: { fetch: () => new Promise(() => {}) },
    events: ctx.events,
    root: () => ctx.dir,
    concurrency: 1,
  })
  await assert.rejects(dl.downloadOne(id, { taskId: task.id, timeoutMs: 80 }), /超时/)
  assert.equal(ctx.tasks.assets.get(id).downloadStatus, 'failed')
  const acts = ctx.activities.list({ taskId: task.id, types: ['image:download-failed'] }).items
  assert.equal(acts.length, 1)
  assert.match(acts[0].message, /超时/)
})

test('后台 Worker 已退出但状态未收尾 → 标记中断,不再无限运行', { timeout: 15000 }, async (t) => {
  const ctx = await setup(async () => ({}))
  t.after(async () => { await ctx.tasks.close(200); ctx.mock.srv.close(); ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true }) })
  const task = ctx.tasks.createTask({ name: 'stale', mode: 'site', config: { seedUrls: ['https://a.example/'] } })
  ctx.tasks.tasks.update(task.id, {
    status: 'RUNNING', stage: 'download', stageStatus: 'running',
    stageUpdatedAt: new Date(Date.now() - 300000).toISOString(),
  })
  const out = await ctx.tasks.tickStaleTasks()
  assert.ok(out.includes(task.id))
  const t2 = ctx.tasks.getTask(task.id)
  assert.equal(t2.status, 'INTERRUPTED')
  assert.equal(t2.stage, 'download')
  assert.ok(ctx.activities.list({ taskId: task.id, types: ['task:interrupted'] }).items.length >= 1)
})

