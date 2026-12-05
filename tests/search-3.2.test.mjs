import test from 'node:test'
import assert from 'node:assert/strict'
import { expandQueries } from '../ai/expand.mjs'
import { findSources, reviewCandidate } from '../discovery/source-finder.mjs'
import { openDb } from '../storage/db.mjs'
import { EventService } from '../services/event-service.mjs'
import { TaskService } from '../services/task-service.mjs'
import { NLTaskService } from '../services/nl-task-service.mjs'
import { DiscoveryStore } from '../storage/discoveries.mjs'
import { Fetcher } from '../core/fetcher.mjs'

const INTENT = { subject: '伊蕾娜', keywords: ['伊蕾娜'], styles: ['illustration'], subjectTerms: ['伊蕾娜', 'elaina'], exclude: ['cosplay'], excludeTerms: ['cosplay'], relevanceThreshold: 0.35, maxImages: 6 }

test('查询生成:每条查询都必须包含核心主体', () => {
  const qs = expandQueries(INTENT, { maxQueries: 6, rawPrompt: '伊蕾娜 4K 插画,不要黑白' })
  assert.ok(qs.length >= 2)
  for (const q of qs) {
    assert.equal(q.includesSubject, true, '查询丢失主体: ' + q.q)
    assert.match(q.q, /伊蕾娜|elaina/i, '查询应包含主体或同义词: ' + q.q)
  }
  assert.ok(qs.some((q) => q.kind === 'legacy'), '应保留旧版对照查询')
})

test('候选准入:无主体证据的页面不进入种子,来源证据保留', async () => {
  const items = [
    { engine: 'bing', page: 'https://a.example/elaina-gallery', url: 'https://a.example/1.jpg', title: '伊蕾娜 插画合集' },
    { engine: 'bing', page: 'https://b.example/gallery', url: 'https://b.example/2.jpg', title: 'random mountain wallpapers', desc: 'travel photos' },
    { engine: 'bing', page: 'https://c.example/elaina', url: 'https://c.example/3.jpg', title: '伊蕾娜 同人插画', desc: 'witch illustration' },
    { engine: 'bing', page: 'https://e.example/latin', url: 'https://e.example/5.jpg', title: 'Elaina fanart', desc: 'latin only' },
    { engine: 'bing', page: 'https://d.example/elaina-cosplay', url: 'https://d.example/4.jpg', title: 'Elaina cosplay photos' },
  ]
  const searchFn = async (engine, q) => ({ id: engine, ok: true, items: items.filter((x) => q.toLowerCase().includes('elaina') || q.includes('伊蕾娜')) })
  const qs = expandQueries(INTENT, { maxQueries: 4, rawPrompt: '伊蕾娜 4K 插画' })
  const res = await findSources(INTENT, qs, { engines: ['bing'], searchFn, perQuery: 10, maxSeeds: 5 })
  assert.ok(res.candidates.length >= 3)
  const seedUrls = res.seeds.map((s) => s.url)
  assert.ok(seedUrls.includes('https://a.example/elaina-gallery'))
  assert.ok(seedUrls.includes('https://c.example/elaina'))
  assert.ok(!seedUrls.some((u) => u.includes('b.example')), '无主体证据的页面不应成为种子')
  assert.ok(!seedUrls.some((u) => u.includes('e.example')), '仅拉丁同义词的页面应待验证而非直接接受')
  assert.ok(!seedUrls.some((u) => u.includes('cosplay')), '命中排除词的页面不应成为种子')
  assert.ok(res.rejected.length >= 2)
  const seed = res.seeds[0]
  assert.ok(seed.provenance && seed.provenance.query && seed.provenance.engine === 'bing')
  assert.equal(seed.status, 'accept')
  assert.ok(!res.seeds.some((s) => s.url === 'https://b.example/'), '不允许用域名根 URL 凑数')
})

