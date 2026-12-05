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

test('AI 过早 FINISH:系统按真实覆盖缺口要求继续搜索或说明原因', { timeout: 30000 }, async () => {
  const mock = await sequenceAI([
    { action: 'search', reason: '先搜图片', searches: [{ query: '伊蕾娜 魔女之旅 插画', mode: 'image', engines: ['bing'], reason: '图片' }] },
    { action: 'finish', accepted: [], pending: [], rejected: [], summary: '我觉得够了', limitations: [] },
    { action: 'finish', accepted: [], pending: [], rejected: [], summary: '网页方向不需要', limitations: [], coverage: { notApplicable: [{ category: 'web_general', reason: '仅需图片搜索' }] } },
  ])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-cov-'))
  const db = openDb(':memory:')
  const providers = new AIProviderManager({ db, secretFile: path.join(dir, 's') })
  providers.create({ name: 'mock', kind: 'cloud', baseUrl: 'http://127.0.0.1:' + mock.port + '/v1', model: 'm', apiKey: 'k' })
  const catalog = buildToolCatalog({ engineIds: ['bing'], ctx: {}, webIds: ['bing-web'] })
  const result = await runSearchAgent({
    providers, prompt: '伊蕾娜 插画', conditions: { original: '伊蕾娜 插画' },
    intent: { subject: '伊蕾娜', subjectTerms: ['伊蕾娜'], keywords: ['魔女之旅', '插画'], styles: ['illustration'], mediaType: 'illustration' },
    tools: {
      engines: { web: ['bing-web'], image: ['bing'] },
      catalog,
      search: async () => ({ ok: true, items: [{ page: 'https://a.example/1', url: 'https://a.example/1', title: '伊蕾娜 魔女之旅 插画', engine: 'bing' }] }),
      inspect: async () => ({ ok: true, title: '伊蕾娜 魔女之旅 插画', description: '', text: '', images: 1, links: 1 }),
    },
    budgets: { maxRounds: 4, maxSearches: 10, maxInspects: 4 },
  })
  mock.srv.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true })

  assert.equal(result.rounds, 3, '覆盖缺口应多走一轮,让 AI 继续搜索或解释')
  assert.equal(result.coverage.guardRounds, 1)
  const web = result.coverage.directions.find((d) => d.id === 'web_general')
  assert.ok(web)
  assert.equal(web.applicable, false)
  assert.equal(web.status, 'not-applicable')
  assert.match(web.reason, /仅需图片搜索/)
  assert.ok(result.coverage.totals.searched >= 1)
  assert.ok(result.coverage.totals.unsearched === 0)
})

test('预算耗尽:未搜索方向记录为 budget-exhausted,不谎报已覆盖', { timeout: 30000 }, async () => {
  const mock = await sequenceAI([
    { action: 'search', reason: '搜图片', searches: [{ query: '伊蕾娜 魔女之旅 插画', mode: 'image', engines: ['bing'], reason: '图片' }] },
    { action: 'finish', accepted: [], pending: [], rejected: [], summary: '预算用完', limitations: [] },
  ])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-cov2-'))
  const db = openDb(':memory:')
  const providers = new AIProviderManager({ db, secretFile: path.join(dir, 's') })
  providers.create({ name: 'mock', kind: 'cloud', baseUrl: 'http://127.0.0.1:' + mock.port + '/v1', model: 'm', apiKey: 'k' })
  const catalog = buildToolCatalog({ engineIds: ['bing'], ctx: {}, webIds: ['bing-web'] })
  const result = await runSearchAgent({
    providers, prompt: '伊蕾娜 插画', conditions: { original: '伊蕾娜 插画' },
    intent: { subject: '伊蕾娜', subjectTerms: ['伊蕾娜'], keywords: ['魔女之旅', '插画'], styles: ['illustration'], mediaType: 'illustration' },
    tools: {
      engines: { web: ['bing-web'], image: ['bing'] }, catalog,
      search: async () => ({ ok: true, items: [{ page: 'https://a.example/1', url: 'https://a.example/1', title: '伊蕾娜 魔女之旅 插画', engine: 'bing' }] }),
      inspect: async () => ({ ok: true, title: '伊蕾娜 魔女之旅 插画', description: '', text: '', images: 1, links: 1 }),
    },
    budgets: { maxRounds: 2, maxSearches: 1, maxInspects: 2 },
  })
  mock.srv.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true })
  const web = result.coverage.directions.find((d) => d.id === 'web_general')
  assert.equal(web.status, 'budget-exhausted')
  assert.ok(result.coverage.budgetLimited.includes('web_general'))
  assert.ok(result.coverage.totals.searched >= 1)
  assert.ok(result.coverage.totals.budgetExhausted >= 1)
})
