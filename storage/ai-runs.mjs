import crypto from 'node:crypto'
import { redact } from './activity.mjs'

function safeJson(value, max) {
  try {
    const s = JSON.stringify(redact(value == null ? {} : value))
    return s.length <= max ? s : JSON.stringify({ _truncated: true, preview: s.slice(0, max - 40) })
  } catch { return '{}' }
}

/**
 * AI 运行轨迹存储(3.4)
 *
 * 一次任务可以有多轮 run;每个 run 下记录:
 *  - 模型请求/原始响应/解析后的 Action;
 *  - 工具输入与工具真实返回;
 *  - tokens / 延迟 / 缓存命中 / 错误。
 */
export class AIRunStore {
  constructor(db) { this.db = db }

  create(entry) {
    const e = entry || {}
    const id = 'run_' + crypto.randomUUID().slice(0, 12)
    this.db.prepare(
      'INSERT INTO ai_runs (id, task_id, status, mode, rounds, searches, inspects, prompt_tokens, completion_tokens, provider_id, model, summary, limitations, error, started_at, prompt_version, prompt_hash, outcome) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, e.taskId || null, e.status || 'running', e.mode || 'agent',
      0, 0, 0, 0, 0, e.providerId || null, e.model || null, null, null, null,
      new Date().toISOString(), e.promptVersion || null, e.promptHash || null, null)
    return id
  }

  linkTask(runId, taskId) {
    this.db.prepare('UPDATE ai_runs SET task_id = ? WHERE id = ?').run(String(taskId), String(runId))
  }

  step(entry) {
    const e = entry || {}
    this.db.prepare(
      'INSERT INTO ai_steps (run_id, round, stage, action, ok, request, response, raw_response, tool_input, tool_result, candidates, prompt_tokens, completion_tokens, latency_ms, cached, error, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(String(e.runId), Number(e.round || 0), e.stage || null, e.action || null,
      e.ok === false ? 0 : 1,
      e.request ? safeJson(e.request, 20000) : null,
      e.response ? safeJson(e.response, 20000) : null,
      e.rawResponse ? String(redact(String(e.rawResponse))).slice(0, 8000) : null,
      e.toolInput ? safeJson(e.toolInput, 20000) : null,
      e.toolResult ? safeJson(e.toolResult, 20000) : null,
      Number(e.candidates || 0), Number(e.promptTokens || 0), Number(e.completionTokens || 0),
      Number(e.latencyMs || 0), e.cached ? 1 : 0,
      e.error ? String(e.error).slice(0, 500) : null, new Date().toISOString())
    return Number(this.db.prepare('SELECT last_insert_rowid() AS id').get().id)
  }

  finish(runId, patch) {
    const p = patch || {}
    this.db.prepare(
      'UPDATE ai_runs SET status = ?, rounds = ?, searches = ?, inspects = ?, prompt_tokens = ?, completion_tokens = ?, summary = ?, limitations = ?, error = ?, finished_at = ?, outcome = ? WHERE id = ?'
    ).run(p.status || 'done', Number(p.rounds || 0), Number(p.searches || 0), Number(p.inspects || 0),
      Number(p.promptTokens || 0), Number(p.completionTokens || 0),
      p.summary ? String(p.summary).slice(0, 2000) : null,
      p.limitations ? JSON.stringify(p.limitations).slice(0, 4000) : null,
      p.error ? String(p.error).slice(0, 500) : null,
      new Date().toISOString(), p.outcome ? String(p.outcome).slice(0, 60) : null,
      String(runId))
  }

  get(runId) {
    const r = this.db.prepare('SELECT * FROM ai_runs WHERE id = ?').get(String(runId))
    if (!r) return null
    const run = this._row(r)
    run.steps = this.steps(runId).items
    return run
  }

  /** 增量读取:afterStep 之后新增的步骤,供前端轮询/断线恢复 */
  steps(runId, opts) {
    const o = opts || {}
    const after = Number(o.afterStep || 0)
    const limit = Math.max(1, Math.min(500, Number(o.limit) || 200))
    const rows = this.db.prepare('SELECT * FROM ai_steps WHERE run_id = ? AND id > ? ORDER BY id ASC LIMIT ?').all(String(runId), after, limit + 1)
    const hasMore = rows.length > limit
    const items = rows.slice(0, limit).map((s) => ({
      id: Number(s.id), round: Number(s.round), stage: s.stage, action: s.action, ok: !!s.ok,
      request: this._json(s.request), response: this._json(s.response), rawResponse: s.raw_response || null,
      toolInput: this._json(s.tool_input), toolResult: this._json(s.tool_result), candidates: Number(s.candidates),
      promptTokens: Number(s.prompt_tokens), completionTokens: Number(s.completion_tokens),
      latencyMs: Number(s.latency_ms), cached: !!s.cached, error: s.error, createdAt: s.created_at,
    }))
    return { items, hasMore, nextCursor: items.length ? items[items.length - 1].id : after }
  }

  byTask(taskId, opts) {
    const o = opts || {}
    const afterStep = Number(o.afterStep || 0)
    return this.db.prepare('SELECT * FROM ai_runs WHERE task_id = ? ORDER BY started_at ASC').all(String(taskId)).map((r) => {
      const run = this._row(r)
      run.steps = this.steps(r.id, { afterStep }).items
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
      promptVersion: r.prompt_version || null, promptHash: r.prompt_hash || null,
      outcome: r.outcome || null,
      startedAt: r.started_at, finishedAt: r.finished_at,
    }
  }
}
