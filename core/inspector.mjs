import crypto from 'node:crypto'

/**
 * 图片分析:SHA-256、格式、尺寸、动画帧、EXIF、感知哈希(pHash)。
 * sharp 为可选依赖;不可用时降级为"魔数嗅探 + 尺寸(部分格式)+ SHA-256",不阻塞爬虫。
 */

let sharpMod = null
let sharpTried = false

export async function loadSharp() {
  if (sharpTried) return sharpMod
  sharpTried = true
  try {
    const mod = await import('sharp')
    sharpMod = mod.default || mod
  } catch {
    sharpMod = null
  }
  return sharpMod
}

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

/** 通过文件头判断真实类型,不信任 Content-Type */
export function sniffImageType(buf) {
  if (!buf || buf.length < 12) return { mime: '', format: null }
  const b = buf
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', format: 'JPEG' }
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: 'image/png', format: 'PNG' }
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { mime: 'image/gif', format: 'GIF' }
  if (b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', format: 'WEBP' }
  if (b.slice(4, 8).toString('latin1') === 'ftyp') {
    const brand = b.slice(8, 12).toString('latin1')
    if (brand.includes('avif') || brand.includes('avis')) return { mime: 'image/avif', format: 'AVIF' }
    if (brand.includes('heic') || brand.includes('heix') || brand.includes('mif1')) return { mime: 'image/heic', format: 'HEIC' }
  }
  if (b[0] === 0x42 && b[1] === 0x4d) return { mime: 'image/bmp', format: 'BMP' }
  const head = b.slice(0, 512).toString('utf8').trimStart()
  if (/^<\?xml[\s\S]*<svg|^<svg/i.test(head)) return { mime: 'image/svg+xml', format: 'SVG' }
  return { mime: '', format: null }
}

/** 无损尺寸嗅探(PNG/GIF/JPEG 基础帧),sharp 不可用时的兜底 */
export function sniffDimensions(buf, format) {
  try {
    if (format === 'PNG' && buf.length > 24) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    if (format === 'GIF' && buf.length > 10) return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
    if (format === 'BMP' && buf.length > 26) return { width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) }
    if (format === 'JPEG') {
      let i = 2
      while (i < buf.length - 9) {
        if (buf[i] !== 0xff) { i++; continue }
        const marker = buf[i + 1]
        const len = buf.readUInt16BE(i + 2)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }
        }
        i += 2 + len
      }
    }
  } catch { /* 返回空 */ }
  return { width: null, height: null }
}

const DCT = (function buildDct() {
  const n = 32
  const table = []
  for (let u = 0; u < 8; u++) {
    const row = []
    for (let x = 0; x < n; x++) row.push(Math.cos(((2 * x + 1) * u * Math.PI) / (2 * n)))
    table.push(row)
  }
  return table
})()

function dctHash(gray) {
  const n = 32
  const coef = []
  for (let u = 0; u < 8; u++) {
    for (let v = 0; v < 8; v++) {
      let sum = 0
      const cu = u === 0 ? 1 : 0
      const cv = v === 0 ? 1 : 0
      for (let y = 0; y < n; y++) {
        const cy = DCT[v][y]
        for (let x = 0; x < n; x++) sum += gray[y * n + x] * DCT[u][x] * cy
      }
      coef.push({ v: sum * (cu ? 0.5 : 1) * (cv ? 0.5 : 1), idx: u * 8 + v })
    }
  }
  const ac = coef.filter((c) => c.idx !== 0).map((c) => c.v).sort((a, b) => a - b)
  const med = ac[Math.floor(ac.length / 2)] || 0
  let bits = ''
  for (const c of coef) bits += c.v >= med ? '1' : '0'
  let hex = ''
  for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16)
  return hex
}

/**
 * 分析一个图片 buffer。
 * 返回 { sha256, format, mimeType, width, height, fileSize, animated, frames, phash, engine, exif }
 */
export async function inspectBuffer(buf, hints) {
  const h = hints || {}
  const out = {
    sha256: sha256(buf),
    fileSize: buf.length,
    format: null,
    mimeType: null,
    width: null,
    height: null,
    animated: false,
    frames: 1,
    phash: null,
    engine: 'none',
    exif: null,
    sniffed: null,
  }
  const sniff = sniffImageType(buf)
  out.sniffed = sniff.format
  out.format = sniff.format
  out.mimeType = sniff.mime || (h.mimeHint || null)
  if (!out.width) {
    const dim = sniffDimensions(buf, out.format)
    if (dim.width) { out.width = dim.width; out.height = dim.height }
  }

  const sharp = await loadSharp()
  if (sharp) {
    try {
      const meta = await sharp(buf).metadata()
      out.engine = 'sharp'
      if (meta.format) out.format = String(meta.format).toUpperCase()
      if (meta.width) out.width = meta.width
      if (meta.height) out.height = meta.height
      out.frames = meta.pages || 1
      out.animated = out.frames > 1
      if (meta.exif) out.exif = { size: meta.exif.length, present: true }
      try {
        const raw = await sharp(buf).resize(32, 32, { fit: 'fill' }).greyscale().raw().toBuffer()
        out.phash = dctHash(raw)
      } catch { /* 某些格式无法转 raw */ }
    } catch {
      out.engine = 'sniff'
    }
  }
  return out
}
