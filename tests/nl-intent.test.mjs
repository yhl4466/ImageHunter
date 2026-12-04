import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { parseIntentRules, detectConflicts } from '../ai/intent-rules.mjs'
import { expandQueries, synonymsFor } from '../ai/expand.mjs'
import { scoreAsset } from '../core/relevance.mjs'
import { IntentService, validateIntent, parseJsonLoose } from '../ai/intent.mjs'
import { AIProviderManager } from '../ai/providers.mjs'
import { AIConfigStore } from '../storage/ai.mjs'
import { openDb } from '../storage/db.mjs'
import { encrypt, decrypt, maskKey } from '../storage/secret.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('规则解析:数量/分辨率/格式/排除/风格/语言', () => {
  const { intent } = parseIntentRules('帮我找 20 张 4K 的伊蕾娜插画,只要 PNG,不要黑白')
  assert.equal(intent.maxImages, 20)
  assert.ok(intent.minWidth >= 1920)
  assert.deepEqual(intent.formats, ['PNG'])
  assert.ok(intent.exclude.includes('黑白'))
  assert.ok(intent.styles.includes('illustration') || intent.styles.includes('anime'))
  assert.match(intent.subject, /伊蕾娜/)

  const r2 = parseIntentRules('collect 5 wallpaper of starry sky, english only, 1920x1080, exclude night')
  assert.equal(r2.intent.maxImages, 5)
  assert.equal(r2.intent.language, 'en')
  assert.equal(r2.intent.minWidth, 1920)
  assert.equal(r2.intent.minHeight, 1080)
  assert.ok(r2.intent.exclude.includes('night'))
  assert.ok(r2.intent.styles.includes('wallpaper'))
})

test('矛盾检测:排除词与主体重叠、分辨率过高', () => {
  const intent = { subject: '猫', keywords: ['猫', 'cat'], exclude: ['猫'], minWidth: 9000, minHeight: 0, mediaType: 'any' }
  const conflicts = detectConflicts(intent)
  assert.ok(conflicts.some((c) => c.type === 'exclude-subject'))
  assert.ok(intent.minWidth <= 8000)
})

test('查询扩展:同义词与去重', () => {
  assert.deepEqual(synonymsFor('猫').slice(0, 1), ['cat'])
  const qs = expandQueries({ subject: '魔女', keywords: ['魔女', '伊蕾娜'], styles: ['illustration'], mediaType: 'illustration', minWidth: 1920 }, { maxQueries: 6 })
  assert.ok(qs.length >= 2)
  assert.equal(new Set(qs.map((q) => q.q)).size, qs.length)
  assert.ok(qs.some((q) => /witch|anime|illustration/.test(q.q)))
})

test('相关性评分:命中/排除/阈值/尺寸', () => {
  const intent = { subject: 'cat', keywords: ['cat', 'kitten'], exclude: ['dog'], relevanceThreshold: 0.3, minWidth: 800 }
  const good = scoreAsset({ imageUrl: 'https://x.com/cat-1.jpg', alt: 'cute cat', pageTitle: 'Cats', width: 1200, height: 800, format: 'JPEG' }, intent)
  assert.equal(good.pass, true)
  assert.ok(good.relevance >= 0.5)

  const bad = scoreAsset({ imageUrl: 'https://x.com/dog.jpg', alt: 'dog', pageTitle: 'Dogs' }, intent)
  assert.equal(bad.pass, false)
  assert.match(bad.filteredReason, /排除词/)

  const small = scoreAsset({ imageUrl: 'https://x.com/cat-small.jpg', alt: 'cat', width: 200, height: 200 }, intent)
  assert.equal(small.pass, false)
  assert.match(small.filteredReason, /宽度/)
})

test('API Key 加密存储且不回传明文', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-ai-'))
  const secretFile = path.join(dir, 'secret')
  const enc = encrypt('sk-test-123456789', secretFile)
  assert.equal(enc.includes('sk-test'), false)
  assert.equal(decrypt(enc, secretFile), 'sk-test-123456789')
  assert.equal(maskKey('sk-test-123456789'), '****6789')

  const db = openDb(':memory:')
  const store = new AIConfigStore(db, { secretFile })
  const p = store.create({ name: 'mock', kind: 'cloud', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', apiKey: 'sk-secret-key' })
  const raw = db.prepare('SELECT api_key_enc FROM ai_providers WHERE id = ?').get(p.id)
  assert.ok(raw.api_key_enc && !raw.api_key_enc.includes('sk-secret-key'))
  const listed = store.list()[0]
  assert.equal(listed.hasKey, true)
  assert.equal(JSON.stringify(listed).includes('sk-secret-key'), false)
  assert.equal(store.getRaw(p.id).apiKey, 'sk-secret-key')
  assert.equal(store.getDefaultRaw().id, p.id)
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

function mockAI(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const out = handler(req, body)
      res.writeHead(out.status || 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out.json || {}))
    })
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }))
  })
}

