import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) })
    srv.on('error', reject)
  })
}

function startMockAI() {
  const state = { intent: 0, agent: [], raw: [] }
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      let body = ''
      for await (const c of req) body += c
      let payload = {}
      try { payload = JSON.parse(body) } catch { payload = {} }
      state.raw.push(payload)
      const sys = String(payload.messages && payload.messages[0] && payload.messages[0].content || '')
      let text
      if (sys.indexOf('图片采集需求解析器') >= 0) {
        state.intent += 1
        text = JSON.stringify({
          subject: '伊蕾娜', keywords: ['伊蕾娜', '魔女之旅'], exclude: [], styles: ['illustration'],
          mediaType: 'illustration', minWidth: 300, minHeight: 200, formats: [], language: 'zh', timeRange: null,
          locations: [], maxImages: 4, quality: 'high', relevanceThreshold: 0.35, notes: [],
        })
      } else {
        state.agent.push(sys)
        if (state.agent.length === 1) {
          text = JSON.stringify({
            action: 'search', reason: '需要先发现候选页面',
            searches: [{ query: '伊蕾娜 插画', mode: 'web', engines: ['bing-web'], reason: '主体+风格' }],
          })
        } else {
          text = JSON.stringify({ action: 'finish', accepted: [], pending: [], rejected: [], summary: '没有合格来源', limitations: ['测试'] })
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 12, completion_tokens: 6 } }))
    })
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, state }))
  })
}

async function waitJson(url, ms) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url)
      if (r.ok) return await r.json()
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('等待超时: ' + url)
}

test('真实服务器初始化:注入 searchFn 后仍然启动 AI Search Agent 并保存轨迹', { timeout: 120000 }, async (t) => {
  const mock = await startMockAI()
  const port = await freePort()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-srv-'))
  const dbFile = path.join(dir, 'test.db')
  const serverPath = path.resolve(process.cwd(), 'server.mjs')
  const child = spawn(process.execPath, [serverPath], {
    cwd: process.cwd(),
    env: Object.assign({}, process.env, { PORT: String(port), IH_DB: dbFile, IH_ALLOW_PRIVATE: '1' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stdout.on('data', (b) => { logs += String(b) })
  child.stderr.on('data', (b) => { logs += String(b) })
  t.after(() => {
    try { child.kill('SIGTERM') } catch { /* ignore */ }
    mock.srv.close()
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  const base = 'http://127.0.0.1:' + port
  await waitJson(base + '/api/system/health', 30000)

  const created = await fetch(base + '/api/ai/providers', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'mock', kind: 'cloud', baseUrl: 'http://127.0.0.1:' + mock.port + '/v1', model: 'm', apiKey: 'k' }),
  })
  assert.equal(created.status, 201, await created.text())

  const t0 = Date.now()
  const res = await fetch(base + '/api/nl/tasks', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: '伊蕾娜 4K 插画', overrides: { intent: { minWidth: 300 }, agent: { maxRounds: 2, maxSearches: 1 } }, autoStart: false }),
  })
  const createMs = Date.now() - t0
  const body = await res.json()
  assert.equal(res.status, 201, JSON.stringify(body))
  assert.ok(body.data.taskId, '创建接口必须立即返回 Task ID')
  assert.ok(createMs < 3000, '创建接口不应同步等待 AI 搜索,实际 ' + createMs + 'ms')
  const taskId = body.data.taskId

  // 等待后台流水线进入终态
  let taskBody = null
  const t1 = Date.now()
  while (Date.now() - t1 < 60000) {
    taskBody = await (await fetch(base + '/api/tasks/' + taskId)).json()
    const t2 = taskBody.data
    if (t2 && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(t2.status)) break
    await new Promise((r) => setTimeout(r, 300))
  }
  const task = taskBody.data
  assert.ok(task, '任务必须可查询')
  assert.equal(task.config.agent.enabled, true, '生产路径必须启用 AI Agent')
  assert.equal(task.config.agent.fallback, false, 'AI 正常完成时不得降级')
  assert.ok(task.runId, '任务必须关联 AI Run')
  assert.ok(mock.state.intent >= 1, '必须真实调用需求解析模型')
  assert.ok(mock.state.agent.length >= 1, '必须真实调用 Search Agent 模型')

  const acts = (await (await fetch(base + '/api/tasks/' + taskId + '/activities?order=asc&limit=500')).json()).data
  const types = acts.items.map((x) => x.type)
  for (const need of ['ai:started', 'ai:request', 'ai:action', 'search:start', 'ai:finish']) {
    assert.ok(types.includes(need), '缺少活动事件: ' + need + ' 实际=' + types.join(','))
  }
  assert.ok(!types.includes('nl:fallback'), 'AI 正常完成时不得出现降级事件')
  const actionEvent = acts.items.find((x) => x.type === 'ai:action')
  assert.ok(actionEvent && actionEvent.data && actionEvent.data.action, '必须保存结构化 Action')
  assert.equal(actionEvent.data.action.action, 'search')
  assert.equal(actionEvent.data.action.searches[0].engines[0], 'bing-web')

  const trace = (await (await fetch(base + '/api/tasks/' + taskId + '/ai-trace')).json()).data
  assert.equal(trace.runs.length, 1)
  assert.equal(trace.runs[0].taskId, taskId)
  assert.ok(trace.runs[0].steps.some((s) => s.action === 'chat' && s.rawResponse), '必须保存模型原始输出')
  assert.ok(trace.runs[0].steps.some((s) => s.action === 'chat' && s.response && s.response.action), '必须保存 Action JSON')
  assert.ok(trace.runs[0].steps.some((s) => String(s.action).indexOf('tool:') === 0 && s.toolInput && s.toolResult), '必须保存工具输入与真实结果')
  assert.ok(trace.usage.calls >= 2, 'token 统计必须归属到任务')
})
