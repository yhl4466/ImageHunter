export class LogStore {
  constructor(db) { this.db = db }

  add(entry) {
    const e = entry || {}
    this.db.prepare('INSERT INTO crawl_logs (task_id, url, level, event_type, message, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(e.taskId || null, e.url || null, e.level || 'info', e.eventType || null,
        String(e.message || '').slice(0, 2000), e.createdAt || new Date().toISOString())
  }

  list(opts) {
    const o = opts || {}
    const where = []
    const params = []
    if (o.taskId) { where.push('task_id = ?'); params.push(String(o.taskId)) }
    if (o.level) { where.push('level = ?'); params.push(String(o.level)) }
    if (o.eventType) { where.push('event_type = ?'); params.push(String(o.eventType)) }
    if (o.q) { where.push('(message LIKE ? OR url LIKE ?)'); const q = '%' + o.q + '%'; params.push(q, q) }
    const limit = Math.min(1000, Number(o.limit) || 200)
    const offset = Math.max(0, Number(o.offset) || 0)
    const items = this.db.prepare('SELECT * FROM crawl_logs' + (where.length ? ' WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY id DESC LIMIT ? OFFSET ?').all(...params, limit, offset).map((r) => ({
      id: Number(r.id), taskId: r.task_id, url: r.url, level: r.level,
      eventType: r.event_type, message: r.message, createdAt: r.created_at,
    }))
    const total = Number(this.db.prepare('SELECT COUNT(*) AS n FROM crawl_logs' + (where.length ? ' WHERE ' + where.join(' AND ') : ''))
      .get(...params).n)
    return { items, total }
  }

  purge(taskId) {
    return this.db.prepare('DELETE FROM crawl_logs WHERE task_id = ?').run(String(taskId)).changes
  }
}
