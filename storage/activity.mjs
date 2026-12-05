/**
 * 任务活动持久化(3.4)
 *
 * 所有 SSE 事件先落库,再广播:
 *  - 页面刷新 / 断线重连 / 服务重启后都能恢复完整历史;
 *  - event id 使用自增主键,天然全局单调,可直接作为 SSE Last-Event-ID;
 *  - 写入前做敏感信息脱敏(API Key / Cookie / Authorization 等)。
 */

import { stageLabel } from '../services/task-stages.mjs'

const SENSITIVE_KEY = /^(api[-_]?key|apikey|authorization|cookie|set[-_]?cookie|session|sessionid|session_id|password|passwd|secret|client[-_]?secret|access[-_]?token|refresh[-_]?token|id[-_]?token|credential|credentials)$/i
const VALUE_PATTERNS = [
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, 'Bearer [REDACTED]'],
  [/\b(?:api[_-]?key|token|secret|password)\s*[=:]\s*["']?[A-Za-z0-9._~+/-]{12,}/gi, '[REDACTED]'],
]

function scrubString(s) {
  let out = String(s)
  for (const [re, rep] of VALUE_PATTERNS) out = out.replace(re, rep)
  return out
}

/** 递归脱敏;数组/对象有深度与节点上限,避免异常结构拖垮事件写入 */
export function redact(value, depth) {
  const d = depth == null ? 0 : depth
  if (d > 6) return '[depth-limit]'
  if (value == null) return value
  if (typeof value === 'string') return scrubString(value.length > 4000 ? value.slice(0, 4000) + '…' : value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.slice(0, 40).map((v) => redact(v, d + 1))
  if (typeof value === 'object') {
    const out = {}
    let n = 0
    for (const [k, v] of Object.entries(value)) {
      if (n++ > 80) { out._truncated = true; break }
      if (SENSITIVE_KEY.test(k)) { out[k] = '[REDACTED]'; continue }
      out[k] = redact(v, d + 1)
    }
    return out
  }
  return String(value)
}

function safeJson(value, max) {
  try {
    const s = JSON.stringify(value == null ? {} : value)
    if (s.length <= max) return s
    return JSON.stringify({ _truncated: true, preview: s.slice(0, max - 40) })
  } catch {
    return '{}'
  }
}

function parseJson(text) {
  if (!text) return null
  try { return JSON.parse(text) } catch { return null }
}

export class ActivityStore {
  constructor(db, opts) {
    const o = opts || {}
    this.db = db
    this.limitPerTask = o.limitPerTask || 4000
    this.maxDataChars = o.maxDataChars || 20000
    this._sincePrune = new Map()
  }

  /** 写入一条活动;返回 {id, ...}。id 即全局 eventId */
  add(entry) {
    const e = entry || {}
    const safe = redact(e.data || {})
    const info = this.db.prepare(
      'INSERT INTO task_activities (task_id, run_id, stage, type, status, message, object_id, duration_ms, ok, error, data, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      e.taskId ? String(e.taskId) : null,
      e.runId ? String(e.runId) : null,
      e.stage ? String(e.stage).slice(0, 60) : null,
      String(e.type || 'event').slice(0, 80),
      e.status ? String(e.status).slice(0, 40) : null,
      e.message ? scrubString(String(e.message)).slice(0, 1000) : null,
      e.objectId ? String(e.objectId).slice(0, 500) : null,
      e.durationMs == null ? null : Math.max(0, Math.round(Number(e.durationMs) || 0)),
      e.ok == null ? null : (e.ok ? 1 : 0),
      e.error ? scrubString(String(e.error)).slice(0, 1000) : null,
      safeJson(safe, this.maxDataChars),
      e.at || new Date().toISOString()
    )
    const id = Number(info.lastInsertRowid)
    if (e.taskId) this._maybePrune(String(e.taskId))
    return { id, ...this._row({ id, task_id: e.taskId || null, run_id: e.runId || null, stage: e.stage || null, type: e.type, status: e.status || null, message: e.message || null, object_id: e.objectId || null, duration_ms: e.durationMs == null ? null : Math.round(Number(e.durationMs) || 0), ok: e.ok == null ? null : (e.ok ? 1 : 0), error: e.error || null, data: safeJson(safe, this.maxDataChars), created_at: e.at || new Date().toISOString() }) }
  }

  _maybePrune(taskId) {
    const n = (this._sincePrune.get(taskId) || 0) + 1
    if (n < 200) { this._sincePrune.set(taskId, n); return }
    this._sincePrune.set(taskId, 0)
    try { this.prune(taskId, this.limitPerTask) } catch { /* 归档失败不影响主流程 */ }
  }

  prune(taskId, keep) {
    const k = Math.max(100, Number(keep) || this.limitPerTask)
    return this.db.prepare(
      'DELETE FROM task_activities WHERE task_id = ? AND id NOT IN (SELECT id FROM task_activities WHERE task_id = ? ORDER BY id DESC LIMIT ?)'
    ).run(String(taskId), String(taskId), k).changes
  }

  lastId(taskId) {
    const r = taskId
      ? this.db.prepare('SELECT MAX(id) AS id FROM task_activities WHERE task_id = ?').get(String(taskId))
      : this.db.prepare('SELECT MAX(id) AS id FROM task_activities').get()
    return r && r.id ? Number(r.id) : 0
  }

  list(opts) {
    const o = opts || {}
    const where = []
    const params = []
    if (o.taskId) { where.push('task_id = ?'); params.push(String(o.taskId)) }
    if (o.runId) { where.push('run_id = ?'); params.push(String(o.runId)) }
    if (o.stage) { where.push('stage = ?'); params.push(String(o.stage)) }
    if (Array.isArray(o.types) && o.types.length) {
      where.push('type IN (' + o.types.map(() => '?').join(',') + ')')
      for (const t of o.types.slice(0, 30)) params.push(String(t))
    }
    if (o.after != null) { where.push('id > ?'); params.push(Number(o.after) || 0) }
    if (o.before != null) { where.push('id < ?'); params.push(Number(o.before) || 0) }
    if (o.sinceIso) { where.push('created_at >= ?'); params.push(String(o.sinceIso)) }
    const limit = Math.max(1, Math.min(1000, Number(o.limit) || 200))
    const order = o.order === 'desc' ? 'DESC' : 'ASC'
    const sql = 'SELECT * FROM task_activities' + (where.length ? ' WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY id ' + order + ' LIMIT ?'
    params.push(limit + 1)
    const rows = this.db.prepare(sql).all(...params)
    const hasMore = rows.length > limit
    const items = rows.slice(0, limit).map((r) => this._row(r))
    return { items, hasMore, nextCursor: items.length ? items[items.length - 1].eventId : (o.after || 0) }
  }

  count(taskId) {
    const r = taskId
      ? this.db.prepare('SELECT COUNT(*) AS n FROM task_activities WHERE task_id = ?').get(String(taskId))
      : this.db.prepare('SELECT COUNT(*) AS n FROM task_activities').get()
    return Number((r && r.n) || 0)
  }

  /** 阶段历史:每个阶段首次/最后出现时间,用于"阶段持续多久 / 是否停滞" */
  stageSummary(taskId) {
    return this.db.prepare(
      'SELECT stage, MIN(id) AS first_id, MAX(id) AS last_id, MIN(created_at) AS started_at, MAX(created_at) AS last_at, COUNT(*) AS n ' +
      'FROM task_activities WHERE task_id = ? AND stage IS NOT NULL GROUP BY stage ORDER BY first_id ASC'
    ).all(String(taskId)).map((r) => ({
      stage: r.stage, firstId: Number(r.first_id), lastId: Number(r.last_id),
      startedAt: r.started_at, lastAt: r.last_at, count: Number(r.n),
    }))
  }

  _row(r) {
    const data = parseJson(r.data)
    return {
      eventId: Number(r.id),
      id: Number(r.id),
      taskId: r.task_id || null,
      runId: r.run_id || null,
      stage: r.stage || null,
      stageLabel: r.stage ? stageLabel(r.stage) : null,
      type: r.type,
      status: r.status || null,
      message: r.message || null,
      objectId: r.object_id || null,
      durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
      ok: r.ok == null ? null : !!r.ok,
      error: r.error || null,
      data: data || {},
      at: r.created_at,
      createdAt: r.created_at,
    }
  }
}
