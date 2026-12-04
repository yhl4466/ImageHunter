import crypto from 'node:crypto'

export class DiscoveryStore {
  constructor(db) { this.db = db }

  add(entry) {
    const id = entry.id || 'disc_' + crypto.randomUUID().slice(0, 12)
    this.db.prepare(
      'INSERT INTO discoveries (id, task_id, prompt, domain, url, kind, score, reason, created_at, engine, query, rank, title, snippet, status, relevance) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      id, entry.taskId || null, entry.prompt || null, String(entry.domain || ''),
      entry.url || null, entry.kind || 'search', Number(entry.score || 0),
      JSON.stringify(entry.reason || {}), new Date().toISOString(),
      entry.engine || null, entry.query || null, entry.rank == null ? null : Number(entry.rank),
      entry.title || null, entry.snippet || null, entry.status || null,
      entry.relevance == null ? null : Number(entry.relevance)
    )
    return id
  }

  listByTask(taskId) {
    return this.db.prepare('SELECT * FROM discoveries WHERE task_id = ? ORDER BY score DESC, created_at ASC').all(String(taskId)).map((r) => {
      let reason = {}
      try { reason = JSON.parse(r.reason || '{}') } catch { reason = {} }
      return {
        id: r.id, taskId: r.task_id, domain: r.domain, url: r.url, kind: r.kind,
        score: Number(r.score), reason, createdAt: r.created_at,
        engine: r.engine || null, query: r.query || null, rank: r.rank == null ? null : Number(r.rank),
        title: r.title || null, snippet: r.snippet || null, status: r.status || 'legacy',
        relevance: r.relevance == null ? null : Number(r.relevance),
      }
    })
  }

  updateStatus(taskId, url, status, reasonText) {
    const r = this.db.prepare('UPDATE discoveries SET status = ?, reason = json_set(COALESCE(reason, \'{}\'), \'$.access\', ?) WHERE task_id = ? AND url = ?')
      .run(String(status), String(reasonText || ''), String(taskId), String(url))
    return r.changes
  }

  stats(taskId) {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM discoveries WHERE task_id = ? GROUP BY status').all(String(taskId))
    const out = {}
    for (const r of rows) out[r.status || 'unknown'] = Number(r.n)
    return out
  }

  listRecent(limit) {
    return this.db.prepare('SELECT * FROM discoveries ORDER BY created_at DESC LIMIT ?').all(Math.min(500, Number(limit) || 50)).map((r) => ({
      id: r.id, taskId: r.task_id, domain: r.domain, url: r.url, kind: r.kind, score: Number(r.score), createdAt: r.created_at,
    }))
  }
}
