import crypto from 'node:crypto'

function parseJson(text, fallback) {
  try { return text ? JSON.parse(text) : fallback } catch { return fallback }
}

export class DiscoveryStore {
  constructor(db) { this.db = db }

  add(entry) {
    const e = entry || {}
    const id = e.id || 'disc_' + crypto.randomUUID().slice(0, 12)
    this.db.prepare(
      'INSERT INTO discoveries (id, task_id, prompt, domain, url, kind, score, reason, created_at, engine, query, rank, title, snippet, status, relevance, image_url, image_meta, evidence, inspected, ai_decision, local_decision, final_status, decision_trace) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      id, e.taskId || null, e.prompt || null, String(e.domain || ''),
      e.url || null, e.kind || 'search', Number(e.score || 0),
      JSON.stringify(e.reason || {}), new Date().toISOString(),
      e.engine || null, e.query || null, e.rank == null ? null : Number(e.rank),
      e.title || null, e.snippet || null, e.status || null,
      e.relevance == null ? null : Number(e.relevance),
      e.imageUrl || null,
      e.imageMeta ? JSON.stringify(e.imageMeta).slice(0, 8000) : null,
      e.evidence ? JSON.stringify(e.evidence).slice(0, 12000) : null,
      e.inspected ? JSON.stringify(e.inspected).slice(0, 12000) : null,
      e.aiDecision || null, e.localDecision || null, e.finalStatus || null,
      e.decisionTrace ? JSON.stringify(e.decisionTrace).slice(0, 16000) : null
    )
    return id
  }

  listByTask(taskId) {
    return this.db.prepare('SELECT * FROM discoveries WHERE task_id = ? ORDER BY score DESC, created_at ASC').all(String(taskId)).map((r) => ({
      id: r.id, taskId: r.task_id, domain: r.domain, url: r.url, kind: r.kind,
      score: Number(r.score), reason: parseJson(r.reason, {}), createdAt: r.created_at,
      engine: r.engine || null, query: r.query || null, rank: r.rank == null ? null : Number(r.rank),
      title: r.title || null, snippet: r.snippet || null, status: r.status || 'legacy',
      relevance: r.relevance == null ? null : Number(r.relevance),
      imageUrl: r.image_url || null,
      imageMeta: parseJson(r.image_meta, null),
      evidence: parseJson(r.evidence, null),
      inspected: parseJson(r.inspected, null),
      aiDecision: r.ai_decision || null,
      localDecision: r.local_decision || null,
      finalStatus: r.final_status || null,
      decisionTrace: parseJson(r.decision_trace, null),
    }))
  }

  updateStatus(taskId, url, status, reasonText) {
    const r = this.db.prepare('UPDATE discoveries SET status = ?, reason = json_set(COALESCE(reason, \'{}\'), \'$.access\', ?) WHERE task_id = ? AND url = ?')
      .run(String(status), String(reasonText || ''), String(taskId), String(url))
    return r.changes
  }

  setEvidence(taskId, url, evidence, inspected) {
    return this.db.prepare('UPDATE discoveries SET evidence = ?, inspected = ? WHERE task_id = ? AND url = ?')
      .run(JSON.stringify(evidence || {}), inspected ? JSON.stringify(inspected) : null, String(taskId), String(url)).changes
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
