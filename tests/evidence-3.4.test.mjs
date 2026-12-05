import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assessEntityEvidence } from '../discovery/entity-evidence.mjs'
import { runSearchAgent } from '../ai/search-agent.mjs'
import { openDb } from '../storage/db.mjs'
import { AIProviderManager } from '../ai/providers.mjs'
import { AIRunStore } from '../storage/ai-runs.mjs'

const INTENT = { subject: '伊蕾娜', subjectTerms: ['伊蕾娜', 'elaina'], keywords: ['伊蕾娜', '魔女之旅'], exclude: ['cosplay'], excludeTerms: ['cosplay'] }

test('已检查页面命中主体才 strong + verified;摘要命中但页面未确认只能 weak', () => {
  const verified = assessEntityEvidence({
    title: 'Elaina search result', snippet: 'some text', url: 'https://a.example/x',
    inspected: { ok: true, title: '伊蕾娜 魔女之旅 插画', description: '伊蕾娜 同人图', text: '伊蕾娜 作品页', imageAlts: ['伊蕾娜'] },
  }, INTENT)
  assert.equal(verified.strength, 'strong')
  assert.equal(verified.verified, true)

  const mismatch = assessEntityEvidence({
    title: '伊蕾娜 插画', snippet: '伊蕾娜 作品', url: 'https://b.example/x',
    inspected: { ok: true, title: 'mountain wallpaper', description: 'travel photos', text: 'rock and lake' },
  }, INTENT)
  assert.equal(mismatch.strength, 'weak')
  assert.equal(mismatch.contradiction, 'inspected-mismatch')
  assert.ok(mismatch.reasons.some((r) => /不一致|未确认/.test(r)))

  const snippetOnly = assessEntityEvidence({ title: 'gallery', snippet: '伊蕾娜 插画', url: 'https://c.example/x' }, INTENT)
  assert.equal(snippetOnly.strength, 'weak', '摘要命中不能直接 strong')
})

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
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }))
  })
}

test('AI 声称接受,但页面检查未确认主体 → 本地复核降级为待验证', { timeout: 20000 }, async () => {
  const mock = await sequenceAI([
    { action: 'search', searches: [{ query: '伊蕾娜 插画', mode: 'web', engines: ['bing-web'], reason: 'r' }] },
    { action: 'inspect', candidateIds: ['cand_001'], reason: '确认主体' },
    { action: 'finish', accepted: [{ candidateId: 'cand_001', reason: 'AI 认为相关' }], pending: [], rejected: [], summary: 'ok', limitations: [] },
  ])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-ev-'))
  const db = openDb(':memory:')
  const providers = new AIProviderManager({ db, secretFile: path.join(dir, 's') })
  providers.create({ name: 'mock', kind: 'cloud', baseUrl: 'http://127.0.0.1:' + mock.port + '/v1', model: 'm', apiKey: 'k' })
  const runs = new AIRunStore(db)
  const result = await runSearchAgent({
    providers, prompt: '伊蕾娜 插画', conditions: { original: '伊蕾娜 插画', effective: INTENT }, intent: INTENT,
    tools: {
      engines: { web: ['bing-web'], image: [] },
      search: async () => ({ ok: true, items: [{ url: 'https://a.example/x', title: '伊蕾娜 插画', snippet: '', engine: 'bing-web' }] }),
      inspect: async () => ({ ok: true, title: 'mountain wallpaper', description: 'travel', text: 'rock and lake', images: 0, links: 1 }),
    },
    budgets: { maxRounds: 4, maxInspects: 6 },
    taskId: 'task_ev_1', trace: { store: runs, runId: 'run_ev_1' },
  })
  mock.srv.close()
  assert.equal(result.accepted.length, 0, '未经页面确认的候选不能接受')
  assert.equal(result.pending.length, 1)
  assert.match(result.pending[0].reason, /证据不足|未确认/)
  const step = runs.steps('run_ev_1').items.find((s) => s.action === 'tool:search')
  assert.ok(step, '必须保存工具调用步骤')
  assert.ok(step.toolInput && step.toolResult, '必须保存工具输入与真实结果')
  const chat = runs.steps('run_ev_1').items.find((s) => s.action === 'chat')
  assert.ok(chat.rawResponse, '必须保存模型原始返回')
  assert.ok(chat.response && chat.response.action, '必须保存解析后的 Action JSON')
  db.close(); fs.rmSync(dir, { recursive: true, force: true })
})
