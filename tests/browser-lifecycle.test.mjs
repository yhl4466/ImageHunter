import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureBrowser, withPage, closeBrowser, browserStatus, configureBrowser, cancelTaskPages } from '../browser.mjs'

async function site() {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><head><title>Lifecycle</title></head><body><h1>ok</h1></body></html>')
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { srv, url: 'http://127.0.0.1:' + srv.address().port + '/' }
}

test('浏览器并发初始化只启动一个实例,页面结束后无残留 Target', { timeout: 60000 }, async (t) => {
  const s = await site()
  t.after(async () => { s.srv.close(); await closeBrowser('test') })
  configureBrowser({ visible: false, maxPages: 2, idleMs: 0, startTimeoutMs: 20000 })
  const ports = await Promise.all([ensureBrowser(20000), ensureBrowser(20000), ensureBrowser(20000)])
  assert.equal(new Set(ports).size, 1, '并发 ensureBrowser 必须返回同一端口')
  let st = browserStatus()
  assert.equal(st.state, 'running')
  assert.equal(st.ownerPid, process.pid)
  assert.equal(st.visible, false)
  assert.ok(st.pid)
  assert.equal(st.activePages, 0)
  assert.equal(st.pages.length, 0)

  const title = await withPage(s.url, 'document.title', { taskId: 't1', wait: 120 })
  assert.equal(title, 'Lifecycle')
  st = browserStatus()
  assert.equal(st.activePages, 0)
  assert.equal(st.pages.length, 0, '页面关闭后不能残留 Target')
})

test('页面执行异常仍会关闭 Target;取消排队任务会拒绝且不留下页面', { timeout: 60000 }, async (t) => {
  const s = await site()
  t.after(async () => { s.srv.close(); await closeBrowser('test') })
  configureBrowser({ visible: false, maxPages: 1, idleMs: 0, startTimeoutMs: 20000 })
  await assert.rejects(withPage(s.url, 'throw new Error("boom")', { taskId: 'bad', wait: 50 }), /页面执行出错/)
  assert.equal(browserStatus().pages.length, 0)

  const first = withPage(s.url, 'document.title', { taskId: 'slow', wait: 1200 })
  for (let i = 0; i < 40 && browserStatus().activePages < 1; i++) await new Promise((r) => setTimeout(r, 50))
  const second = withPage(s.url, 'document.title', { taskId: 'queued', wait: 50 })
  for (let i = 0; i < 40 && browserStatus().queued < 1; i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(browserStatus().queued >= 1, '达到页面并发后应排队')
  cancelTaskPages('queued')
  await assert.rejects(second, (err) => err.code === 'BROWSER_CANCELLED')
  await first
  const st = browserStatus()
  assert.equal(st.activePages, 0)
  assert.equal(st.pages.length, 0)
  assert.equal(st.queued, 0)
})

test('关闭浏览器会清理自己的进程和临时 Profile,不依赖进程名', { timeout: 60000 }, async () => {
  configureBrowser({ visible: false, maxPages: 2, idleMs: 0, startTimeoutMs: 20000 })
  await ensureBrowser(20000)
  const before = browserStatus()
  assert.ok(before.pid)
  const profile = before.profile
  assert.ok(profile && fs.existsSync(profile))
  const closed = await closeBrowser('test-close')
  assert.equal(closed.state, 'stopped')
  assert.equal(closed.pid, null)
  assert.equal(closed.port, null)
  assert.equal(fs.existsSync(profile), false)
  await closeBrowser('idempotent')

  const fake = path.join(os.tmpdir(), 'imagehunter-browser-999999-1234')
  fs.mkdirSync(fake, { recursive: true })
  await ensureBrowser(20000)
  assert.equal(fs.existsSync(fake), false, '下次启动应清理已死所有者的临时 Profile')
  await closeBrowser('test-cleanup')
})