test('人工修改后按最终条件重建查询(不再沿用修改前的查询)', async () => {
  const db = openDb(':memory:')
  const tasks = new TaskService({ db, events: new EventService(), fetcher: new Fetcher({ allowPrivate: true, retries: 0 }) })
  let captured = null
  const fakeFinder = async (intent, queries) => {
    captured = { intent, queries }
    return {
      queries: queries.map((q) => q.q), engines: ['fake'], results: 1,
      candidates: [], accepted: [{ domain: 'a.example', relevance: 0.8 }],
      seeds: [{ url: 'https://a.example/gallery', domain: 'a.example', score: 0.8, status: 'accept', provenance: { query: queries[0].q } }],
      pending: [], rejected: [], errors: [],
    }
  }
  const nl = new NLTaskService({ db, tasks, events: new EventService(), discoveries: new DiscoveryStore(db), finder: fakeFinder, enginesProvider: () => ['bing'], ctxProvider: () => ({}) })
  const out = await nl.create({
    prompt: '伊蕾娜 插画', useAI: false, autoStart: false,
    overrides: { intent: { subject: '爱丽丝', keywords: ['爱丽丝', '仙境'], styles: ['illustration'], exclude: ['cosplay'], minWidth: 300, minHeight: 200, formats: [] } },
  })
  assert.equal(out.task.intent.subject, '爱丽丝')
  assert.equal(captured.intent.subject, '爱丽丝', 'finders 必须收到最终条件')
  const qs = captured.queries
  assert.ok(qs.length >= 2)
  for (const q of qs) {
    assert.match(q.q, /爱丽丝/, '查询必须包含最终主体: ' + q.q)
    assert.doesNotMatch(q.q, /伊蕾娜/, '不能沿用修改前的主体: ' + q.q)
    assert.equal(q.includesSubject, true)
  }
  assert.ok(qs.some((q) => q.kind === 'subject+work'), '关联作品应参与查询')
  assert.deepEqual(out.task.config.queries.map((q) => q.q), qs.map((q) => q.q), '保存的查询应与实际执行一致')
  assert.equal(out.task.config.minWidth, 300)
  assert.deepEqual(out.task.config.formats, [])
  await tasks.close(1000)
  db.close()
})


test('条件优先级:人工修改覆盖 AI,且只改指定字段', async () => {
  const db = openDb(':memory:')
  const tasks = new TaskService({ db, events: new EventService(), fetcher: new Fetcher({ allowPrivate: true, retries: 0 }) })
  const fakeFinder = async (intent, queries) => ({
    queries: queries.map((q) => q.q), engines: ['fake'], results: 1,
    candidates: [], accepted: [{ domain: 'a.example', relevance: 0.8 }],
    seeds: [{ url: 'https://a.example/gallery', domain: 'a.example', score: 0.8, status: 'accept', provenance: { query: queries[0].q } }],
    pending: [], rejected: [], errors: [],
  })
  const nl = new NLTaskService({ db, tasks, events: new EventService(), discoveries: new DiscoveryStore(db), finder: fakeFinder, enginesProvider: () => ['bing'], ctxProvider: () => ({}) })
  const out = await nl.create({
    prompt: '伊蕾娜 4K 插画,只要 PNG,不要黑白', useAI: false, autoStart: false,
    overrides: { intent: { minWidth: 300, minHeight: 200, formats: [], exclude: [] } },
  })
  assert.equal(out.task.intent.minWidth, 300)
  assert.equal(out.task.intent.minHeight, 200)
  assert.deepEqual(out.task.intent.formats, [])
  assert.deepEqual(out.task.intent.exclude, [])
  assert.equal(out.task.config.conditions.manual.minWidth, 300)
  assert.equal(out.task.config.conditions.original, '伊蕾娜 4K 插画,只要 PNG,不要黑白')
  assert.ok(out.task.config.conditions.ai, '应保留 AI 解析结果')
  assert.equal(out.task.config.minWidth, 300)
  assert.equal(out.task.config.minHeight, 200)
  assert.ok(out.queries.every((q) => q.includesSubject), '所有查询都必须包含主体')
  await tasks.close(1000)
  db.close()
})
