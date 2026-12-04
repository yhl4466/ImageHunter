import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { openDb } from '../storage/db.mjs'
import { EventService } from '../services/event-service.mjs'
import { TaskService } from '../services/task-service.mjs'
import { NLTaskService } from '../services/nl-task-service.mjs'
import { DiscoveryStore } from '../storage/discoveries.mjs'
import { Fetcher } from '../core/fetcher.mjs'

function fixture() {
  const srv = http.createServer((req, res) => {
    const send = (b) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(b) }
    if (req.url === '/') return send('<a href="/cat1.html">c1</a><a href="/dog.html">d</a><img src="/img/cat-hero.jpg" alt="cat hero">')
    if (req.url === '/cat1.html') return send('<img src="/img/cat-1.jpg" alt="cute cat"><a href="/cat2.html">c2</a>')
    if (req.url === '/cat2.html') return send('<img src="/img/cat-2.jpg" alt="another cat sitting">')
    if (req.url === '/dog.html') return send('<img src="/img/dog.jpg" alt="a dog running">')
    res.writeHead(404); res.end('no')
  })
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })))
}

async function waitFor(fn, ms, label) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('等待超时: ' + label)
}

test('自然语言 → 来源发现 → 自动建任务 → 递归抓取 → 规则筛选', async (t) => {
  const site = await fixture()
  const db = openDb(':memory:')
  const events = new EventService()
  const tasks = new TaskService({ db, events, fetcher: new Fetcher({ allowPrivate: true, retries: 0 }) })
  const discoveries = new DiscoveryStore(db)
  const downloads = []
  tasks.onDownload = (payload) => downloads.push(payload.asset.imageUrl)

  const fakeFinder = async (intent, queries, opts) => {
    const seed = 'http://127.0.0.1:' + site.port + '/'
    return {
      queries: queries.map((q) => q.q),
      engines: ['fake'],
      results: 3,
      sources: [{ domain: '127.0.0.1', score: 6, known: false, lowValue: false, hits: 3, engines: ['fake'], seeds: [seed], titles: ['fixture'], reason: { hits: 3 } }],
      candidates: [{ url: seed, domain: '127.0.0.1', status: 'accept', relevance: 0.8, reasons: ['fixture'], engine: 'fake', query: 'q', rank: 1, title: 'fixture', snippet: '' }],
      accepted: [{ url: seed, domain: '127.0.0.1', status: 'accept', relevance: 0.8 }],
      pending: [], rejected: [],
      seeds: [{ url: seed, domain: '127.0.0.1', score: 6, status: 'accept', provenance: { query: 'q', engine: 'fake', rank: 1, title: 'fixture', snippet: '' } }],
      errors: [],
    }
  }

  const nl = new NLTaskService({
    db, tasks, events, discoveries, finder: fakeFinder,
    enginesProvider: () => ['fake'], ctxProvider: () => ({}),
  })

  t.after(async () => {
    await tasks.close(1500)
    site.srv.close()
    db.close()
  })

  const out = await nl.create({ prompt: '找 5 张猫的图片,不要狗', autoStart: true, useAI: false, overrides: { useBrowserFallback: false } })
  assert.equal(out.task.mode, 'auto')
  assert.equal(out.task.prompt, '找 5 张猫的图片,不要狗')
  assert.ok(out.task.intent && out.task.intent.subject.includes('猫'))
  assert.ok(out.task.config.seedUrls[0].includes('127.0.0.1'))
  assert.ok(out.task.config.domainScores['127.0.0.1'] > 0)
  assert.equal(out.discovery.sources.length, 1)
  assert.equal(out.meta.source, 'rules')

  await waitFor(() => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(nl.tasks.getTask(out.task.id).status), 20000, 'finish')
  const final = nl.tasks.getTask(out.task.id)
  assert.equal(final.status, 'COMPLETED', String(final.errorMessage || ''))

  const listed = nl.tasks.assets.list({ taskId: out.task.id, limit: 50 })
  // 默认策略:不相关的不入库(这轮的核心要求)
  assert.equal(listed.total, 3, '只应保留通过筛选的 3 张猫图,实际 ' + listed.total)
  assert.ok(!listed.items.some((a) => /dog/.test(a.imageUrl)), '被排除的图片不应入库')
  assert.ok(listed.items.every((a) => !a.filteredReason), '库里不应有被过滤记录')
  assert.ok(listed.items.every((a) => a.relevance != null && a.relevance > 0), '猫图应有相关性评分')

  assert.ok(downloads.every((u) => !/dog\.jpg/.test(u)), '被过滤的图片不应进入下载队列')
  assert.ok(downloads.length >= 3, '通过的图片应进入下载队列,实际 ' + downloads.length)

  const src = nl.sources(out.task.id)
  assert.equal(src.length, 1)
  assert.equal(src[0].domain, '127.0.0.1')

  // 前端预览接口:只解析不建任务
  const parsed = await nl.parse('20 张 4K 星空壁纸,不要有水印的', { useAI: false })
  assert.equal(parsed.intent.maxImages, 20)
  assert.ok(parsed.intent.minWidth >= 1920)
  assert.ok(parsed.intent.exclude.length >= 1)
  assert.ok(parsed.queries.length >= 1)
})

