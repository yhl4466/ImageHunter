import crypto from 'node:crypto'

export class DiscoveryStore {
  constructor(db) { this.db = db }

  add(entry) {
    const id = entry.id || 'disc_' + crypto.randomUUID().slice(0, 12)
    this.db.prepare(
      'INSERT INTO discoveries (id, task_id, prompt, domain, url, kind, score, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      id, entry.taskId || null, entry.prompt || null, String(entry.domain || ''),
      entry.url || null, entry.kind || 'search', Number(entry.score || 0),
      JSON.stringify(entry.reason || {}), new Date().toISOString()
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
      }
    })
  }

  listRecent(limit) {
    return this.db.prepare('SELECT * FROM discoveries ORDER BY created_at DESC LIMIT ?').all(Math.min(500, Number(limit) || 50)).map((r) => ({
      id: r.id, taskId: r.task_id, domain: r.domain, url: r.url, kind: r.kind, score: Number(r.score), createdAt: r.created_at,
    }))
  }
}
