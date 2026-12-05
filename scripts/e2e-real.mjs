import { spawn } from 'node:child_process'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'

const PORT = 8799
const BASE = 'http://127.0.0.1:' + PORT
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitHealth(ms) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    try { const r = await fetch(BASE + '/api/system/health'); if (r.ok) return await r.json() } catch { /* wait */ }
    await sleep(300)
  }
  throw new Error('server not ready')
}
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
let originalSettings = null
const report = { startedAt: new Date().toISOString(), port: PORT, prompt: null, createMs: null, taskId: null, stages: [], status: null, stage: null, agent: null, usage: null, runs: 0, activities: 0, aiSteps: 0, discoveries: null, assets: null, downloads: [], errors: [], logsTail: '' }

try {
  const health = await waitHealth(30000)
  report.health = { version: health.version, node: health.node }

  originalSettings = await api('/api/system/config').then((c) => c.settings)
  await post('/api/config', { useProxy: false })

  const prompt = '找 4 张 red panda 的高清照片,不要插画,不要 cosplay'
  report.prompt = prompt
  const t0 = Date.now()
  const created = await post('/api/nl/tasks', {
    prompt,
    overrides: {
      intent: { subject: 'red panda', keywords: ['red panda', '小熊猫'], exclude: ['cosplay', 'illustration', '插画'], minWidth: 500, minHeight: 400, formats: [] },
      maxImages: 4,
      maxDepth: 1,
      maxPages: 30,
      useBrowserFallback: false,
      autoDownload: true,
      agent: { maxRounds: 4, maxSearches: 8, maxInspects: 4, perSearch: 10, tokenBudget: 80000, timeoutMs: 240000 },
    },
  })
  report.createMs = Date.now() - t0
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
      report.stages.push({ at: new Date().toISOString(), stage: task.stage, status: task.status, message: (task.stats && task.stats.stopReason) || '' })
      console.log('stage', task.stage, task.status)
    }
      if (['COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED'].includes(task.status)) break
    // 爬虫 Worker 已退出但仍停在 RUNNING:由服务端 stale 检测收尾,这里最多再等 30 秒
    if (task.stage === 'download' && task.running === false) {
      const st = await api('/api/tasks/' + taskId + '/stats')
      const dl = st.downloads || {}
      if (!dl.active && !(dl.queued > 0)) {
        await sleep(1500)
        task = await api('/api/tasks/' + taskId)
        if (['COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED'].includes(task.status)) break
      }
    }
    await sleep(1000)
  }
  report.status = task && task.status
  report.stage = task && task.stage
  report.task = task && { name: task.name, runId: task.runId, errorMessage: task.errorMessage, stageStartedAt: task.stageStartedAt }

  // 下载是异步队列:等图片下载完成、队列清空或超时
  const downloadDeadline = Date.now() + 180000
  while (Date.now() < downloadDeadline) {
    const st = await api('/api/tasks/' + taskId + '/stats')
    const a = st.assets || {}
    const dl = st.downloads || {}
    report.downloadState = { active: dl.active, queued: dl.queued, downloaded: a.downloaded || 0 }
    if ((a.downloaded || 0) >= 4) break
    if (dl.active === 0 && !(dl.queued > 0)) break
    await sleep(2000)
  }

  const acts = []
  let cursor = 0
  for (let page = 0; page < 20; page++) {
    const d = await api('/api/tasks/' + taskId + '/activities?order=asc&limit=500&after=' + cursor)
    acts.push(...d.items)
    if (!d.hasMore || !d.nextCursor || d.nextCursor <= cursor) break
    cursor = d.nextCursor
  }
  report.activities = acts.length
  report.activityTypes = acts.reduce((m, x) => { m[x.type] = (m[x.type] || 0) + 1; return m }, {})

  const diag = await api('/api/nl/tasks/' + taskId + '/diagnostics')
  report.discoveries = { counts: diag.counts, funnel: diag.funnel, failure: diag.failure, fallbackReason: diag.fallbackReason }
  report.agent = diag.agent || null

  const trace = await api('/api/tasks/' + taskId + '/ai-trace')
  report.usage = trace.usage
  report.runs = trace.runs.length
  report.aiSteps = trace.runs.reduce((n, r) => n + (r.steps || []).length, 0)
  report.aiActions = trace.runs.flatMap((r) => (r.steps || []).filter((s) => s.action === 'chat' && s.response && s.response.action).map((s) => ({ round: s.round, action: s.response.action.action, search: (s.response.action.searches || []).map((x) => x.query) }))).slice(0, 20)

  const assets = await api('/api/assets?taskId=' + taskId + '&limit=200')
  report.assets = { total: assets.total, counts: assets.counts }
  report.downloads = assets.items.filter((a) => a.localPath).map((a) => ({
    id: a.id, imageUrl: a.imageUrl, sourcePage: a.sourcePage, localPath: a.localPath,
    relevance: a.relevance, reviewFlag: a.reviewFlag, filteredReason: a.filteredReason,
    width: a.width, height: a.height, format: a.format,
  }))
  report.assetSamples = assets.items.slice(0, 12).map((a) => ({
    id: a.id, imageUrl: a.imageUrl, sourcePage: a.sourcePage, relevance: a.relevance,
    reviewFlag: a.reviewFlag, filteredReason: a.filteredReason, downloadStatus: a.downloadStatus,
    width: a.width, height: a.height, format: a.format, localPath: a.localPath,
  }))
  report.eventsSample = acts.filter((x) => ['ai:action', 'ai:search', 'search:end', 'ai:inspect', 'source:candidate', 'source:discovered', 'image:downloaded', 'task:completed'].includes(x.type)).slice(0, 40).map((x) => ({ type: x.type, stage: x.stage, status: x.status, message: x.message, at: x.at }))
  report.logsTail = logs.split('\n').slice(-12).join('\n')
  fs.writeFileSync('docs/e2e-3.4-real.json', JSON.stringify(report, null, 2), 'utf8')
  console.log(JSON.stringify({ ok: true, taskId, status: report.status, stage: report.stage, activities: report.activities, assets: report.assets, downloads: report.downloads.length, usage: report.usage, aiSteps: report.aiSteps }, null, 2))
} catch (err) {
  report.errors.push(String(err && err.stack || err))
  report.logsTail = logs.split('\n').slice(-30).join('\n')
  try { fs.writeFileSync('docs/e2e-3.4-real.json', JSON.stringify(report, null, 2), 'utf8') } catch { /* ignore */ }
  console.error('E2E FAILED', err)
  console.error(logs.split('\n').slice(-30).join('\n'))
  process.exitCode = 1
} finally {
  try { if (originalSettings) await post('/api/config', { useProxy: originalSettings.useProxy }) } catch { /* ignore */ }
  try { child.kill('SIGTERM') } catch { /* ignore */ }
  await sleep(1200)
}