test('候选图片再多也不提前结束,直到拿到目标有效图片', async (t) => {
  const many = []
  for (let i = 0; i < 12; i++) many.push('<img src="/m' + i + '.jpg" alt="mountain landscape">')
  const site = http.createServer((req, res) => {
    const send = (b) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(b) }
    if (req.url === '/') return send('<h1>travel photos</h1>' + many.join('') + '<a href="/cats.html">cats</a>')
    if (req.url === '/cats.html') return send('<title>cat photos</title><h1>cat gallery</h1><p>' + 'cute cat photos collection. '.repeat(10) + '</p><img src="/cat1.jpg" alt="cute cat"><img src="/cat2.jpg" alt="sleeping cat">')
    res.writeHead(404); res.end('no')
  })
  await new Promise((r) => site.listen(0, '127.0.0.1', r))
  const port = site.address().port
  const db = openDb(':memory:')
  const tasks = new TaskService({ db, events: new EventService(), fetcher: new Fetcher({ allowPrivate: true, retries: 0 }) })
  const downloads = []
  tasks.onDownload = (p) => downloads.push(p.asset.imageUrl)
  const finder = async (intent, queries) => ({
    queries: queries.map((q) => q.q), engines: ['fake'], results: 2,
    sources: [{ domain: '127.0.0.1', score: 5, seeds: ['http://127.0.0.1:' + port + '/'], reason: {} }],
    seeds: [{ url: 'http://127.0.0.1:' + port + '/', domain: '127.0.0.1', score: 5 }], errors: [],
  })
  const nl = new NLTaskService({ db, tasks, events: new EventService(), discoveries: new DiscoveryStore(db), finder, enginesProvider: () => ['fake'], ctxProvider: () => ({}) })
  t.after(async () => { await tasks.close(1500); site.close(); db.close() })

  const out = await nl.create({ prompt: '找 2 张猫的图片', autoStart: true, useAI: false, overrides: { useBrowserFallback: false } })
  assert.equal(out.task.config.downloadLimit, 2)
  assert.ok(out.task.config.maxCandidates >= 20, '候选上限应远大于目标: ' + out.task.config.maxCandidates)
  await waitFor(() => ['COMPLETED', 'FAILED'].includes(nl.tasks.getTask(out.task.id).status), 20000, 'finish3')
  const final = nl.tasks.getTask(out.task.id)
  assert.equal(final.status, 'COMPLETED')
  assert.ok(final.stats.pagesFetched >= 2, '应继续抓到第二页,实际 ' + final.stats.pagesFetched)
  assert.equal(downloads.length, 2, '应拿到 2 张目标图,实际 ' + downloads.length)
  assert.notEqual(final.stats.stopReason, 'max-candidates', '不应因候选数量提前结束')
})


test('下载数量受用户要求约束', async (t) => {
  const site = await fixture()
  const db = openDb(':memory:')
  const events = new EventService()
  const tasks = new TaskService({ db, events, fetcher: new Fetcher({ allowPrivate: true, retries: 0 }) })
  const downloads = []
  tasks.onDownload = (p) => downloads.push(p.asset.imageUrl)
  const fakeFinder = async (intent, queries) => ({
    queries: queries.map((q) => q.q), engines: ['fake'], results: 1,
    sources: [{ domain: '127.0.0.1', score: 5, seeds: ['http://127.0.0.1:' + site.port + '/'], reason: {} }],
    seeds: [{ url: 'http://127.0.0.1:' + site.port + '/', domain: '127.0.0.1', score: 5 }], errors: [],
  })
  const nl = new NLTaskService({ db, tasks, events, discoveries: new DiscoveryStore(db), finder: fakeFinder, enginesProvider: () => ['fake'], ctxProvider: () => ({}) })
  t.after(async () => { await tasks.close(1500); site.srv.close(); db.close() })

  const out = await nl.create({ prompt: '找 2 张猫的图片', autoStart: true, useAI: false, overrides: { useBrowserFallback: false } })
  assert.equal(out.task.config.downloadLimit, 2)
  await waitFor(() => ['COMPLETED', 'FAILED'].includes(nl.tasks.getTask(out.task.id).status), 20000, 'finish2')
  const listed = nl.tasks.assets.list({ taskId: out.task.id, limit: 20 })
  assert.ok(listed.total >= 2, '至少入库已达到目标的图片,实际 ' + listed.total)
  assert.ok(downloads.length <= 2, '下载队列不应超过用户要求,实际 ' + downloads.length)
})
