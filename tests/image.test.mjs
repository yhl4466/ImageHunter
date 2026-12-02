import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectBuffer, sniffImageType, sha256 } from '../core/inspector.mjs'
import { downloadAsset, resolveInside } from '../core/downloader.mjs'
import { hammingHex } from '../storage/assets.mjs'
import { Fetcher } from '../core/fetcher.mjs'

async function makeImage(kind, w, h, color) {
  const sharp = (await import('sharp')).default
  const img = sharp({ create: { width: w, height: h, channels: 3, background: color } })
  if (kind === 'png') return await img.png().toBuffer()
  if (kind === 'jpg') return await img.jpeg({ quality: 90 }).toBuffer()
  if (kind === 'gif') return await img.gif().toBuffer()
  if (kind === 'webp') return await img.webp().toBuffer()
  throw new Error('unsupported')
}

test('图片分析:格式/尺寸/SHA-256/pHash', async () => {
  const png = await makeImage('png', 120, 80, { r: 200, g: 30, b: 30 })
  const info = await inspectBuffer(png)
  assert.equal(info.format, 'PNG')
  assert.equal(info.width, 120)
  assert.equal(info.height, 80)
  assert.equal(info.sha256.length, 64)
  assert.equal(info.engine, 'sharp')
  assert.match(info.phash, /^[0-9a-f]{16}$/)

  const jpg = await makeImage('jpg', 300, 200, { r: 20, g: 120, b: 220 })
  const ji = await inspectBuffer(jpg)
  assert.equal(ji.format, 'JPEG')
  assert.deepEqual({ w: ji.width, h: ji.height }, { w: 300, h: 200 })
  assert.equal(sniffImageType(jpg).mime, 'image/jpeg')
})

test('pHash:同图不同尺寸距离小,异图距离大', async () => {
  const a = await makeImage('png', 200, 200, { r: 240, g: 200, b: 40 })
  const b = await makeImage('png', 400, 400, { r: 240, g: 200, b: 40 })
  const c = await makeImage('png', 200, 200, { r: 20, g: 20, b: 20 })
  const ia = await inspectBuffer(a)
  const ib = await inspectBuffer(b)
  const ic = await inspectBuffer(c)
  assert.ok(hammingHex(ia.phash, ib.phash) <= 6, '同图缩放后应高度相似: ' + hammingHex(ia.phash, ib.phash))
  assert.ok(hammingHex(ia.phash, ic.phash) > 10, '不同图应明显不同: ' + hammingHex(ia.phash, ic.phash))
})

test('下载:真实类型校验、去重、路径安全', async () => {
  const png = await makeImage('png', 60, 40, { r: 10, g: 200, b: 90 })
  const srv = http.createServer((req, res) => {
    if (req.url === '/ok.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(png); return }
    if (req.url === '/spoof') { res.writeHead(200, { 'content-type': 'image/png' }); res.end('not an image at all'); return }
    res.writeHead(404); res.end('x')
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-dl-'))
  const fetcher = new Fetcher({ allowPrivate: true, retries: 0 })
  try {

  const first = await downloadAsset(fetcher, { imageUrl: 'http://127.0.0.1:' + port + '/ok.png', sourcePage: 'http://127.0.0.1:' + port + '/' }, { dir, name: 'cat' })
  assert.equal(first.ok, true)
  assert.ok(fs.existsSync(first.localPath))
  assert.equal(first.sha256, sha256(png))
  assert.equal(path.basename(first.localPath).startsWith('cat_'), true)

  const again = await downloadAsset(fetcher, { imageUrl: 'http://127.0.0.1:' + port + '/ok.png' }, { dir, name: 'cat' })
  assert.equal(again.duplicate, true, '同内容应识别为重复')

  await assert.rejects(downloadAsset(fetcher, { imageUrl: 'http://127.0.0.1:' + port + '/spoof' }, { dir, name: 'bad' }), /不是可识别的图片/)

  assert.throws(() => resolveInside(dir, '../evil.png'), /非法文件名/)
  const t = await downloadAsset(fetcher, { imageUrl: 'http://127.0.0.1:' + port + '/ok.png' }, { dir, name: '../../evil' })
  assert.ok(t.localPath.startsWith(dir), '文件名必须落在下载目录内')

  } finally {
    srv.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
