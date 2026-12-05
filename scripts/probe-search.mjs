import { searchOne } from '../engines.mjs'
import { webSearchOne } from '../search/web-search.mjs'

async function run(label, fn) {
  const t0 = Date.now()
  try {
    const r = await fn()
    return { label, ok: r.ok, ms: Date.now() - t0, count: (r.items || []).length, error: r.error || null, sample: (r.items || []).slice(0, 2).map((x) => ({ page: x.page, url: String(x.url || '').slice(0, 120), title: String(x.title || '').slice(0, 80), thumb: String(x.thumb || '').slice(0, 80) })) }
  } catch (e) { return { label, error: String(e.message || e), ms: Date.now() - t0 } }
}

const out = []
out.push(await run('web:bing-web direct', () => webSearchOne('bing-web', 'red panda photo', 5, {})))
out.push(await run('img:bing direct', () => searchOne('bing', 'red panda photo', 5, {})))
out.push(await run('img:wikimedia direct', () => searchOne('wikimedia', 'red panda', 5, {})))
out.push(await run('web:bing-web proxy', () => webSearchOne('bing-web', 'red panda photo', 5, { proxy: 'http://127.0.0.1:10901' })))
out.push(await run('img:bing proxy', () => searchOne('bing', 'red panda photo', 5, { proxy: 'http://127.0.0.1:10901' })))
console.log(JSON.stringify(out, null, 2))
