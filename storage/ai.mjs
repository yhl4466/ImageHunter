import crypto from 'node:crypto'
import { encrypt, decrypt, maskKey } from './secret.mjs'

/**
 * AI Provider 配置存储。API Key 加密后落库,对外只返回 hasKey / keyHint。
 */
export class AIConfigStore {
  constructor(db, opts) {
    this.db = db
    this.secretFile = (opts && opts.secretFile) || null
  }

  _rowToPublic(r) {
    if (!r) return null
    let meta = {}
    try { meta = JSON.parse(r.meta || '{}') } catch { meta = {} }
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      baseUrl: r.base_url,
      model: r.model,
      enabled: !!r.enabled,
      isDefault: !!r.is_default,
      temperature: Number(r.temperature),
      timeoutMs: Number(r.timeout_ms),
      hasKey: !!r.api_key_enc,
      keyHint: r.api_key_enc ? (meta.keyHint || '****') : '',
      lastStatus: r.last_status || null,
      lastCheckedAt: r.last_checked_at || null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  list() {
    return this.db.prepare('SELECT * FROM ai_providers ORDER BY is_default DESC, created_at ASC').all().map((r) => this._rowToPublic(r))
  }

  get(id) {
    return this._rowToPublic(this.db.prepare('SELECT * FROM ai_providers WHERE id = ?').get(String(id)))
  }

  /** 内部使用:带解密后的密钥,绝不直接返回给 HTTP 层 */
  getRaw(id) {
    const r = this.db.prepare('SELECT * FROM ai_providers WHERE id = ?').get(String(id))
    if (!r) return null
    return Object.assign(this._rowToPublic(r), { apiKey: decrypt(r.api_key_enc, this.secretFile) })
  }

  getDefaultRaw() {
    const r = this.db.prepare('SELECT * FROM ai_providers WHERE is_default = 1 AND enabled = 1 LIMIT 1').get()
    return r ? this.getRaw(r.id) : null
  }

  create(input) {
    const now = new Date().toISOString()
    const id = 'ai_' + crypto.randomUUID().slice(0, 12)
    const kind = input.kind === 'local' ? 'local' : 'cloud'
    const isDefault = input.isDefault ? 1 : 0
    const apiKeyEnc = encrypt(input.apiKey || '', this.secretFile)
    this.db.prepare(
      'INSERT INTO ai_providers (id, name, kind, base_url, model, api_key_enc, enabled, is_default, temperature, timeout_ms, meta, created_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      id, String(input.name || (kind === 'local' ? '本地模型' : '云端模型')), kind,
      String(input.baseUrl || ''), String(input.model || ''),
      apiKeyEnc, input.enabled === false ? 0 : 1, isDefault,
      Number(input.temperature == null ? 0.2 : input.temperature),
      Number(input.timeoutMs || 30000),
      JSON.stringify({ keyHint: maskKey(input.apiKey || '') }), now, now
    )
    if (isDefault) this._clearOtherDefaults(id)
    // 第一个配置自动成为默认
    if (!this.db.prepare('SELECT id FROM ai_providers WHERE is_default = 1').get()) this.setDefault(id)
    return this.get(id)
  }

  _clearOtherDefaults(keepId) {
    this.db.prepare('UPDATE ai_providers SET is_default = 0 WHERE id <> ?').run(String(keepId))
  }

  update(id, patch) {
    const cur = this.getRaw(id)
    if (!cur) return null
    const sets = []
    const params = []
    const assign = (col, value) => { sets.push(col + ' = ?'); params.push(value) }
    if (patch.name !== undefined) assign('name', String(patch.name).slice(0, 80))
    if (patch.kind !== undefined) assign('kind', patch.kind === 'local' ? 'local' : 'cloud')
    if (patch.baseUrl !== undefined) assign('base_url', String(patch.baseUrl).trim())
    if (patch.model !== undefined) assign('model', String(patch.model).trim())
    if (patch.timeoutMs !== undefined) assign('timeout_ms', Math.max(1000, Math.min(180000, Number(patch.timeoutMs) || 30000)))
    if (patch.temperature !== undefined) assign('temperature', Math.max(0, Math.min(2, Number(patch.temperature) || 0)))
    if (patch.enabled !== undefined) assign('enabled', patch.enabled ? 1 : 0)
    if (patch.apiKey !== undefined) {
      assign('api_key_enc', encrypt(String(patch.apiKey || ''), this.secretFile))
      assign('meta', JSON.stringify({ keyHint: maskKey(patch.apiKey || '') }))
    }
    if (patch.lastStatus !== undefined) assign('last_status', patch.lastStatus ? String(patch.lastStatus).slice(0, 200) : null)
    if (patch.lastCheckedAt !== undefined) assign('last_checked_at', patch.lastCheckedAt || null)
    assign('updated_at', new Date().toISOString())
    params.push(String(id))
    this.db.prepare('UPDATE ai_providers SET ' + sets.join(', ') + ' WHERE id = ?').run(...params)
    if (patch.isDefault === true) this.setDefault(id)
    return this.get(id)
  }

  setDefault(id) {
    if (!this.get(id)) return null
    this._clearOtherDefaults(id)
    this.db.prepare('UPDATE ai_providers SET is_default = 1, updated_at = ? WHERE id = ?').run(new Date().toISOString(), String(id))
    return this.get(id)
  }

  remove(id) {
    const n = this.db.prepare('DELETE FROM ai_providers WHERE id = ?').run(String(id)).changes
    if (n) {
      const first = this.db.prepare('SELECT id FROM ai_providers WHERE enabled = 1 ORDER BY created_at ASC LIMIT 1').get()
      if (first) this.setDefault(first.id)
    }
    return n
  }

  recordUsage(entry) {
    this.db.prepare(
      'INSERT INTO ai_usage (provider_id, purpose, ok, prompt_tokens, completion_tokens, latency_ms, error, created_at, task_id, stage, round, cached, run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      entry.providerId || null, entry.purpose || null, entry.ok ? 1 : 0,
      Number(entry.promptTokens || 0), Number(entry.completionTokens || 0),
      Number(entry.latencyMs || 0), entry.error ? String(entry.error).slice(0, 300) : null,
      new Date().toISOString(), entry.taskId || null, entry.stage || null,
      entry.round == null ? null : Number(entry.round), entry.cached ? 1 : 0,
      entry.runId || null
    )
  }

  usageSummary() {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS calls, COALESCE(SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END),0) AS okCalls, " +
      'COALESCE(SUM(prompt_tokens),0) AS promptTokens, COALESCE(SUM(completion_tokens),0) AS completionTokens ' +
      'FROM ai_usage'
    ).get()
    const byProvider = this.db.prepare(
      'SELECT provider_id, COUNT(*) AS calls, SUM(CASE WHEN cached = 0 THEN 1 ELSE 0 END) AS apiCalls, COALESCE(SUM(prompt_tokens),0) AS pt, COALESCE(SUM(completion_tokens),0) AS ct FROM ai_usage GROUP BY provider_id'
    ).all().map((r) => ({ providerId: r.provider_id, calls: Number(r.calls), apiCalls: Number(r.apiCalls || 0), promptTokens: Number(r.pt), completionTokens: Number(r.ct) }))
    const cachedRow = this.db.prepare('SELECT COUNT(*) AS n FROM ai_usage WHERE cached = 1').get()
    return {
      calls: Number(row.calls || 0),
      apiCalls: Number(row.calls || 0) - Number(cachedRow.n || 0),
      cachedCalls: Number(cachedRow.n || 0),
      okCalls: Number(row.okCalls || 0),
      failedCalls: Number(row.calls || 0) - Number(row.okCalls || 0),
      promptTokens: Number(row.promptTokens || 0),
      completionTokens: Number(row.completionTokens || 0),
      byProvider,
    }
  }

  taskUsage(taskId) {
    const row = this.db.prepare('SELECT COUNT(*) AS calls, COALESCE(SUM(prompt_tokens),0) AS pt, COALESCE(SUM(completion_tokens),0) AS ct FROM ai_usage WHERE task_id = ?').get(String(taskId))
    const byStage = this.db.prepare('SELECT stage, COUNT(*) AS calls, SUM(CASE WHEN cached = 0 THEN 1 ELSE 0 END) AS apiCalls, COALESCE(SUM(prompt_tokens),0) AS pt, COALESCE(SUM(completion_tokens),0) AS ct FROM ai_usage WHERE task_id = ? GROUP BY stage').all(String(taskId))
      .map((r) => ({ stage: r.stage || 'unknown', calls: Number(r.calls), apiCalls: Number(r.apiCalls || 0), promptTokens: Number(r.pt), completionTokens: Number(r.ct) }))
    const cachedRow = this.db.prepare('SELECT COUNT(*) AS n FROM ai_usage WHERE task_id = ? AND cached = 1').get(String(taskId))
    return {
      calls: Number(row.calls || 0),
      apiCalls: Number(row.calls || 0) - Number(cachedRow.n || 0),
      cachedCalls: Number(cachedRow.n || 0),
      promptTokens: Number(row.pt || 0), completionTokens: Number(row.ct || 0), byStage,
    }
  }

  cacheGet(key) {
    const row = this.db.prepare('SELECT value, expires_at FROM ai_cache WHERE key = ?').get(String(key))
    if (!row) return null
    if (row.expires_at && Number(row.expires_at) < Date.now()) {
      this.db.prepare('DELETE FROM ai_cache WHERE key = ?').run(String(key))
      return null
    }
    try { return JSON.parse(row.value) } catch { return null }
  }

  cacheSet(key, value, ttlMs) {
    this.db.prepare('INSERT OR REPLACE INTO ai_cache (key, value, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(String(key), JSON.stringify(value), new Date().toISOString(), Date.now() + (ttlMs || 24 * 3600 * 1000))
  }
}
