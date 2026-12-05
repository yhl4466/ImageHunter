import test from 'node:test'
import assert from 'node:assert/strict'
import { buildToolCatalog } from '../search/tool-catalog.mjs'
import {
  createCoverage, recordSearchStart, recordSearchEnd, coverageReport, canonicalCategory,
  applyCoveragePlan, applyFinishCoverage, markBudgetExhausted, recordFinalStatus, recordInspect, normalizeCoverage, COVERAGE_STATUS,
} from '../ai/coverage.mjs'

function ctx(partial) { return Object.assign({ keys: {}, proxy: null, searx: '' }, partial || {}) }

test('工具目录:未配置Key/代理/SearXNG 的适配器不可用', () => {
  const bare = buildToolCatalog({ engineIds: ['bing', 'artstation', 'unsplash', 'wikimedia', 'searx'], ctx: ctx(), webIds: ['bing-web', 'searx-web'] })
  assert.equal(bare.byId.bing.available, true)
  assert.equal(bare.byId.artstation.available, false)
  assert.match(bare.byId.artstation.reason, /代理/)
  assert.equal(bare.byId.unsplash.available, false)
  assert.match(bare.byId.unsplash.reason, /API Key/)
  assert.equal(bare.byId.searx.available, false)
  assert.equal(bare.byId['searx-web'].available, false)
  assert.equal(bare.byId.wikimedia.available, true)
  assert.equal(bare.byId['bing-web'].available, true)
  const community = bare.categories.find((c) => c.id === 'image_community')
  assert.equal(community.hasTools, false, '只有不可用的创作社区适配器时不能算有工具')
  const full = buildToolCatalog({ engineIds: ['bing', 'artstation', 'unsplash', 'wikimedia', 'searx'], ctx: ctx({ keys: { unsplash: 'k' }, proxy: 'http://127.0.0.1:1', searx: 'http://searx.local' }), webIds: ['bing-web', 'searx-web'] })
  for (const id of ['artstation', 'unsplash', 'searx', 'searx-web']) assert.equal(full.byId[id].available, true, id)
})

test('覆盖状态:零结果=已搜索但不等于有效来源;未搜索结果不能标记已覆盖', () => {
  const catalog = buildToolCatalog({ engineIds: ['bing'], ctx: ctx(), webIds: ['bing-web'] })
  const state = createCoverage(catalog, { mediaType: 'illustration', styles: ['illustration'] })
  let rep = coverageReport(state, {})
  assert.equal(rep.directions.find((d) => d.id === 'image_general').status, COVERAGE_STATUS.AVAILABLE_UNSEARCHED)
  assert.ok(rep.gaps.some((g) => g.id === 'image_general'))
  assert.ok(rep.gaps.some((g) => g.id === 'web_general'))

  recordSearchStart(state, 'bing', 'image', 'test query', 1)
  recordSearchEnd(state, 'bing', 'image', { ok: true, rawResults: 0, newCandidates: 0, duplicates: 0 })
  let d = state.directions.find((x) => x.id === 'image_general')
  assert.equal(d.status, COVERAGE_STATUS.SEARCHED)
  assert.equal(d.zeroResultSearches, 1)
  assert.equal(d.accepted, 0)

  recordSearchStart(state, 'bing-web', 'web', 'page query', 1)
  recordSearchEnd(state, 'bing-web', 'web', { ok: true, rawResults: 10, newCandidates: 4, duplicates: 6 })
  rep = coverageReport(state, {})
  assert.equal(rep.totals.searched, 2)
  assert.equal(rep.gaps.length, 0)
  assert.equal(rep.providers.find((p) => p.id === 'bing-web').newCandidates, 4)
})

test('部分覆盖:同一方向一个引擎成功、一个失败 → partial', () => {
  const catalog = buildToolCatalog({ engineIds: ['bing', 'bing_all'], ctx: ctx(), webIds: [] })
  const state = createCoverage(catalog, { mediaType: 'photo' })
  recordSearchStart(state, 'bing', 'image', 'q', 1)
  recordSearchEnd(state, 'bing', 'image', { ok: true, rawResults: 10, newCandidates: 3 })
  recordSearchStart(state, 'bing_all', 'image', 'q', 1)
  recordSearchEnd(state, 'bing_all', 'image', { ok: false, error: 'HTTP 503' })
  const d = state.directions.find((x) => x.id === 'image_general')
  assert.equal(d.status, COVERAGE_STATUS.PARTIAL)
  assert.equal(d.searchOk, 1)
  assert.equal(d.searchFailed, 1)
})

