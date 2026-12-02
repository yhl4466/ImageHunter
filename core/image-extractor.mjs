import { normalizeUrl, hostOf, extensionOf } from './url-utils.mjs'

const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', jpe: 'image/jpeg', jfif: 'image/jpeg',
  png: 'image/png', apng: 'image/apng', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
  tif: 'image/tiff', tiff: 'image/tiff', heic: 'image/heic', heif: 'image/heif',
}

const THUMB_HINT = /(thumb|thumbnail|small|mini|icon|avatar|logo|sprite|placeholder|blank|spacer|1x1|pixel)/i

export function mimeFromExt(ext) {
  return MIME_BY_EXT[String(ext || '').toLowerCase()] || ''
}

/**
 * 把解析结果里的图片候选转成标准资源对象。
 * 只做"证据归一":不通过改字符串猜测原图。
 */
export function extractImages(parsed, pageUrl, opts) {
  const o = opts || {}
  const base = parsed && parsed.baseHref ? parsed.baseHref : pageUrl
  const out = []
  const seen = new Map()
  const now = o.discoveredAt || new Date().toISOString()
  const pageHost = hostOf(pageUrl)

  for (const cand of (parsed && parsed.images) || []) {
    const abs = normalizeUrl(cand.url, base)
    if (!abs) continue
    if (/^data:|^blob:|^about:/i.test(abs)) continue
    const ext = extensionOf(abs)
    const mime = mimeFromExt(ext)
    // 只接受图片扩展名或明确的图片型元数据;协议相对的奇怪资源先跳过
    const trustworthyKind = cand.kind === 'og' || cand.kind === 'twitter' || cand.kind === 'jsonld' || cand.kind === 'meta' || cand.kind === 'srcset'
    if (!mime && !trustworthyKind) continue
    const w = Number(cand.width) || 0
    const h = Number(cand.height) || 0
    if (w > 0 && h > 0 && w <= 2 && h <= 2) continue // 追踪像素

    const prior = seen.get(abs)
    if (prior) {
      prior.candidateWidth = Math.max(prior.candidateWidth, w)
      prior.evidence.push(cand.kind)
      continue
    }
    const rec = {
      imageUrl: abs,
      sourcePage: pageUrl,
      sourceDomain: hostOf(abs) || pageHost,
      discoveredAt: now,
      width: w || null,
      height: h || null,
      format: ext ? ext.toUpperCase() : null,
      fileSize: null,
      sha256: null,
      phash: null,
      mimeType: mime || null,
      licenseStatus: 'unknown',
      licenseEvidence: [],
      alt: cand.alt || '',
      candidateWidth: w,
      variant: classifyVariant(abs, cand),
      evidence: [cand.kind],
    }
    seen.set(abs, rec)
    out.push(rec)
  }
  return out
}

function classifyVariant(url, cand) {
  if (cand.kind === 'og' || cand.kind === 'jsonld' || cand.kind === 'meta') return 'original'
  if (cand.kind === 'srcset' && Number(cand.width) >= 1000) return 'original'
  if (THUMB_HINT.test(url)) return 'thumb'
  return 'unknown'
}

/** 同一页面内按 imageUrl 去重,保留信息量最大的那条 */
export function dedupeAssets(list) {
  const map = new Map()
  for (const it of list) {
    const k = it.imageUrl
    const prev = map.get(k)
    if (!prev) { map.set(k, it); continue }
    map.set(k, {
      ...prev,
      width: prev.width || it.width,
      height: prev.height || it.height,
      candidateWidth: Math.max(prev.candidateWidth || 0, it.candidateWidth || 0),
      evidence: Array.from(new Set([...(prev.evidence || []), ...(it.evidence || [])])),
    })
  }
  return [...map.values()]
}
