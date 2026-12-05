import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runSearchAgent } from '../ai/search-agent.mjs'
import { AIProviderManager } from '../ai/providers.mjs'
import { AIRunStore } from '../storage/ai-runs.mjs'
import { openDb } from '../storage/db.mjs'
import { parseBingWeb, parseDdgWeb, unwrapBingUrl } from '../search/web-search.mjs'
import { TaskService } from '../services/task-service.mjs'
import { NLTaskService } from '../services/nl-task-service.mjs'
import { DiscoveryStore } from '../storage/discoveries.mjs'
import { EventService } from '../services/event-service.mjs'
import { Fetcher } from '../core/fetcher.mjs'

function sequenceAI(replies) {
  let i = 0
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      for await (const c of req) { /* drain */ }
      const content = replies[Math.min(i, replies.length - 1)]
      i += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }))
    })
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, calls: () => i }))
  })
}

function setup(replies) {
  return sequenceAI(replies).then((mock) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-agent-'))
    const db = openDb(':memory:')
    const providers = new AIProviderManager({ db, secretFile: path.join(dir, 's') })
    providers.create({ name: 'mock', kind: 'cloud', baseUrl: 'http://127.0.0.1:' + mock.port + '/v1', model: 'm', apiKey: 'k' })
    const runs = new AIRunStore(db)
    return { mock, dir, db, providers, runs }
  })
}

const INTENT = { subject: '伊蕾娜', subjectTerms: ['伊蕾娜'], keywords: ['伊蕾娜', '魔女之旅'], styles: ['illustration'], exclude: ['cosplay'], excludeTerms: ['cosplay'] }
const CONDITIONS = { original: '伊蕾娜 插画', ai: INTENT, manual: null, effective: INTENT }

function tools(itemsByEngine, inspected) {
  return {
    engines: { web: ['bing-web'], image: ['bing'] },
    search: async (mode, engine, q) => ({ ok: true, id: engine, ms: 1, items: (itemsByEngine(engine, q) || []) }),
    // 3.4:网页检查结果会参与主体证据;mock 必须像真实页面一样返回可验证的标题/正文
    inspect: async (url) => (url.indexOf('a.example') >= 0
      ? { ok: true, title: '伊蕾娜 魔女之旅 插画', description: '伊蕾娜 插画合集', text: '伊蕾娜 魔女之旅 同人插画作品页面', images: Number(inspected || 3), links: 5 }
      : { ok: true, title: 'Elaina sketch', description: 'latin only', text: 'Elaina sketch page', images: Number(inspected || 3), links: 5 }),
  }
}

test('多轮循环:搜索→细化→检查→finish,只接受有主体证据的候选', async () => {
  const replies = [
    { action: 'search', searches: [{ query: '伊蕾娜 插画', mode: 'web', engines: ['bing-web'], reason: '主体+风格', priority: 1 }], reason: 'round1' },
    { action: 'search', searches: [{ query: '伊蕾娜 魔女之旅 同人图', mode: 'web', engines: ['bing-web'], reason: '加入作品', priority: 1 }], reason: 'round2' },
    { action: 'inspect', candidateIds: ['cand_001', 'cand_002'], reason: '确认主体' },
    { action: 'finish', accepted: [{ candidateId: 'cand_001', reason: '标题与作品均命中' }], pending: [{ candidateId: 'cand_002', reason: '仅同名' }], rejected: [{ candidateId: 'cand_999', reason: '虚构' }], summary: '完成', limitations: [] },
  ]
  const ctx = await setup(replies)
  const result = await runSearchAgent({
    providers: ctx.providers, prompt: '伊蕾娜 插画', conditions: CONDITIONS, intent: INTENT,
    tools: tools((engine) => [
      { engine, page: 'https://a.example/elaina', url: 'https://a.example/elaina', title: '伊蕾娜 魔女之旅 插画', snippet: '' },
      { engine, page: 'https://b.example/elaina', url: 'https://b.example/elaina', title: 'Elaina sketch', snippet: '' },
    ]),
    budgets: { maxRounds: 5 },
    trace: { store: ctx.runs, runId: 'run_test1' },
  })
  ctx.mock.srv.close()
  assert.equal(result.status, 'done')
  assert.equal(result.rounds, 4)
  assert.equal(result.queries.length, 2)
  assert.equal(result.accepted.length, 1)
  assert.equal(result.accepted[0].url, 'https://a.example/elaina')
  assert.equal(result.pending.length, 1)
  assert.ok(!result.rejected.some((r) => /cand_999/.test(r.reason)), '虚构 ID 不得进入结果')
  assert.ok(result.limitations.some((x) => /cand_999/.test(x)))
  assert.equal(result.inspects, 2)
  assert.equal(result.candidates.length, 2)
  const steps = ctx.db.prepare('SELECT * FROM ai_steps WHERE run_id = ?').all('run_test1')
  assert.ok(steps.length >= 4)
  const usage = ctx.db.prepare('SELECT * FROM ai_usage').all()
  assert.ok(usage.length >= 4, '每次模型调用都应记 usage')
  ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true })
})