test('IntentService:AI 解析成功 / 非法 JSON 降级 / 401 降级', async () => {
  const aiIntent = {
    subject: '伊蕾娜', keywords: ['伊蕾娜', 'elaina'], exclude: [], styles: ['illustration'],
    mediaType: 'illustration', minWidth: 1600, minHeight: 900, formats: ['PNG'],
    language: 'zh', timeRange: null, locations: [], maxImages: 12, quality: 'high', relevanceThreshold: 0.4, notes: [],
  }
  const ok = await mockAI(() => ({ json: { choices: [{ message: { content: JSON.stringify(aiIntent) } }], usage: { prompt_tokens: 12, completion_tokens: 34 } } }))
  const db = openDb(':memory:')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-ai2-'))
  const providers = new AIProviderManager({ db, secretFile: path.join(dir, 's') })
  providers.create({ name: 'mock', kind: 'cloud', baseUrl: 'http://127.0.0.1:' + ok.port + '/v1', model: 'mock-model', apiKey: 'k' })
  const svc = new IntentService({ providers })
  const r = await svc.parse('找 12 张伊蕾娜插画')
  ok.srv.close()
  assert.equal(r.meta.source, 'ai')
  assert.equal(r.intent.subject, '伊蕾娜')
  assert.equal(r.intent.maxImages, 12)
  assert.ok(r.intent.minWidth >= 1600)

  const usage = providers.usage()
  assert.equal(usage.calls, 1)
  assert.equal(usage.promptTokens, 12)

  const bad = await mockAI(() => ({ json: { choices: [{ message: { content: 'not json at all' } }] } }))
  providers.create({ name: 'bad', kind: 'cloud', baseUrl: 'http://127.0.0.1:' + bad.port + '/v1', model: 'm2', isDefault: true })
  const r2 = await svc.parse('找 3 张猫的图片')
  bad.srv.close()
  assert.equal(r2.meta.source, 'rules')
  assert.ok(r2.meta.warnings.some((w) => w.type === 'ai-invalid'))

  const denied = await mockAI(() => ({ status: 401, json: { error: { message: 'invalid key' } } }))
  providers.create({ name: 'denied', kind: 'cloud', baseUrl: 'http://127.0.0.1:' + denied.port + '/v1', model: 'm3', isDefault: true })
  const r3 = await svc.parse('找 3 张狗的图片')
  denied.srv.close()
  assert.equal(r3.meta.source, 'rules')
  assert.ok(r3.meta.warnings.some((w) => w.type === 'ai-failed'))

  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('响应校验:非法字段被丢弃', () => {
  assert.equal(validateIntent(null), null)
  const v = validateIntent({ subject: 'a', keywords: ['a', { x: 1 }], minWidth: 99999, formats: ['PNG', 'EXE'], maxImages: 9999, mediaType: 'weird' })
  assert.equal(v.minWidth <= 8000, true)
  assert.deepEqual(v.formats, ['PNG'])
  assert.equal(v.maxImages <= 500, true)
  assert.equal(v.mediaType, 'any')
  assert.equal(parseJsonLoose('prefix {"a":1} suffix').a, 1)
})

test('不支持 response_format 的模型自动退化为纯文本重试', async () => {
  let calls = 0
  const srv = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    calls += 1
    if (/"response_format"/.test(body)) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'response_format is not supported' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":1}' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } }))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { chatCompletion } = await import('../ai/client.mjs')
  const r = await chatCompletion({ baseUrl: 'http://127.0.0.1:' + srv.address().port + '/v1', apiKey: 'k', model: 'm', json: true, retries: 2, messages: [{ role: 'user', content: 'hi' }] })
  srv.close()
  assert.equal(r.ok, true)
  assert.equal(r.text, '{"ok":1}')
  assert.equal(calls, 2)
})
