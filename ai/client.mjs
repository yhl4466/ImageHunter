/**
 * OpenAI 兼容的 Chat Completions 客户端。
 * 云端与本地推理服务共用同一套实现:只要服务暴露 /v1/chat/completions 即可。
 * 不绑定任何厂商;错误信息里会剔除密钥,避免泄漏。
 */
import { maskKey } from '../storage/secret.mjs'

export function normalizeBase(baseUrl) {
  let base = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!base) throw new Error('缺少 API Base URL')
  if (/\/chat\/completions$/.test(base)) return base
  if (/\/v\d+$/.test(base)) return base + '/chat/completions'
  return base + '/v1/chat/completions'
}

function sanitize(message, apiKey) {
  let s = String(message || '').slice(0, 500)
  if (apiKey) s = s.split(apiKey).join(maskKey(apiKey))
  return s
}

async function once(url, payload, headers, timeoutMs) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctl.signal })
    const text = await res.text()
    return { status: res.status, text }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 调用 chat completions。
 * 返回 {ok, text, usage:{promptTokens,completionTokens}, status, error}
 */
export async function chatCompletion(opts) {
  const o = opts || {}
  const apiKey = o.apiKey || ''
  const timeoutMs = Math.max(1000, Math.min(180000, Number(o.timeoutMs) || 30000))
  const headers = { 'content-type': 'application/json' }
  if (apiKey) headers.authorization = 'Bearer ' + apiKey
  const payload = {
    model: o.model,
    messages: o.messages,
    temperature: o.temperature == null ? 0.2 : Number(o.temperature),
    stream: false,
  }
  if (o.maxTokens) payload.max_tokens = Number(o.maxTokens)
  if (o.json) {
    // 部分本地推理服务不支持 response_format,失败时调用方可退回纯文本解析
    payload.response_format = { type: 'json_object' }
  }

  let url
  try { url = normalizeBase(o.baseUrl) } catch (err) { return { ok: false, status: 0, error: sanitize(err.message, apiKey) } }

  const attempts = Math.max(1, (o.retries == null ? 2 : o.retries) + 1)
  let last = null
  const t0 = Date.now()
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await once(url, payload, headers, timeoutMs)
      if (r.status === 429 || r.status >= 500) {
        last = { ok: false, status: r.status, error: 'HTTP ' + r.status + ' ' + sanitize(r.text, apiKey) }
        if (i < attempts - 1) { await new Promise((res) => setTimeout(res, 600 * Math.pow(2, i))); continue }
        return Object.assign(last, { latencyMs: Date.now() - t0 })
      }
      if (r.status === 400 && payload.response_format && /response_format|json/i.test(r.text)) {
        // 部分模型(如某些推理模型)不支持 response_format,退化为纯文本重试一次
        delete payload.response_format
        last = { ok: false, status: 400, error: '模型不支持 response_format,已退回纯文本模式' }
        if (i < attempts - 1) continue
      }
      if (r.status !== 200) {
        let msg = r.text
        try { const j = JSON.parse(r.text); msg = (j.error && (j.error.message || j.error.type)) || msg } catch { /* keep raw */ }
        return { ok: false, status: r.status, error: sanitize(msg, apiKey), latencyMs: Date.now() - t0 }
      }
      let body
      try { body = JSON.parse(r.text) } catch { return { ok: false, status: 200, error: '响应不是合法 JSON', latencyMs: Date.now() - t0 } }
      const choice = body && body.choices && body.choices[0]
      const content = choice && choice.message && (choice.message.content != null ? choice.message.content : choice.text)
      const usage = body.usage || {}
      return {
        ok: true,
        status: 200,
        text: typeof content === 'string' ? content : JSON.stringify(content || ''),
        usage: {
          promptTokens: Number(usage.prompt_tokens || usage.promptTokens || 0),
          completionTokens: Number(usage.completion_tokens || usage.completionTokens || 0),
        },
        latencyMs: Date.now() - t0,
        model: body.model || o.model,
      }
    } catch (err) {
      const msg = err && err.name === 'AbortError' ? '请求超时(' + timeoutMs + 'ms)' : sanitize(err && err.message, apiKey)
      last = { ok: false, status: 0, error: msg }
      if (i < attempts - 1) { await new Promise((res) => setTimeout(res, 500 * Math.pow(2, i))); continue }
    }
  }
  return Object.assign(last || { ok: false, error: '未知错误' }, { latencyMs: Date.now() - t0 })
}

/** 连接测试:先试 /models,再退化为一次极小 chat */
export async function testConnection(opts) {
  const o = opts || {}
  const apiKey = o.apiKey || ''
  const timeoutMs = Math.max(1000, Math.min(60000, Number(o.timeoutMs) || 15000))
  let modelsUrl = ''
  try {
    const u = new URL(normalizeBase(o.baseUrl))
    modelsUrl = u.origin + u.pathname.replace(/\/chat\/completions$/, '/models')
  } catch { /* ignore */ }

  if (modelsUrl) {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), timeoutMs)
    try {
      const headers = apiKey ? { authorization: 'Bearer ' + apiKey } : {}
      const res = await fetch(modelsUrl, { headers, signal: ctl.signal })
      if (res.status === 200) {
        const text = await res.text()
        let ids = []
        try { ids = (JSON.parse(text).data || []).map((m) => m.id).slice(0, 200) } catch { /* ignore */ }
        return { ok: true, via: 'models', models: ids }
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, via: 'models', error: '鉴权失败(HTTP ' + res.status + '),请检查 API Key' }
      }
    } catch { /* 落回 chat 探活 */ }
    finally { clearTimeout(timer) }
  }

  const r = await chatCompletion({
    baseUrl: o.baseUrl, apiKey, model: o.model, timeoutMs,
    maxTokens: 8, retries: 0, temperature: 0,
    messages: [{ role: 'user', content: 'ping' }],
  })
  return r.ok ? { ok: true, via: 'chat', text: r.text.slice(0, 80) } : { ok: false, via: 'chat', error: r.error }
}