test('不适用/无工具/预算不足分别记录;无工具不能算 gap', () => {
  const catalog = buildToolCatalog({ engineIds: ['bing'], ctx: ctx(), webIds: ['bing-web'] })
  const state = createCoverage(catalog, { mediaType: 'illustration' })
  applyFinishCoverage(state, { notApplicable: [{ category: 'open_archive', reason: '插画不需要馆藏' }] })
  let rep = coverageReport(state, {})
  assert.equal(state.directions.find((d) => d.id === 'open_archive').status, COVERAGE_STATUS.NOT_APPLICABLE)
  assert.ok(!rep.gaps.some((g) => g.id === 'open_archive'))
  assert.ok(rep.directions.find((d) => d.id === 'image_community').status === COVERAGE_STATUS.NO_TOOLS)

  const state2 = createCoverage(catalog, { mediaType: 'illustration' })
  markBudgetExhausted(state2, '预算耗尽')
  rep = coverageReport(state2, {})
  assert.equal(rep.gaps.length, 0)
  assert.ok(rep.directions.every((d) => d.status !== COVERAGE_STATUS.SEARCHED))
  assert.ok(rep.totals.budgetExhausted > 0)
})

test('预算未搜完不能抹掉已搜索事实;同一候选多引擎只计一次', () => {
  const catalog = buildToolCatalog({ engineIds: ['bing', 'bing_all'], ctx: ctx(), webIds: [] })
  const state = createCoverage(catalog, { mediaType: 'illustration' })
  recordSearchStart(state, 'bing', 'image', 'q', 1)
  recordSearchEnd(state, 'bing', 'image', { ok: true, rawResults: 10, newCandidates: 2 })
  applyFinishCoverage(state, { budgetLimited: [{ category: '通用图片搜索', reason: '预算耗尽' }] })
  const d = state.directions.find((x) => x.id === 'image_general')
  assert.equal(d.status, COVERAGE_STATUS.PARTIAL)
  assert.equal(d.searchOk, 1)
  assert.equal(d.accepted, 0)
  recordFinalStatus(state, { finalStatus: 'accept', sources: [{ engine: 'bing', mode: 'image' }, { engine: 'bing_all', mode: 'image' }] })
  recordInspect(state, { sources: [{ engine: 'bing', mode: 'image' }, { engine: 'bing_all', mode: 'image' }] }, true)
  assert.equal(d.accepted, 1, '同一候选两个同类别引擎不能重复计数')
  assert.equal(d.inspects, 1)
})

test('旧覆盖报告中的重复方向在展示时合并', () => {
  const cov = normalizeCoverage({
    directions: [
      { id: 'stock_api', label: '授权图库 API', applicable: false, hasTools: false, status: 'no-tools', providers: [], providersUsed: [], queries: [], errors: [] },
      { id: '授权图库 API', label: '授权图库 API', applicable: true, hasTools: false, status: 'no-tools', providers: [], providersUsed: [], queries: [], errors: [] },
    ],
    totals: { planned: 2 }, coverageRate: 0,
  })
  assert.equal(cov.directions.length, 1)
  assert.equal(cov.directions[0].id, 'stock_api')
  assert.equal(cov.totals.planned, 1)
  assert.equal(cov.directions[0].status, COVERAGE_STATUS.NOT_APPLICABLE)
})

test('AI 计划的中文标签归一化,不重复建方向;覆盖率只按有工具方向计算', () => {
  assert.equal(canonicalCategory('授权图库 API'), 'stock_api')
  assert.equal(canonicalCategory('授权图库API'), 'stock_api')
  assert.equal(canonicalCategory('通用图片搜索'), 'image_general')
  const catalog = buildToolCatalog({ engineIds: ['bing'], ctx: ctx(), webIds: ['bing-web'] })
  const state = createCoverage(catalog, { mediaType: 'illustration' })
  applyCoveragePlan(state, [{ category: '通用图片搜索', applicable: true }, { category: '授权图库 API', applicable: false }])
  assert.equal(state.directions.filter((d) => d.id === 'stock_api').length, 1)
  recordSearchStart(state, 'bing', 'image', 'q', 1)
  recordSearchEnd(state, 'bing', 'image', { ok: true, rawResults: 5, newCandidates: 2 })
  const rep = coverageReport(state, {})
  assert.equal(rep.totals.applicableWithTools, 2)
  assert.equal(rep.coverageRate, 0.5)
})

test('候选最终状态计入方向 accepted/rejected', () => {
  const catalog = buildToolCatalog({ engineIds: ['bing'], ctx: ctx(), webIds: [] })
  const state = createCoverage(catalog, { mediaType: 'illustration' })
  recordSearchStart(state, 'bing', 'image', 'q', 1)
  recordSearchEnd(state, 'bing', 'image', { ok: true, rawResults: 2, newCandidates: 2 })
  recordFinalStatus(state, { finalStatus: 'accept', sources: [{ engine: 'bing', mode: 'image' }] })
  recordFinalStatus(state, { finalStatus: 'reject', sources: [{ engine: 'bing', mode: 'image' }] })
  const d = state.directions.find((x) => x.id === 'image_general')
  assert.equal(d.accepted, 1)
  assert.equal(d.rejected, 1)
})
