import crypto from 'node:crypto'

export const TASK_STATUS = {
  CREATED: 'CREATED',
  QUEUED: 'QUEUED',
  RUNNING: 'RUNNING',
  PAUSED: 'PAUSED',
  RESUMING: 'RESUMING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  INTERRUPTED: 'INTERRUPTED',
}

const ACTIVE = new Set([TASK_STATUS.RUNNING, TASK_STATUS.PAUSED, TASK_STATUS.RESUMING, TASK_STATUS.QUEUED, TASK_STATUS.INTERRUPTED])

function parseJson(text, fallback) {
  try { return JSON.parse(text) } catch { return fallback }
}

export function rowToTask(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    mode: row.mode,
    status: row.status,
    config: parseJson(row.config, {}),
    stats: parseJson(row.stats, {}),
    prompt: row.prompt || null,
    intent: parseJson(row.intent, null),
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
    errorMessage: row.error_message,
    stage: row.stage || null,
    stageStatus: row.stage_status || null,
    stageStartedAt: row.stage_started_at || null,
    stageUpdatedAt: row.stage_updated_at || null,
    runId: row.run_id || null,
    fallbackReason: row.fallback_reason || null,
  }
}

export class TaskStore {
  constructor(db) { this.db = db }

  create({ name, mode, config, status, prompt, intent }) {
    const id = 'task_' + crypto.randomUUID().slice(0, 12)
    const now = new Date().toISOString()
    this.db.prepare(
      'INSERT INTO tasks (id, name, mode, status, config, stats, prompt, intent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      id, String(name || mode || '未命名任务'), String(mode || 'site'), String(status || TASK_STATUS.CREATED),
      JSON.stringify(config || {}), '{}', prompt ? String(prompt).slice(0, 2000) : null,
      intent ? JSON.stringify(intent) : null, now, now
    )
    return this.get(id)
  }

  get(id) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(String(id))
    return rowToTask(row)
  }

  list(opts) {
    const o = opts || {}
    const where = []
    const params = []
    if (o.status) { where.push('status = ?'); params.push(o.status) }
    if (o.mode) { where.push('mode = ?'); params.push(o.mode) }
    if (o.active) { where.push("status IN ('RUNNING','PAUSED','RESUMING','QUEUED')") }
    const sql = 'SELECT * FROM tasks' + (where.length ? ' WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY created_at DESC LIMIT ? OFFSET ?'
    params.push(Math.min(500, Number(o.limit) || 50), Math.max(0, Number(o.offset) || 0))
    return this.db.prepare(sql).all(...params).map(rowToTask)
  }

  count() {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM tasks').get()
    return r ? Number(r.n) : 0
  }

  update(id, patch) {
    const map = {
      name: 'name', mode: 'mode', status: 'status', errorMessage: 'error_message',
      startedAt: 'started_at', completedAt: 'completed_at',
      stage: 'stage', stageStatus: 'stage_status', stageStartedAt: 'stage_started_at',
      stageUpdatedAt: 'stage_updated_at', runId: 'run_id', fallbackReason: 'fallback_reason',
    }
    const sets = []
    const params = []
    for (const [k, col] of Object.entries(map)) {
      if (patch[k] !== undefined) { sets.push(col + ' = ?'); params.push(patch[k]) }
    }
    if (patch.config !== undefined) { sets.push('config = ?'); params.push(JSON.stringify(patch.config)) }
    if (patch.stats !== undefined) { sets.push('stats = ?'); params.push(JSON.stringify(patch.stats)) }
    sets.push('updated_at = ?'); params.push(new Date().toISOString())
    params.push(String(id))
    this.db.prepare('UPDATE tasks SET ' + sets.join(', ') + ' WHERE id = ?').run(...params)
    return this.get(id)
  }

  /** 更新当前阶段;整体状态由调用方决定,阶段只描述"正在做什么" */
  setStage(id, stage, opts) {
    const o = opts || {}
    const now = new Date().toISOString()
    const cur = this.get(id)
    if (!cur) return null
    const patch = { stage, stageStatus: o.stageStatus || 'running', stageUpdatedAt: now }
    if (stage !== cur.stage || !cur.stageStartedAt) patch.stageStartedAt = now
    if (o.runId !== undefined) patch.runId = o.runId
    if (o.fallbackReason !== undefined) patch.fallbackReason = o.fallbackReason
    if (o.status) patch.status = o.status
    if (o.status === TASK_STATUS.RUNNING && !cur.startedAt) patch.startedAt = now
    if (o.status === TASK_STATUS.COMPLETED || o.status === TASK_STATUS.FAILED || o.status === TASK_STATUS.CANCELLED) patch.completedAt = now
    if (o.errorMessage !== undefined) patch.errorMessage = o.errorMessage
    return this.update(id, patch)
  }

  setStatus(id, status, errorMessage) {
    const now = new Date().toISOString()
    const patch = { status }
    if (errorMessage !== undefined) patch.errorMessage = errorMessage
    if (status === TASK_STATUS.RUNNING && !this.get(id).startedAt) patch.startedAt = now
    if (status === TASK_STATUS.COMPLETED || status === TASK_STATUS.FAILED || status === TASK_STATUS.CANCELLED) patch.completedAt = now
    return this.update(id, patch)
  }

  /** 服务启动时:找出需要恢复的任务,把崩溃遗留的 running URL 退回 pending */
  recoverable() {
    const rows = this.db.prepare("SELECT * FROM tasks WHERE status IN ('RUNNING','RESUMING','PAUSED','QUEUED') ORDER BY created_at ASC").all()
    return rows.map(rowToTask)
  }

  delete(id) {
    return this.db.prepare('DELETE FROM tasks WHERE id = ?').run(String(id)).changes
  }
}
