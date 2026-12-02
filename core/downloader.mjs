import fs from 'node:fs'
import path from 'node:path'
import { inspectBuffer, sniffImageType } from './inspector.mjs'

export function safeSlug(s, fallback) {
  const t = String(s || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/^[.\s]+/, '').replace(/\s+/g, ' ').trim().slice(0, 80)
  return t || fallback || 'image'
}

function extFor(format, mime) {
  const byFormat = { JPEG: '.jpg', PNG: '.png', GIF: '.gif', WEBP: '.webp', AVIF: '.avif', SVG: '.svg', BMP: '.bmp', HEIC: '.heic', TIFF: '.tif' }
  if (byFormat[format]) return byFormat[format]
  const byMime = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'image/avif': '.avif', 'image/svg+xml': '.svg' }
  return byMime[mime] || '.bin'
}

/** 确保目标路径确实在根目录内(防路径穿越) */
export function resolveInside(root, name) {
  const target = path.resolve(root, name)
  const rel = path.relative(path.resolve(root), target)
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('非法文件名')
  return target
}

/**
 * 下载并保存单个资源;返回 { ok, localPath, sha256, photo } 或抛错。
 * 校验真实类型、限制大小、按 sha256 去重(同任务内)。
 */
export async function downloadAsset(fetcher, asset, opts) {
  const o = opts || {}
  const maxBytes = o.maxBytes || 30 * 1024 * 1024
  const dir = o.dir
  fs.mkdirSync(dir, { recursive: true })

  const res = await fetcher.fetch(asset.imageUrl, {
    timeoutMs: o.timeoutMs || 30000, maxBytes, retries: 1,
    referer: asset.sourcePage || undefined,
    accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
  })
  if (!res.ok) throw new Error('HTTP ' + res.status)
  const buf = res.body
  if (!buf || !buf.length) throw new Error('空响应')

  const info = await inspectBuffer(buf, { mimeHint: res.contentType })
  const type = info.sniffed ? sniffImageType(buf) : null
  if (!type || !type.mime) throw new Error('不是可识别的图片(' + (res.contentType || 'unknown') + ')')
  if (info.format === 'SVG' && !o.allowSvg) throw new Error('拒绝保存 SVG(主动内容,默认不允许)')

  const base = safeSlug(o.name || asset.title || asset.imageUrl.split('/').pop(), 'img')
  const name = base + '_' + info.sha256.slice(0, 10) + extFor(info.format, type.mime)
  let target = resolveInside(dir, name)
  if (fs.existsSync(target)) {
    const existed = fs.readFileSync(target)
    if (existed.length === buf.length) return { ok: true, localPath: target, sha256: info.sha256, info, duplicate: true }
    target = resolveInside(dir, base + '_' + info.sha256.slice(0, 16) + extFor(info.format, type.mime))
  }
  fs.writeFileSync(target, buf)
  return { ok: true, localPath: target, sha256: info.sha256, info, duplicate: false }
}
