import test from 'node:test'
import assert from 'node:assert/strict'
import { expandQueries } from '../ai/expand.mjs'
import { findSources } from '../discovery/source-finder.mjs'
import { openDb } from '../storage/db.mjs'
import { EventService } from '../services/event-service.mjs'
import { TaskService } from '../services/task-service.mjs'
import { NLTaskService } from '../services/nl-task-service.mjs'
import { DiscoveryStore } from '../storage/discoveries.mjs'
import { Fetcher } from '../core/fetcher.mjs'

const INTENT = { subject: '伊蕾娜', subjectTerms: ['伊蕾娜', 'elaina'], keywords: ['伊蕾娜', '魔女之旅'], styles: ['illustration'], exclude: [], excludeTerms: [], relevanceThreshold: 0.35, maxImages: 6 }

// 人工标注:标题含主体 => 相关(1),否则无关(0)
const ITEMS = [
  { page: 'https://a.example/elaina-art', title: '伊蕾娜 插画合集', url: 'https://a.example/1.jpg', label: 1 },
  { page: 'https://b.example/elaina-fanart', title: 'Elaina fanart gallery', url: 'https://b.example/2.jpg', label: 1 },
  { page: 'https://wikimedia.org/wiki/File:Glaucocharis_elaina', title: 'Glaucocharis elaina (moth)', url: 'https://wikimedia.org/3.jpg', label: 0 },
  { page: 'https://wallhaven.cc/w/abc', title: 'Random mountain wallpaper 4K', url: 'https://wallhaven.cc/4.jpg', label: 0 },
  { page: 'https://www.duitang.com/blog/?id=1', title: '风景壁纸合集', url: 'https://duitang.com/5.jpg', label: 0 },
  { page: 'https://www.mixyoushe.com/article/9', title: '摄影作品欣赏', url: 'https://mixyoushe.com/6.jpg', label: 0 },
  { page: 'https://c.example/elaina-sketch', title: 'Elaina sketch', url: 'https://c.example/7.jpg', label: 1 },
  { page: 'https://artstation.com/artwork/x', title: 'witch illustration', url: 'https://artstation.com/8.jpg', label: 0 },
]

function searchFnFor(items) {
  return async (engine, q) => ({ id: engine, ok: true, items: items.map((x) => ({ url: x.url, page: x.page, title: x.title })) })
}

test('新旧对照:3.2 的候选页精确率高于旧的宽泛查询+无准入', async () => {
  const searchFn = searchFnFor(ITEMS)
  const labelOf = new Map(ITEMS.map((x) => [x.page, x.label]))

  // 旧版:查询包含"魔女之旅/witch"等无主体扩展,结果全部直接当种子
  const legacyQueries = ['伊蕾娜', '魔女之旅', 'witch', 'illustration']
  const legacyResult = await findSources(INTENT, legacyQueries.map((q) => ({ q, includesSubject: q.includes('伊蕾娜') })), {
    engines: ['bing'], searchFn, perQuery: 20, maxSeeds: 5,
  })
  // 用旧行为模拟:不做准入,直接取前 5 个页面
  const legacyTop5 = []
  const seen = new Set()
  for (const c of legacyResult.candidates) {
    if (seen.has(c.url)) continue
    seen.add(c.url)
    legacyTop5.push(c.url)
    if (legacyTop5.length >= 5) break
  }
  const legacyHits = legacyTop5.filter((u) => labelOf.get(u) === 1).length

  // 新版:主体锁定查询 + 准入审查
  const queries = expandQueries(INTENT, { maxQueries: 5, rawPrompt: '伊蕾娜 插画' })
  const newResult = await findSources(INTENT, queries, { engines: ['bing'], searchFn, perQuery: 20, maxSeeds: 5 })
  const newTop5 = newResult.seeds.slice(0, 5).map((s) => s.url)
  const newHits = newTop5.filter((u) => labelOf.get(u) === 1).length

  const legacyP = legacyHits / 5
  const newP = newTop5.length ? newHits / newTop5.length : 0
  assert.ok(newP > legacyP, '新版精确率应更高: legacy=' + legacyP + ' new=' + newP)
  assert.ok(newP >= 0.9, '新版前 5 个种子应几乎全相关: ' + JSON.stringify(newTop5))
  assert.ok(!newTop5.some((u) => /wallhaven|duitang|mixyoushe/.test(u)), '无关站点不应进入种子')
  assert.ok(!newTop5.some((u) => /Glaucocharis/.test(u)))
})

test('没有通过准入的来源时如实报错,不凑数', async () => {
  const db = openDb(':memory:')
  const tasks = new TaskService({ db, events: new EventService(), fetcher: new Fetcher({ allowPrivate: true, retries: 0 }) })
  const finder = async () => ({
    queries: ['伊蕾娜'], engines: ['fake'], results: 3,
    candidates: [
      { url: 'https://x/1', domain: 'x', status: 'reject', relevance: 0, reasons: ['缺少主体证据'], engine: 'bing', query: '伊蕾娜', rank: 1, title: 'mountain', snippet: '' },
    ],
    accepted: [], seeds: [], pending: [], rejected: [], errors: [],
  })
  const nl = new NLTaskService({ db, tasks, events: new EventService(), discoveries: new DiscoveryStore(db), finder, enginesProvider: () => ['bing'], ctxProvider: () => ({}) })
  await assert.rejects(
    nl.create({ prompt: '伊蕾娜 插画', useAI: false, autoStart: false }),
    (err) => {
      assert.equal(err.statusCode, 422)
      assert.match(err.message, /准入审查/)
      assert.equal(err.details.rejected, 0)
      assert.ok(err.details.candidates >= 1)
      return true
    }
  )
  await tasks.close(1000)
  db.close()
})

test('访问状态与内容相关性分开记录', () => {
  const db = openDb(':memory:')
  const store = new DiscoveryStore(db)
  const t = 'task_x'
  db.prepare("INSERT INTO tasks (id, name, mode, status, config, stats, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(t, 'x', 'auto', 'RUNNING', '{}', '{}', new Date().toISOString(), new Date().toISOString())
  store.add({ taskId: t, domain: 'a.example', url: 'https://a.example/1', status: 'accept', relevance: 0.8, query: '伊蕾娜', engine: 'bing', rank: 1, title: '伊蕾娜' })
  const n = store.updateStatus(t, 'https://a.example/1', 'rate-limited', 'HTTP 429')
  assert.equal(n, 1)
  const row = store.listByTask(t)[0]
  assert.equal(row.status, 'rate-limited')
  assert.equal(row.relevance, 0.8, '访问失败不应改写内容相关性')
  assert.equal(row.reason.access, 'HTTP 429')
  db.close()
})
