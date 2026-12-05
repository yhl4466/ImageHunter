import { parseIntentRules, detectConflicts } from './intent-rules.mjs'
import { AIProviderManager } from './providers.mjs'

const SYSTEM_PROMPT = [
  '你是图片采集需求解析器。把用户的一句话需求解析成 JSON,只输出 JSON,不要解释。',
  '字段:subject(主体), keywords(关键词数组), exclude(排除词数组),',
  'styles(英文风格标签数组: wallpaper/illustration/photo/icon/poster/avatar/anime),',
  'mediaType(photo|illustration|wallpaper|icon|screenshot|any), minWidth, minHeight(整数,未提及填0),',
  'formats(大写格式数组), language(zh|en|ja|any), timeRange({from,to} 或 null), locations(数组),',
  'maxImages(未提及填40), quality(high|medium|any), relevanceThreshold(0~1,未提及0.35), notes(提醒数组)。',
  '要求:不要编造用户没说的主体;法律与版权信息不要臆断;矛盾条件写进 notes。',
].join('\n')

export function parseJsonLoose(text) {
  const s = String(text || '').trim().replace(/^NOFENCE/i, '').replace(/^[\s\S]*?(\{)/, '$1')
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try { return JSON.parse(s.slice(start, end + 1)) } catch { return null }
}

const MEDIA = new Set(['photo', 'illustration', 'wallpaper', 'icon', 'screenshot', 'any'])

function asStringArray(v, max, maxLen) {
  if (!Array.isArray(v)) return []
  const out = []
  for (const x of v) {
    const s = String(x == null ? '' : x).trim()
    if (!s) continue
    if (s.length > (maxLen || 40)) continue
    out.push(s)
    if (out.length >= (max || 12)) break
  }
  return Array.from(new Set(out))
}

function asInt(v, lo, hi, def) {
  const n = Number(v)
  if (!Number.isFinite(n)) return def
  return Math.max(lo, Math.min(hi, Math.round(n)))
}

export function validateIntent(obj) {
  if (!obj || typeof obj !== 'object') return null
  const intent = {
    subject: String(obj.subject || '').trim().slice(0, 80),
    keywords: asStringArray(obj.keywords, 10, 40),
    exclude: asStringArray(obj.exclude, 12, 40),
    styles: asStringArray(obj.styles, 8, 30).map((s) => s.toLowerCase()),
    mediaType: MEDIA.has(obj.mediaType) ? obj.mediaType : 'any',
    minWidth: asInt(obj.minWidth, 0, 8000, 0),
    minHeight: asInt(obj.minHeight, 0, 8000, 0),
    formats: asStringArray(obj.formats, 6, 8).map((f) => f.toUpperCase()).filter((f) => /^(PNG|JPEG|GIF|WEBP|AVIF|SVG|BMP)$/.test(f)),
    language: ['zh', 'en', 'ja', 'any'].includes(obj.language) ? obj.language : 'any',
    timeRange: obj.timeRange && typeof obj.timeRange === 'object'
      ? { from: String(obj.timeRange.from || '').slice(0, 10), to: String(obj.timeRange.to || '').slice(0, 10) }
      : null,
    locations: asStringArray(obj.locations, 6, 30),
    maxImages: asInt(obj.maxImages, 1, 500, 40),
    quality: ['high', 'medium', 'any'].includes(obj.quality) ? obj.quality : 'any',
    relevanceThreshold: Math.max(0, Math.min(1, Number(obj.relevanceThreshold) || 0.35)),
    notes: asStringArray(obj.notes, 8, 200),
    source: 'ai',
    confidence: 0.8,
  }
  if (!intent.subject && !intent.keywords.length) return null
  return intent
}

export function mergeIntent(rules, ai) {
  if (!ai) return rules
  const merged = Object.assign({}, rules)
  if (ai.subject) merged.subject = ai.subject
  merged.keywords = Array.from(new Set([...(ai.keywords || []), ...(rules.keywords || [])].filter(Boolean))).slice(0, 10)
  merged.exclude = Array.from(new Set([...(ai.exclude || []), ...(rules.exclude || [])]))
  merged.styles = Array.from(new Set([...(ai.styles || []), ...(rules.styles || [])]))
  if (ai.mediaType && ai.mediaType !== 'any') merged.mediaType = ai.mediaType
  merged.minWidth = Math.max(ai.minWidth || 0, rules.minWidth || 0)
  merged.minHeight = Math.max(ai.minHeight || 0, rules.minHeight || 0)
  merged.formats = Array.from(new Set([...(ai.formats || []), ...(rules.formats || [])]))
  if (ai.language && ai.language !== 'any') merged.language = ai.language
  merged.timeRange = ai.timeRange || rules.timeRange
  merged.locations = Array.from(new Set([...(ai.locations || []), ...(rules.locations || [])]))
  merged.maxImages = ai.maxImages || rules.maxImages
  merged.quality = ai.quality !== 'any' ? ai.quality : rules.quality
  merged.relevanceThreshold = ai.relevanceThreshold || rules.relevanceThreshold
  merged.notes = Array.from(new Set([...(ai.notes || []), ...(rules.notes || [])]))
  merged.source = 'ai'
  merged.confidence = Math.max(0.6, ai.confidence || 0.8)
  return merged
}

export class IntentService {
  constructor(opts) {
    const o = opts || {}
    this.providers = o.providers || null
    this.events = o.events || null
  }

  get aiAvailable() {
    return !!(this.providers && this.providers.status().configured)
  }

  async parse(prompt, opts) {
    const o = opts || {}
    const text = String(prompt || '').trim()
    if (!text) throw Object.assign(new Error('需求描述不能为空'), { statusCode: 400 })
    if (text.length > 2000) throw Object.assign(new Error('需求描述过长(最多 2000 字)'), { statusCode: 400 })

    const rules = parseIntentRules(text)
    const meta = { source: 'rules', provider: null, cached: false, latencyMs: 0, warnings: rules.warnings || [] }

    if (o.useAI === false || !this.aiAvailable) {
      return { intent: rules.intent, meta }
    }

    const provider = this.providers.status().defaultProvider
    const cacheKey = AIProviderManager.cacheKeyFor('intent', text, provider)
    const t0 = Date.now()
    const r = await this.providers.chat({
      purpose: 'intent',
      json: true,
      maxTokens: 700,
      temperature: 0,
      cacheKey,
      taskId: o.taskId || null,
      runId: o.runId || null,
      stage: o.stage || 'intent',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: text },
      ],
    })
    meta.latencyMs = Date.now() - t0
    if (!r.ok) {
      meta.warnings.push({ type: 'ai-failed', message: 'AI 解析失败,已使用规则解析: ' + (r.error || 'unknown') })
      return { intent: rules.intent, meta }
    }
    meta.provider = r.provider || null
    meta.cached = !!r.fromCache
    const parsed = parseJsonLoose(r.text)
    const ai = parsed ? validateIntent(parsed) : null
    if (!ai) {
      meta.warnings.push({ type: 'ai-invalid', message: 'AI 返回内容不是合法结构,已使用规则解析' })
      return { intent: rules.intent, meta }
    }
    const merged = mergeIntent(rules.intent, ai)
    merged.notes = Array.from(new Set([...(merged.notes || []), ...detectConflicts(merged).map((w) => w.message)]))
    meta.source = 'ai'
    if (this.events) this.events.publish('ai:intent', { provider: meta.provider, cached: meta.cached })
    return { intent: merged, meta }
  }
}