test('任务级 token 统计:usage 带 task_id/stage/round', async () => {
  const replies = [
    { action: 'search', searches: [{ query: '伊蕾娜 插画', mode: 'web', engines: ['bing-web'], reason: 'r' }] },
    { action: 'finish', accepted: [], pending: [], rejected: [], summary: '完成', limitations: [] },
  ]
  const ctx = await setup(replies)
  await runSearchAgent({
    providers: ctx.providers, prompt: '伊蕾娜 插画', conditions: CONDITIONS, intent: INTENT,
    tools: tools(() => [{ engine: 'bing-web', page: 'https://a.example/x', url: 'https://a.example/x', title: '伊蕾娜', snippet: '' }]),
    budgets: { maxRounds: 3 }, taskId: 'task_agent_1', trace: { store: ctx.runs, runId: 'run_test2' },
  })
  ctx.mock.srv.close()
  const rows = ctx.db.prepare('SELECT * FROM ai_usage WHERE task_id = ?').all('task_agent_1')
  assert.ok(rows.length >= 2)
  assert.ok(rows.every((r) => r.stage && r.round >= 1))
  const byStage = ctx.providers.taskUsage('task_agent_1')
  assert.ok(byStage.promptTokens >= 20)
  ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true })
})

test('预算耗尽:按本地证据收尾,不虚构结果', async () => {
  const forever = { action: 'search', searches: [{ query: '伊蕾娜 插画', mode: 'web', engines: ['bing-web'], reason: 'r' }] }
  const ctx = await setup([forever])
  const result = await runSearchAgent({
    providers: ctx.providers, prompt: '伊蕾娜 插画', conditions: CONDITIONS, intent: INTENT,
    tools: tools(() => [
      { engine: 'bing-web', page: 'https://a.example/elaina', url: 'https://a.example/elaina', title: '伊蕾娜 插画', snippet: '' },
      { engine: 'bing-web', page: 'https://b.example/mountain', url: 'https://b.example/mountain', title: 'mountain wallpaper', snippet: '' },
    ]),
    budgets: { maxRounds: 2 }, trace: { store: ctx.runs, runId: 'run_test3' },
  })
  ctx.mock.srv.close()
  assert.equal(result.rounds, 2)
  assert.equal(result.status, 'budget')
  assert.equal(result.accepted.length, 1)
  assert.equal(result.rejected.length, 1)
  ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true })
})

test('非法 JSON:提示重试;仍非法则安全收尾', async () => {
  const ctx = await setup(['这不是 JSON', { action: 'search', searches: [{ query: '伊蕾娜', mode: 'web', engines: ['bing-web'], reason: 'r' }] }, { action: 'finish', accepted: [], pending: [], rejected: [], summary: 'ok', limitations: [] }])
  const result = await runSearchAgent({
    providers: ctx.providers, prompt: '伊蕾娜 插画', conditions: CONDITIONS, intent: INTENT,
    tools: tools(() => [{ engine: 'bing-web', page: 'https://a.example/x', url: 'https://a.example/x', title: '伊蕾娜', snippet: '' }]),
    budgets: { maxRounds: 4 }, trace: { store: ctx.runs, runId: 'run_test4' },
  })
  ctx.mock.srv.close()
  assert.equal(result.rounds, 3, '第一条非法后应重试')
  assert.equal(result.status, 'done')
  ctx.db.close(); fs.rmSync(ctx.dir, { recursive: true, force: true })
})

