import { openDb } from '../storage/db.mjs'
import { AIConfigStore } from '../storage/ai.mjs'
import net from 'node:net'

const db = openDb('data/imagehunter.db')
const store = new AIConfigStore(db, { secretFile: 'data/.ai-secret' })
const raw = store.getDefaultRaw()
console.log('provider:', raw ? raw.name + ' ' + raw.model + ' ' + raw.baseUrl + ' keyLen=' + String(raw.apiKey || '').length : 'none')

async function probeProxy() {
  return await new Promise((resolve) => {
    const s = net.connect(10901, '127.0.0.1')
    const done = (v) => { try { s.destroy() } catch {} resolve(v) }
    s.setTimeout(1500)
    s.on('connect', () => done('open'))
    s.on('timeout', () => done('timeout'))
    s.on('error', (e) => done('error:' + e.code))
  })
}

async function probeAI() {
  if (!raw) return 'no-provider'
  const t0 = Date.now()
  try {
    const r = await fetch(raw.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + raw.apiKey },
      body: JSON.stringify({ model: raw.model, messages: [{ role: 'user', content: '回复 OK 两个字母' }], max_tokens: 5, temperature: 0 }),
      signal: AbortSignal.timeout(25000),
    })
    const text = await r.text()
    return { status: r.status, ms: Date.now() - t0, body: text.slice(0, 300) }
  } catch (e) { return { error: String(e.message || e), ms: Date.now() - t0 } }
}

async function probeBing() {
  const t0 = Date.now()
  try {
    const r = await fetch('https://www.bing.com/search?q=' + encodeURIComponent('伊蕾娜 插画') + '&count=5', {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      signal: AbortSignal.timeout(20000),
    })
    const text = await r.text()
    return { status: r.status, ms: Date.now() - t0, bytes: text.length, hasResult: /b_algo/.test(text) }
  } catch (e) { return { error: String(e.message || e), ms: Date.now() - t0 } }
}

const [ai, bing, proxy] = await Promise.all([probeAI(), probeBing(), probeProxy()])
console.log(JSON.stringify({ ai, bing, proxy }))
db.close()
