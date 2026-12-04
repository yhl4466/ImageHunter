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
 * 3.1:同时带上页面上下文(标题/描述/H1/正文)与图片局部上下文(alt/title/图注/附近文字/锚文本),
 * 保证评分器拿到的是完整证据,而不是只有 URL。
 */
export function extractImages(parsed, pageUrl, opts) {
  const o = opts || {}
  const base = parsed && parsed.baseHref ? parsed.baseHref : pageUrl
  const out = []
  const seen = new Map()
  const now = o.discoveredAt || new Date().toISOString()
  const pageHost = hostOf(pageUrl)
  const page = {
    pageTitle: String((parsed && parsed.title) || '').slice(0, 300),
    pageDescription: String((parsed && (parsed.description || (parsed.meta && parsed.meta.description))) || '').slice(0, 500),
    pageH1: String((parsed && parsed.h1) || '').slice(0, 300),
    pageText: String((parsed && parsed.text) || '').slice(0, 4000),
  }

  for (const cand of (parsed && parsed.images) || []) {
    const abs = normalizeUrl(cand.url, base)
    if (!abs) continue
    if (/^data:|^blob:|^about:/i.test(abs)) continue
    const ext = extensionOf(abs)
    const mime = mimeFromExt(ext)
    const trustworthyKind = cand.kind === 'og' || cand.kind === 'twitter' || cand.kind === 'jsonld' || cand.kind === 'meta' || cand.kind === 'srcset'
    if (!mime && !trustworthyKind) continue
    const w = Number(cand.width) || 0
    const h = Number(cand.height) || 0
    if (w > 0 && h > 0 && w <= 2 && h <= 2) continue

    const local = {
      alt: String(cand.alt || '').slice(0, 300),
      imgTitle: String(cand.title || '').slice(0, 300),
      caption: String(cand.caption || '').slice(0, 400),
      nearbyText: String(cand.nearbyText || '').slice(0, 400),
      anchorText: String(cand.anchorText || '').slice(0, 300),
    }

    const prior = seen.get(abs)
    if (prior) {
      prior.candidateWidth = Math.max(prior.candidateWidth, w)
      prior.evidence.push(cand.kind)
      for (const k of Object.keys(local)) if (!prior[k] && local[k]) prior[k] = local[k]
      continue
    }
    const rec = Object.assign({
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
      candidateWidth: w,
      variant: classifyVariant(abs, cand),
      evidence: [cand.kind],
    }, page, local)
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
    const merged = Object.assign({}, prev, {
      width: prev.width || it.width,
      height: prev.height || it.height,
      candidateWidth: Math.max(prev.candidateWidth || 0, it.candidateWidth || 0),
      evidence: Array.from(new Set([...(prev.evidence || []), ...(it.evidence || [])])),
    })
    for (const k2 of ['alt', 'imgTitle', 'caption', 'nearbyText', 'anchorText']) {
      if (!merged[k2] && it[k2]) merged[k2] = it[k2]
    }
    map.set(k, merged)
  }
  return [...map.values()]
}