test('网页搜索结果解析:Bing / DuckDuckGo', () => {
  const bing = parseBingWeb('<li class="b_algo"><h2><a href="https://a.example/x">伊蕾娜 插画</a></h2><p>作品介绍</p></li><li class="b_algo"><h2><a href="https://b.example/y">Other</a></h2></li>', 5)
  assert.equal(bing.length, 2)
  assert.equal(bing[0].url, 'https://a.example/x')
  assert.match(bing[0].title, /伊蕾娜/)
  const ddg = parseDdgWeb('<a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fc.example%2Fz">Elaina</a>', 5)
  assert.equal(ddg.length, 1)
  assert.equal(ddg[0].url, 'https://c.example/z')
  const wrapped = 'https://www.bing.com/ck/a?!&&p=abc&u=a1' + Buffer.from('https://real.example/page').toString('base64url') + '&ntb=1'
  assert.equal(unwrapBingUrl(wrapped), 'https://real.example/page')
})

test('NL create:使用 agent 结果建任务,保存轨迹与准入状态', async () => {
  const intentJson = JSON.stringify({ subject: '伊蕾娜', keywords: ['伊蕾娜'], exclude: [], styles: ['illustration'], mediaType: 'illustration', minWidth: 300, minHeight: 200, formats: [], language: 'zh', timeRange: null, locations: [], maxImages: 6, quality: 'high', relevanceThreshold: 0.35, notes: [] })
  const mock = await sequenceAI([intentJson])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-nl-'))
  const db = openDb(':memory:')
  const providers = new AIProviderManager({ db, secretFile: path.join(dir, 's') })
  providers.create({ name: 'mock', kind: 'cloud', baseUrl: 'http://127.0.0.1:' + mock.port + '/v1', model: 'm', apiKey: 'k' })
  const tasks = new TaskService({ db, events: new EventService(), fetcher: new Fetcher({ allowPrivate: true, retries: 0 }) })
  const runs = new AIRunStore(db)
  let capturedConditions = null
  const agentRunner = async (opts) => {
    capturedConditions = opts.conditions
    assert.equal(opts.intent.subject, '伊蕾娜')
    const cand = (id, url, domain, title, sources) => ({ id, url, domain, title, snippet: '', sources: sources || [] })
    return {
      runId: opts.trace.runId, status: 'done', rounds: 2, searches: 3, inspects: 1,
      usage: { promptTokens: 100, completionTokens: 40, totalTokens: 140 },
      accepted: [Object.assign(cand('cand_001', 'https://a.example/elaina', 'a.example', '伊蕾娜 插画', [{ engine: 'bing-web', query: '伊蕾娜 插画', rank: 1 }]), { reason: '标题命中' })],
      pending: [Object.assign(cand('cand_002', 'https://b.example/elaina', 'b.example', 'Elaina sketch'), { reason: '弱证据' })],
      rejected: [Object.assign(cand('cand_003', 'https://c.example/moth', 'c.example', 'moth'), { reason: '同名物种' })],
      candidates: [
        cand('cand_001', 'https://a.example/elaina', 'a.example', '伊蕾娜 插画'),
        cand('cand_002', 'https://b.example/elaina', 'b.example', 'Elaina sketch'),
        cand('cand_003', 'https://c.example/moth', 'c.example', 'moth'),
      ],
      queries: [{ q: '伊蕾娜 插画', mode: 'web', engines: ['bing-web'], reason: 'r' }],
      summary: '完成', limitations: [], mode: 'ai',
    }
  }
  const nl = new NLTaskService({ db, tasks, events: new EventService(), discoveries: new DiscoveryStore(db), providers, aiRuns: runs, agentRunner, enginesProvider: () => ['bing'], ctxProvider: () => ({}) })
  const out = await nl.create({ prompt: '伊蕾娜 插画', useAI: true, autoStart: false, overrides: { intent: { minWidth: 300, minHeight: 200, formats: [] } } })
  mock.srv.close()
  assert.equal(out.discovery.seeds.length, 1)
  assert.equal(out.discovery.seeds[0].url, 'https://a.example/elaina')
  assert.equal(out.discovery.accepted, 1)
  assert.equal(out.discovery.pending, 1)
  assert.equal(out.discovery.rejected, 1)
  assert.equal(out.task.config.agent.enabled, true)
  assert.equal(out.task.config.queries[0].kind, 'agent')
  assert.equal(capturedConditions.manual.minWidth, 300)
  const runsList = runs.byTask(out.task.id)
  assert.equal(runsList.length, 1)
  assert.equal(runsList[0].promptTokens, 100)
  const disc = nl.sources(out.task.id)
  assert.deepEqual(disc.map((d) => d.status).sort(), ['accept', 'pending', 'reject'])
  await tasks.close(1000)
  db.close(); fs.rmSync(dir, { recursive: true, force: true })
})
