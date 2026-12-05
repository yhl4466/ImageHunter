import crypto from 'node:crypto'

export class AIRunStore {
  constructor(db) { this.db = db }

  create(entry) {
    const id = 'run_' + crypto.randomUUID().slice(0, 12)
    this.db.prepare(
      'INSERT INTO ai_runs (id, task_id, status, mode, rounds, searches, inspects, prompt_tokens, completion_tokens, provider_id, model, summary, limitations, error, started_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, entry.taskId || null, entry.status || 'running', entry.mode || 'agent',
      0, 0, 0, 0, 0, entry.providerId || null, entry.model || null, null, null, null,
      new Date().toISOString())
    return id
  }

  linkTask(runId, taskId) {
    this.db.prepare('UPDATE ai_runs SET task_id = ? WHERE id = ?').run(String(taskId), String(runId))
  }

  step(entry) {
    this.db.prepare(
      'INSERT INTO ai_steps (run_id, round, stage, action, ok, request, response, candidates, prompt_tokens, completion_tokens, latency_ms, cached, error, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(String(entry.runId), Number(entry.round || 0), entry.stage || null, entry.action || null,
      entry.ok === false ? 0 : 1,
      entry.request ? JSON.stringify(entry.request).slice(0, 20000) : null,
      entry.response ? JSON.stringify(entry.response).slice(0, 20000) : null,
      Number(entry.candidates || 0), Number(entry.promptTokens || 0), Number(entry.completionTokens || 0),
      Number(entry.latencyMs || 0), entry.cached ? 1 : 0,
      entry.error ? String(entry.error).slice(0, 500) : null, new Date().toISOString())
  }

  finish(runId, patch) {
    const p = patch || {}
    this.db.prepare(
      'UPDATE ai_runs SET status = ?, rounds = ?, searches = ?, inspects = ?, prompt_tokens = ?, completion_tokens = ?, summary = ?, limitations = ?, error = ?, finished_at = ? WHERE id = ?'
    ).run(p.status || 'done', Number(p.rounds || 0), Number(p.searches || 0), Number(p.inspects || 0),
      Number(p.promptTokens || 0), Number(p.completionTokens || 0),
      p.summary ? String(p.summary).slice(0, 2000) : null,
      p.limitations ? JSON.stringify(p.limitations).slice(0, 4000) : null,
      p.error ? String(p.error).slice(0, 500) : null,
      new Date().toISOString(), String(runId))
  }

  get(runId) {
    const r = this.db.prepare('SELECT * FROM ai_runs WHERE id = ?').get(String(runId))
    if (!r) return null
    return this._row(r)
  }

  byTask(taskId) {
    return this.db.prepare('SELECT * FROM ai_runs WHERE task_id = ? ORDER BY started_at DESC').all(String(taskId)).map((r) => {
      const run = this._row(r)
      run.steps = this.db.prepare('SELECT * FROM ai_steps WHERE run_id = ? ORDER BY id ASC').all(r.id).map((s) => ({
        id: s.id, round: Number(s.round), stage: s.stage, action: s.action, ok: !!s.ok,
        request: this._json(s.request), response: this._json(s.response), candidates: Number(s.candidates),
        promptTokens: Number(s.prompt_tokens), completionTokens: Number(s.completion_tokens),
        latencyMs: Number(s.latency_ms), cached: !!s.cached, error: s.error, createdAt: s.created_at,
      }))
      return run
    })
  }

  _json(s) { try { return s ? JSON.parse(s) : null } catch { return null } }

  _row(r) {
    return {
      id: r.id, taskId: r.task_id, status: r.status, mode: r.mode,
      rounds: Number(r.rounds), searches: Number(r.searches), inspects: Number(r.inspects),
      promptTokens: Number(r.prompt_tokens), completionTokens: Number(r.completion_tokens),
      totalTokens: Number(r.prompt_tokens) + Number(r.completion_tokens),
      providerId: r.provider_id, model: r.model, summary: r.summary,
      limitations: this._json(r.limitations), error: r.error,
      startedAt: r.started_at, finishedAt: r.finished_at,
    }
  }
}
