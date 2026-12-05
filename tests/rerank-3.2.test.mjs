import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { rerankCandidates, applyRerank, validateRerankPayload } from '../ai/rerank.mjs'
import { AIProviderManager } from '../ai/providers.mjs'
import { openDb } from '../storage/db.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function mockAI(content) {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      for await (const c of req) { /* drain */ }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 20 } }))
    })
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }))
  })
}

function makeProviders(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-rr-'))
  const db = openDb(':memory:')
  const providers = new AIProviderManager({ db, secretFile: path.join(dir, 's') })
  providers.create({ name: 'mock', kind: 'cloud', baseUrl: 'http://127.0.0.1:' + port + '/v1', model: 'm', apiKey: 'k' })
  return { providers, db, dir }
}

const INTENT = { subject: '伊蕾娜', subjectTerms: ['伊蕾娜', 'elaina'], keywords: ['伊蕾娜', '魔女之旅'], styles: ['illustration'], exclude: ['cosplay'], excludeTerms: ['cosplay'], minWidth: 0, minHeight: 0, formats: [] }
const CONDITIONS = { original: '伊蕾娜 插画', ai: INTENT, manual: null, effective: INTENT }

test('AI 不能把 pending 提升为 accept,也不能复活 reject', () => {
  const discovery = {
    candidates: [
      { url: 'https://latin.example/elaina', domain: 'latin.example', status: 'pending', title: 'Elaina sketch', snippet: '', relevance: 0.3 },
      { url: 'https://rej.example/x', domain: 'rej.example', status: 'reject', title: 'unrelated', snippet: '', relevance: 0 },
      { url: 'https://ok.example/elaina', domain: 'ok.example', status: 'accept', title: '伊蕾娜 插画', snippet: '', relevance: 0.6 },
    ],
    seeds: [{ url: 'https://ok.example/elaina' }], pending: [], rejected: [], accepted: [],
  }
  applyRerank(discovery, [
    { url: 'https://latin.example/elaina', decision: 'accept', relevance: 0.9, reason: '模型觉得像' },
    { url: 'https://rej.example/x', decision: 'accept', relevance: 0.9, reason: '模型反转' },
    { url: 'https://ok.example/elaina', decision: 'pending', relevance: 0.8, reason: '模型降级' },
  ], INTENT)
  const by = Object.fromEntries(discovery.candidates.map((c) => [c.url, c]))
  assert.equal(by['https://latin.example/elaina'].status, 'pending', 'pending 不得被 AI 提为 accept')
  assert.equal(by['https://rej.example/x'].status, 'reject', 'reject 不得被 AI 复活')
  assert.equal(by['https://ok.example/elaina'].status, 'pending', 'AI 可降级')
  assert.equal(discovery.seeds.length, 0, '降级后不应有种子')
})

test('本地排除词复核:即使 AI 忽略排除,也不能通过', () => {
  const discovery = {
    candidates: [{ url: 'https://x/1', domain: 'x', status: 'accept', title: '伊蕾娜 cosplay 合集', snippet: '', relevance: 0.6 }],
    seeds: [{ url: 'https://x/1' }], pending: [], rejected: [], accepted: [],
  }
  applyRerank(discovery, [{ url: 'https://x/1', decision: 'accept', relevance: 0.9, reason: '忽略排除' }], INTENT)
  assert.equal(discovery.candidates[0].status, 'reject')
  assert.equal(discovery.seeds.length, 0)
})

test('AI 正常重排:accept 保持、pending 降级(不升级)', async () => {
  const good = await mockAI(JSON.stringify({ results: [
    { url: 'https://a.example/elaina', decision: 'accept', relevance: 0.9, matched: ['伊蕾娜'] },
    { url: 'https://b.example/mountain', decision: 'pending', relevance: 0.4, missing: ['主体'] },
  ] }))
  const { providers, db, dir } = makeProviders(good.port)
  const candidates = [
    { url: 'https://a.example/elaina', title: '伊蕾娜 插画', snippet: '', status: 'accept', relevance: 0.6 },
    { url: 'https://b.example/mountain', title: 'mountain wallpaper', snippet: '', status: 'accept', relevance: 0.6 },
  ]
  const r = await rerankCandidates({ providers, intent: INTENT, conditions: CONDITIONS, candidates })
  good.srv.close()
  assert.equal(r.applied, true)
  const discovery = { candidates, seeds: candidates.map((c) => ({ url: c.url })), pending: [], rejected: [], accepted: [] }
  applyRerank(discovery, r.items, INTENT)
  assert.equal(discovery.candidates[0].status, 'accept')
  assert.equal(discovery.seeds.length, 1)
  db.close(); fs.rmSync(dir, { recursive: true, force: true })
})

test('AI 不可用/输出非法时保留规则判定', async () => {
  const bad = await mockAI('not json at all')
  const { providers, db, dir } = makeProviders(bad.port)
  const candidates = [{ url: 'https://a.example/elaina', title: '伊蕾娜', status: 'accept', relevance: 0.6 }]
  const r = await rerankCandidates({ providers, intent: INTENT, conditions: CONDITIONS, candidates })
  bad.srv.close()
  assert.equal(r.applied, false)
  db.close(); fs.rmSync(dir, { recursive: true, force: true })
  const r2 = await rerankCandidates({ providers: null, intent: INTENT, conditions: CONDITIONS, candidates })
  assert.equal(r2.applied, false)
})

test('结构校验:丢弃未知 URL、非法 decision、越界评分', () => {
  const items = validateRerankPayload({ results: [
    { url: 'https://a/1', decision: 'accept', relevance: 2 },
    { url: 'https://unknown/9', decision: 'accept' },
    { url: 'https://a/1', decision: 'weird' },
  ] }, [{ url: 'https://a/1', title: '伊蕾娜' }])
  assert.ok(items.length >= 1)
  assert.ok(items.every((i) => i.url === 'https://a/1'))
  assert.ok(items.every((i) => i.relevance <= 1))
})
