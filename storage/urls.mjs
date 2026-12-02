export class UrlStore {
  constructor(db) { this.db = db }

  insert(row) {
    const r = this.db.prepare(
      'INSERT INTO urls (task_id, url, normalized_url, domain, parent_url, depth, priority, status, retry_count, discovered_at, fetched_at, next_at, error_message) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      row.taskId, row.url, row.normalizedUrl, row.domain || '', row.parentUrl || null,
      row.depth || 0, row.priority == null ? 50 : row.priority, row.status || 'pending',
      row.retryCount || 0, row.discoveredAt || new Date().toISOString(), row.fetchedAt || null,
      row.nextAt || 0, row.error || null
    )
    return Number(r.lastInsertRowid)
  }

  update(id, patch) {
    const map = {
      status: 'status', retryCount: 'retry_count', error: 'error_message',
      nextAt: 'next_at', fetchedAt: 'fetched_at', priority: 'priority', depth: 'depth',
    }
    const sets = []
    const params = []
    for (const [k, col] of Object.entries(map)) {
      if (patch[k] !== undefined) { sets.push(col + ' = ?'); params.push(patch[k]) }
    }
    if (!sets.length) return
    params.push(id)
    this.db.prepare('UPDATE urls SET ' + sets.join(', ') + ' WHERE id = ?').run(...params)
  }

  loadByTask(taskId) {
    return this.db.prepare('SELECT * FROM urls WHERE task_id = ? ORDER BY id ASC').all(String(taskId)).map((r) => ({
      id: Number(r.id),
      taskId: r.task_id,
      url: r.url,
      normalizedUrl: r.normalized_url,
      domain: r.domain,
      parentUrl: r.parent_url,
      depth: Number(r.depth),
      priority: Number(r.priority),
      status: r.status,
      retryCount: Number(r.retry_count),
      discoveredAt: r.discovered_at,
      fetchedAt: r.fetched_at,
      nextAt: Number(r.next_at),
      error: r.error_message,
    }))
  }

  /** 崩溃恢复:把 running 退回 pending,否则这些 URL 永远卡死 */
  resetRunning(taskId) {
    const r = this.db.prepare("UPDATE urls SET status = 'pending', fetched_at = NULL WHERE task_id = ? AND status = 'running'").run(String(taskId))
    return r.changes
  }

  stats(taskId) {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM urls WHERE task_id = ? GROUP BY status').all(String(taskId))
    const out = {}
    for (const r of rows) out[r.status] = Number(r.n)
    return out
  }

  queuePage(taskId, { status, limit, offset }) {
    const where = ['task_id = ?']
    const params = [String(taskId)]
    if (status) { where.push('status = ?'); params.push(status) }
    params.push(Math.min(500, Number(limit) || 100), Math.max(0, Number(offset) || 0))
    return this.db.prepare('SELECT * FROM urls WHERE ' + where.join(' AND ') + ' ORDER BY priority DESC, id ASC LIMIT ? OFFSET ?')
      .all(...params).map((r) => ({
        id: Number(r.id), url: r.url, normalizedUrl: r.normalized_url, domain: r.domain,
        parentUrl: r.parent_url, depth: Number(r.depth), priority: Number(r.priority),
        status: r.status, retryCount: Number(r.retry_count), fetchedAt: r.fetched_at, error: r.error_message,
      }))
  }
}
