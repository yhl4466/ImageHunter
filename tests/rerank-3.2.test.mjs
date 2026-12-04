import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { rerankCandidates, applyRerank, validateRerankPayload } from '../ai/rerank.mjs'
import { AIProviderManager } from '../ai/providers.mjs'
import { openDb } from '../storage/db.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function mockAI(content, status) {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      for await (const c of req) { /* drain */ }
      res.writeHead(status || 200, { 'content-type': 'application/json' })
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

const INTENT = { subject: '伊蕾娜', subjectTerms: ['伊蕾娜', 'elaina'], keywords: ['伊蕾娜'], styles: ['illustration'], exclude: ['cosplay'], excludeTerms: ['cosplay'], minWidth: 300, minHeight: 200, formats: [] }
const CONDITIONS = { original: '伊蕾娜 插画', ai: INTENT, manual: { minWidth: 300, minHeight: 200 }, effective: INTENT }

test('AI 二次排序:结构校验与证据冲突降级', async () => {
  const good = await mockAI(JSON.stringify({ results: [
    { url: 'https://a.example/elaina', decision: 'accept', relevance: 0.9, matchedSubject: true, matched: ['伊蕾娜'], missing: [], excluded: [], reason: '标题含主体' },
    { url: 'https://b.example/mountain', decision: 'accept', relevance: 0.8, matchedSubject: false, matched: [], missing: ['主体'], excluded: [], reason: '模型误判' },
    { url: 'https://c.example/elaina-cosplay', decision: 'accept', relevance: 0.7, matchedSubject: true, matched: ['伊蕾娜'], missing: [], excluded: ['cosplay'], reason: '命中排除' },
  ] }))
  const { providers, db, dir } = makeProviders(good.port)
  const candidates = [
    { url: 'https://a.example/elaina', title: '伊蕾娜 插画', snippet: '', status: 'accept', relevance: 0.6 },
    { url: 'https://b.example/mountain', title: 'mountain wallpaper', snippet: '', status: 'accept', relevance: 0.5 },
    { url: 'https://c.example/elaina-cosplay', title: 'Elaina cosplay', snippet: '', status: 'accept', relevance: 0.5 },
  ]
  const r = await rerankCandidates({ providers, intent: INTENT, conditions: CONDITIONS, candidates })
  good.srv.close()
  assert.equal(r.applied, true)
  const byUrl = Object.fromEntries(r.items.map((i) => [i.url, i]))
  assert.equal(byUrl['https://a.example/elaina'].decision, 'accept')
  assert.equal(byUrl['https://b.example/mountain'].decision, 'pending', '缺主体证据必须降级')
  assert.equal(byUrl['https://c.example/elaina-cosplay'].decision, 'reject', '命中排除必须拒绝')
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

test('applyRerank 重建种子与待验证/拒绝列表', () => {
  const discovery = {
    candidates: [
      { url: 'https://a/1', domain: 'a', status: 'accept', relevance: 0.6, query: 'q', engine: 'e', rank: 1, title: 't' },
      { url: 'https://b/2', domain: 'b', status: 'accept', relevance: 0.5, query: 'q', engine: 'e', rank: 2, title: 't' },
    ],
    seeds: [{ url: 'https://a/1' }, { url: 'https://b/2' }],
    pending: [], rejected: [], accepted: [],
  }
  applyRerank(discovery, [
    { url: 'https://a/1', decision: 'accept', relevance: 0.9, reason: 'ok', matched: [] },
    { url: 'https://b/2', decision: 'pending', relevance: 0.4, reason: '证据不足', matched: [] },
  ])
  assert.equal(discovery.seeds.length, 1)
  assert.equal(discovery.seeds[0].url, 'https://a/1')
  assert.equal(discovery.pending.length, 1)
  assert.equal(discovery.reranked, true)
})

test('校验器丢弃未知 URL 与非法 decision', () => {
  const items = validateRerankPayload({ results: [
    { url: 'https://a/1', decision: 'accept', relevance: 2, matchedSubject: true },
    { url: 'https://unknown/9', decision: 'accept' },
    { url: 'https://a/1', decision: 'weird' },
  ] }, [{ url: 'https://a/1', title: '伊蕾娜' }], INTENT)
  assert.ok(items.length >= 1)
  assert.ok(items.every((i) => i.url === 'https://a/1'))
  assert.ok(items.every((i) => i.relevance <= 1))
})
