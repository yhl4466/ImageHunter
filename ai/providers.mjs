import crypto from 'node:crypto'
import { AIConfigStore } from '../storage/ai.mjs'
import { chatCompletion, testConnection, normalizeBase } from './client.mjs'

export const AI_KINDS = ['cloud', 'local']

/**
 * AI Provider 管理:统一上层调用接口,业务代码只依赖 chat()。
 * - 支持多个 provider,一个默认
 * - 统一超时/重试/错误
 * - 记录用量,结果可缓存
 * - 未配置或全部不可用时返回 {ok:false, code:'AI_UNAVAILABLE'},调用方降级到规则
 */
export class AIProviderManager {
  constructor(opts) {
    const o = opts || {}
    this.db = o.db
    this.events = o.events || null
    this.store = o.store || new AIConfigStore(o.db, { secretFile: o.secretFile })
    this.cacheTtlMs = o.cacheTtlMs || 7 * 24 * 3600 * 1000
  }

  list() { return this.store.list() }
  get(id) { return this.store.get(id) }
  create(input) {
    if (!input || !input.baseUrl) throw Object.assign(new Error('缺少 baseUrl'), { statusCode: 400 })
    if (!input.model) throw Object.assign(new Error('缺少模型名称'), { statusCode: 400 })
    try { normalizeBase(input.baseUrl) } catch (err) { throw Object.assign(new Error(err.message), { statusCode: 400 }) }
    return this.store.create(input)
  }
  update(id, patch) {
    if (patch && patch.baseUrl) { try { normalizeBase(patch.baseUrl) } catch (err) { throw Object.assign(new Error(err.message), { statusCode: 400 }) } }
    return this.store.update(id, patch || {})
  }
  remove(id) { return this.store.remove(id) }
  setDefault(id) { return this.store.setDefault(id) }
  usage() { return this.store.usageSummary() }
  taskUsage(taskId) { return this.store.taskUsage(taskId) }

  /** 状态概览:前端据此决定展示"已配置/未配置/不可用" */
  status() {
    const list = this.list()
    const def = list.find((p) => p.isDefault && p.enabled) || list.find((p) => p.enabled) || null
    return {
      configured: list.length > 0,
      enabledCount: list.filter((p) => p.enabled).length,
      defaultProvider: def ? { id: def.id, name: def.name, kind: def.kind, model: def.model, lastStatus: def.lastStatus, lastCheckedAt: def.lastCheckedAt } : null,
      mode: def ? (def.kind === 'local' ? 'local' : 'cloud') : 'none',
    }
  }

  /** 连接测试并回写状态 */
  async test(id) {
    const p = this.store.getRaw(id)
    if (!p) throw Object.assign(new Error('Provider 不存在'), { statusCode: 404 })
    const r = await testConnection({ baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model, timeoutMs: p.timeoutMs })
    const status = r.ok ? 'ok' : ('error: ' + (r.error || 'unknown')).slice(0, 180)
    this.store.update(id, { lastStatus: status, lastCheckedAt: new Date().toISOString() })
    if (this.events) this.events.publish('ai:tested', { providerId: id, ok: r.ok, error: r.error || null })
    return Object.assign({ providerId: id, status }, r)
  }

  _pick(providerId) {
    if (providerId) {
      const p = this.store.getRaw(providerId)
      return p && p.enabled ? p : null
    }
    return this.store.getDefaultRaw() || this.list().filter((p) => p.enabled).map((p) => this.store.getRaw(p.id))[0] || null
  }

  /**
   * 统一对话入口。
   * opts: {purpose, messages, json, providerId, maxTokens, cacheKey, cacheTtlMs}
   */
  async chat(opts) {
    const o = opts || {}
    if (o.cacheKey) {
      const hit = this.store.cacheGet(o.cacheKey)
      // 缓存命中不是一次新的 API 请求:不记 usage,只回传标记与 0 token
      if (hit && hit.ok) {
        const p = this.status().defaultProvider
        // 缓存命中单独记账:不是一次真实 API 请求,tokens 记 0
        this.store.recordUsage({
          providerId: p && p.id, purpose: o.purpose || 'chat', ok: true,
          promptTokens: 0, completionTokens: 0, latencyMs: 0, cached: true,
          taskId: o.taskId || null, stage: o.stage || null, round: o.round == null ? null : o.round, runId: o.runId || null,
        })
        return { ok: true, text: hit.text, usage: { promptTokens: 0, completionTokens: 0 }, latencyMs: 0, fromCache: true, provider: p }
      }
    }
    const provider = this._pick(o.providerId)
    if (!provider) {
      return { ok: false, code: 'AI_UNAVAILABLE', error: '未配置可用的 AI Provider' }
    }
    const r = await chatCompletion({
      baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: provider.model,
      messages: o.messages, json: !!o.json, maxTokens: o.maxTokens,
      timeoutMs: provider.timeoutMs, temperature: provider.temperature,
    })
    this.store.recordUsage({
      providerId: provider.id, purpose: o.purpose || 'chat', ok: r.ok,
      promptTokens: r.usage ? r.usage.promptTokens : 0,
      completionTokens: r.usage ? r.usage.completionTokens : 0,
      latencyMs: r.latencyMs || 0, error: r.error || null,
      taskId: o.taskId || null, stage: o.stage || null, round: o.round == null ? null : o.round, cached: false,
      runId: o.runId || null,
    })
    const out = {
      ok: r.ok,
      code: r.ok ? null : (r.code || 'AI_CALL_FAILED'),
      text: r.text || '',
      usage: r.usage || { promptTokens: 0, completionTokens: 0 },
      latencyMs: r.latencyMs || 0,
      provider: { id: provider.id, name: provider.name, kind: provider.kind, model: provider.model },
      error: r.error || null,
    }
    if (r.ok && o.cacheKey) this.store.cacheSet(o.cacheKey, { ok: true, text: out.text, usage: out.usage }, o.cacheTtlMs || this.cacheTtlMs)
    return out
  }

  static cacheKeyFor(purpose, text, provider) {
    const id = provider ? provider.id + ':' + provider.model : 'none'
    return crypto.createHash('sha256').update(purpose + '|' + id + '|' + String(text || '').trim()).digest('hex')
  }
}
