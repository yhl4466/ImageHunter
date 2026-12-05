import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runSearchAgent } from '../ai/search-agent.mjs'
import { AIProviderManager } from '../ai/providers.mjs'
import { openDb } from '../storage/db.mjs'
import { buildToolCatalog } from '../search/tool-catalog.mjs'

function sequenceAI(replies) {
  let i = 0
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      for await (const c of req) { /* drain */ }
      const content = replies[Math.min(i, replies.length - 1)]
      i += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }))
    })
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }))
  })
}

const INTENT = {
  subject: '伊蕾娜（魔女之旅）',
  subjectTerms: ['伊蕾娜（魔女之旅）', 'elaina'],
  keywords: ['伊蕾娜', '魔女之旅', '插画', '同人图'],
  styles: ['anime', 'illustration'],
  mediaType: 'illustration',
  exclude: [],
}

test('准入漏斗:AI accepted/pending/rejected/unmentioned 与本地最终状态逐层可追踪', { timeout: 30000 }, async () => {
  const mock = await sequenceAI([
    {
      action: 'search',
      reason: '覆盖网页与图片来源',
      searches: [
        { query: 'Elaina Wandering Witch 伊蕾娜 魔女之旅', mode: 'web', engines: ['bing-web'], reason: '找来源页' },
        { query: 'Elaina Wandering Witch 伊蕾娜 魔女之旅 插画', mode: 'image', engines: ['bing'], reason: '找图片与来源页' },
      ],
    },
    { action: 'inspect', candidateIds: ['cand_004'], reason: '验证待定候选' },
    {
      action: 'finish',
      accepted: [
        { candidateId: 'cand_001', reason: '中文标题与作品明确' },
        { candidateId: 'cand_002', reason: 'AI 认为英文标题相关' },
        { candidateId: 'cand_003', reason: 'AI 认为相关' },
      ],
      pending: [{ candidateId: 'cand_004', reason: '需要页面确认' }],
      rejected: [{ candidateId: 'cand_006', reason: 'AI 认为不够相关' }],
      summary: '测试漏斗', limitations: [],
    },
  ])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-funnel-'))
  const db = openDb(':memory:')
  const providers = new AIProviderManager({ db, secretFile: path.join(dir, 's') })
  providers.create({ name: 'mock', kind: 'cloud', baseUrl: 'http://127.0.0.1:' + mock.port + '/v1', model: 'm', apiKey: 'k' })
  const catalog = buildToolCatalog({ engineIds: ['bing'], ctx: {}, webIds: ['bing-web'] })
  const items = [
    { page: 'https://a.example/1', url: 'https://a.example/1', title: '伊蕾娜 魔女之旅 插画', engine: 'bing' },
    { page: 'https://b.example/2', url: 'https://b.example/2', title: 'Elaina sketch', engine: 'bing' },
    { page: 'https://c.example/3', url: 'https://c.example/3', title: 'Elaina cosplay photos', engine: 'bing' },
    { page: 'https://d.example/4', url: 'https://d.example/4', title: 'Elaina - Wandering Witch fanart', engine: 'bing' },
    { page: 'https://e.example/5', url: 'https://e.example/5', title: 'random gallery', engine: 'bing' },
    { page: 'https://f.example/6', url: 'https://f.example/6', title: '伊蕾娜 魔女之旅 官方图', engine: 'bing' },
  ]
  const inspected = {
    'https://a.example/1': { title: '伊蕾娜 魔女之旅 插画', description: '伊蕾娜', text: '伊蕾娜 魔女之旅 插画' },
    'https://b.example/2': { title: 'Elaina sketch', description: '', text: 'Elaina sketch' },
    'https://c.example/3': { title: 'Elaina cosplay photos', description: '', text: 'Elaina cosplay' },
    'https://d.example/4': { title: 'Elaina - Wandering Witch', description: 'fanart', text: 'Elaina Wandering Witch fanart' },
  }
  const result = await runSearchAgent({
    providers, prompt: '伊蕾娜 魔女之旅 插画', conditions: { original: '伊蕾娜 魔女之旅 插画', effective: INTENT }, intent: INTENT,
    tools: {
      engines: { web: ['bing-web'], image: ['bing'] },
      catalog,
      search: async (mode, engine, query) => (mode === 'web' ? { ok: true, items: [] } : { ok: true, items }),
      inspect: async (url) => Object.assign({ ok: true, description: '', text: '', images: 1, links: 1, httpStatus: 200 }, inspected[url] || { title: 'unknown', text: '' }),
    },
    budgets: { maxRounds: 4, maxSearches: 10, maxInspects: 6, allowInspect: true },
  })
  mock.srv.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true })

  const byTitle = {}
  for (const c of result.candidateDetails) byTitle[c.title] = c
  assert.equal(byTitle['伊蕾娜 魔女之旅 插画'].finalStatus, 'accept')
  assert.equal(byTitle['Elaina sketch'].finalStatus, 'pending')
  assert.equal(byTitle['Elaina cosplay photos'].finalStatus, 'reject')
  assert.equal(byTitle['Elaina - Wandering Witch fanart'].finalStatus, 'accept', 'AI pending + 检查验证 → 本地接受')
  assert.equal(byTitle['random gallery'].finalStatus, 'pending')
  assert.equal(byTitle['伊蕾娜 魔女之旅 官方图'].finalStatus, 'reject', 'AI 拒绝保持拒绝,但保留本地冲突')
  assert.equal(byTitle['伊蕾娜 魔女之旅 官方图'].aiDecision, 'rejected')
  assert.equal(byTitle['伊蕾娜 魔女之旅 官方图'].localConflict, true)
  assert.equal(byTitle['Elaina sketch'].aiDecision, 'accepted')
  assert.equal(byTitle['Elaina sketch'].localDecision, 'pending')

  const f = result.funnel
  assert.equal(f.rawResults, 6)
  assert.equal(f.candidates, 6)
  assert.equal(f.aiAccepted, 3)
  assert.equal(f.aiPending, 1)
  assert.equal(f.aiRejected, 1)
  assert.equal(f.aiUnmentioned, 1)
  assert.equal(f.localAccepted, 2)
  assert.equal(f.localPending, 2)
  assert.equal(f.localRejected, 2)
  assert.equal(f.localDowngraded, 2)
  assert.equal(f.localPromoted, 1)
  assert.equal(f.finalSeeds, 2)
  assert.ok(result.coverage && result.coverage.totals.searched >= 2)
})
