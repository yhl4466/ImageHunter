import fs from 'node:fs'
import { ensureBrowser } from '../browser.mjs'

const url = process.argv[2] || 'http://127.0.0.1:8899/'
const out = process.argv[3] || 'screenshots/ui.png'
const waitMs = Number(process.argv[4] || 3500)
const height = Number(process.argv[5] || 900)
const selector = process.argv[6] || ''

const port = await ensureBrowser()
const target = await new Promise((resolve, reject) => {
  fetch('http://127.0.0.1:' + port + '/json/new?about:blank', { method: 'PUT' })
    .then((r) => r.json()).then(resolve).catch(reject)
})
const ws = new WebSocket(target.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
const send = (method, params) => new Promise((resolve, reject) => {
  const msgId = ++id
  pending.set(msgId, { resolve, reject })
  ws.send(JSON.stringify({ id: msgId, method, params: params || {} }))
  setTimeout(() => { if (pending.has(msgId)) { pending.delete(msgId); reject(new Error(method + ' 超时')) } }, 30000)
})
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id); pending.delete(msg.id)
    if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result)
  }
}
await send('Page.enable')
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height, deviceScaleFactor: 1, mobile: false })
await send('Page.navigate', { url })
await new Promise((r) => setTimeout(r, waitMs))
if (selector) {
  await send('Runtime.evaluate', { expression: 'var e=document.querySelector(' + JSON.stringify(selector) + '); if(e) e.scrollIntoView({block:"start"});', returnByValue: true })
  await new Promise((r) => setTimeout(r, 800))
}
const shot = await send('Page.captureScreenshot', { format: 'png' })
fs.mkdirSync(out.replace(/[\\/][^\\/]+$/, ''), { recursive: true })
fs.writeFileSync(out, Buffer.from(shot.data, 'base64'))
const errs = await send('Runtime.evaluate', { expression: 'document.body.innerText.slice(0,300)', returnByValue: true })
console.log('saved', out, 'text:', errs.result.value.replace(/\s+/g, ' ').slice(0, 200))
ws.close()
fetch('http://127.0.0.1:' + port + '/json/close/' + target.id).catch(() => {})
process.exit(0)
