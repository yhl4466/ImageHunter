import { spawn } from 'node:child_process'
import fs from 'node:fs'

const PORT = 8799
const BASE = 'http://127.0.0.1:' + PORT
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function api(pathname, opts) {
  const r = await fetch(BASE + pathname, Object.assign({ signal: AbortSignal.timeout(30000) }, opts || {}))
  const body = await r.json()
  if (!r.ok || body.ok === false) throw new Error(pathname + ' -> ' + r.status + ' ' + JSON.stringify(body.error || body))
  return body.data
}
async function post(pathname, payload) {
  return api(pathname, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload || {}) })
}
const child = spawn(process.execPath, ['server.mjs'], { cwd: process.cwd(), env: Object.assign({}, process.env, { PORT: String(PORT) }), stdio: ['ignore', 'pipe', 'pipe'] })
let logs = ''
child.stdout.on('data', (b) => { logs += String(b) })
child.stderr.on('data', (b) => { logs += String(b) })
const report = { startedAt: new Date().toISOString(), taskId: null, createMs: null, stages: [], status: null, stage: null, agent: null, discovery: null, funnel: null, coverage: null, usage: null, assets: null, downloads: [], activities: {}, errors: [] }

try {
  const t0 = Date.now()
  while (Date.now() - t0 < 30000) {
    try { const r = await fetch(BASE + '/api/system/health'); if (r.ok) break } catch { /* wait */ }
    await sleep(300)
  }
  const prompt = '伊蕾娜 魔女之旅 动漫 插画 同人图 官图 绘画作品'
  report.prompt = prompt
  const createStart = Date.now()
  const created = await post('/api/nl/tasks', {
    prompt,
    overrides: {
      intent: { subject: '伊蕾娜（魔女之旅）', keywords: ['伊蕾娜', '魔女之旅', '动漫', '插画', '同人图', '官图', '绘画作品'], exclude: [], minWidth: 0, minHeight: 0, formats: [], relevanceThreshold: 0.35 },
      maxImages: 12, maxDepth: 1, maxPages: 24, useBrowserFallback: false, autoDownload: true,
      agent: { maxRounds: 5, maxSearches: 20, maxInspects: 6, perSearch: 10, tokenBudget: 100000, timeoutMs: 300000 },
    },
  })
  report.createMs = Date.now() - createStart
  report.taskId = created.taskId || (created.task && created.task.id)
  report.initialStage = created.stage
  const taskId = report.taskId
  console.log('created', taskId, 'in', report.createMs + 'ms', 'stage', created.stage)

  let lastStage = ''
  const deadline = Date.now() + 8 * 60 * 1000
  let task = null
  while (Date.now() < deadline) {
    task = await api('/api/tasks/' + taskId)
    if (task.stage !== lastStage) {
      lastStage = task.stage
      report.stages.push({ at: new Date().toISOString(), stage: task.stage, status: task.status })
      console.log('stage', task.stage, task.status)
    }
    if (['COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED'].includes(task.status)) break
    if (task.stage === 'download' && task.running === false) {
      const st = await api('/api/tasks/' + taskId + '/stats')
      const dl = st.downloads || {}
      if (!dl.active && !(dl.queued > 0)) { await sleep(1500); task = await api('/api/tasks/' + taskId); if (['COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED'].includes(task.status)) break }
    }
    await sleep(1000)
  }
  report.status = task && task.status
  report.stage = task && task.stage
  report.task = task && { name: task.name, runId: task.runId, errorMessage: task.errorMessage }
  report.status = task && task.status

  const downloadDeadline = Date.now() + 150000
  while (Date.now() < downloadDeadline) {
    const st = await api('/api/tasks/' + taskId + '/stats')
    const a = st.assets || {}
    const dl = st.downloads || {}
    report.downloadState = { active: dl.active, queued: dl.queued, downloaded: a.downloaded || 0 }
    if ((a.downloaded || 0) >= 8) break
    if (dl.active === 0 && !(dl.queued > 0)) break
    await sleep(2000)
  }

  const diag = await api('/api/nl/tasks/' + taskId + '/diagnostics')
  report.agent = diag.agent
  report.discovery = { counts: diag.counts, funnel: diag.funnel, failure: diag.failure }
  report.funnel = diag.aiFunnel
  report.coverage = diag.coverage
  const trace = await api('/api/tasks/' + taskId + '/ai-trace')
  report.usage = trace.usage
  report.runs = trace.runs.length
  report.aiSteps = trace.runs.reduce((n, r) => n + (r.steps || []).length, 0)
  report.aiActions = trace.runs.flatMap((r) => (r.steps || []).filter((s) => s.action === 'chat' && s.response && s.response.action).map((s) => ({ round: s.round, action: s.response.action.action, searches: (s.response.action.searches || []).map((x) => x.query) })))

  const acts = []
  let cursor = 0
  for (let page = 0; page < 20; page++) {
    const d = await api('/api/tasks/' + taskId + '/activities?order=asc&limit=500&after=' + cursor)
    acts.push(...d.items)
    if (!d.hasMore || !d.nextCursor || d.nextCursor <= cursor) break
    cursor = d.nextCursor
  }
  report.activities = acts.reduce((m, x) => { m[x.type] = (m[x.type] || 0) + 1; return m }, {})
  const assets = await api('/api/assets?taskId=' + taskId + '&limit=200')
  report.assets = { total: assets.total, counts: assets.counts }
  report.downloads = assets.items.filter((a) => a.localPath).map((a) => ({ id: a.id, imageUrl: a.imageUrl, sourcePage: a.sourcePage, localPath: a.localPath, relevance: a.relevance, width: a.width, height: a.height, format: a.format }))
  report.assetSamples = assets.items.slice(0, 10).map((a) => ({ imageUrl: a.imageUrl, sourcePage: a.sourcePage, relevance: a.relevance, reviewFlag: a.reviewFlag, filteredReason: a.filteredReason, downloadStatus: a.downloadStatus }))
  report.logsTail = logs.split('\n').slice(-8).join('\n')
  fs.writeFileSync('docs/e2e-3.4.1-elaina.json', JSON.stringify(report, null, 2), 'utf8')
  console.log(JSON.stringify({ ok: true, taskId, status: report.status, stage: report.stage, coverage: report.coverage && report.coverage.totals, funnel: report.funnel, assets: report.assets, downloads: report.downloads.length, usage: report.usage }, null, 2))
} catch (err) {
  report.errors.push(String(err && err.stack || err))
  report.logsTail = logs.split('\n').slice(-30).join('\n')
  try { fs.writeFileSync('docs/e2e-3.4.1-elaina.json', JSON.stringify(report, null, 2), 'utf8') } catch { /* ignore */ }
  console.error('RUN FAILED', err)
  console.error(logs.split('\n').slice(-30).join('\n'))
  process.exitCode = 1
} finally {
  try { child.kill('SIGTERM') } catch { /* ignore */ }
  await sleep(1200)
}
