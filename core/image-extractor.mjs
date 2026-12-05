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

/** 响应式图片变体归一到同一 key(去掉 -1024x535 / _300x200 以及 w/h 参数) */
export function responsiveImageKey(raw) {
  try {
    const u = new URL(String(raw || ''))
    const pathKey = u.pathname.replace(/[-_.]\d{2,4}x\d{2,4}(?=\.[a-z0-9]{2,5}$)/i, '')
    const q = new URLSearchParams()
    for (const [k, v] of u.searchParams) {
      if (/^(w|h|width|height|size|quality|q)$/i.test(k)) continue
      // Squarespace 等 CDN 用 ?format=1500w 表示尺寸,不能当成不同图片
      if (/^format$/i.test(k) && /^(\d+[wh]|original)$/i.test(String(v || ''))) continue
      q.append(k, v)
    }
    q.sort()
    return u.host.toLowerCase() + pathKey + (q.toString() ? '?' + q.toString() : '')
  } catch { return String(raw || '') }
}

/** 同一页面内按 imageUrl 去重,再把同图的响应式尺寸合并,保留最大尺寸与最完整的文本证据 */
export function dedupeAssets(list) {
  const map = new Map()
  for (const it of list) {
    const k = responsiveImageKey(it.imageUrl)
    const prev = map.get(k)
    if (!prev) { map.set(k, it); continue }
    const bigger = (it.candidateWidth || it.width || 0) > (prev.candidateWidth || prev.width || 0)
    const keep = bigger ? it : prev
    const other = bigger ? prev : it
    const merged = Object.assign({}, keep, {
      width: keep.width || other.width,
      height: keep.height || other.height,
      candidateWidth: Math.max(prev.candidateWidth || 0, it.candidateWidth || 0, prev.width || 0, it.width || 0),
      evidence: Array.from(new Set([...(prev.evidence || []), ...(it.evidence || [])])),
    })
    for (const k2 of ['alt', 'imgTitle', 'caption', 'nearbyText', 'anchorText']) {
      if (!merged[k2] && other[k2]) merged[k2] = other[k2]
    }
    map.set(k, merged)
  }
  const result = [...map.values()]
  // 同一页面上同一条 alt/imgTitle 出现在多张不同图片上,通常是站点模板/合集页文本,
  // 不能作为某一张图的局部证据;标出来让评分器降级为待复核。
  const altCount = new Map()
  const titleCount = new Map()
  for (const a of result) {
    const alt = String(a.alt || '').trim().toLowerCase()
    const title = String(a.imgTitle || '').trim().toLowerCase()
    const page = String(a.sourcePage || '')
    if (alt) altCount.set(page + '\n' + alt, (altCount.get(page + '\n' + alt) || 0) + 1)
    if (title) titleCount.set(page + '\n' + title, (titleCount.get(page + '\n' + title) || 0) + 1)
  }
  const maxAreaByPage = new Map()
  for (const a of result) {
    const page = String(a.sourcePage || '')
    const area = (Number(a.width) || 0) * (Number(a.height) || 0)
    if (page && area > (maxAreaByPage.get(page) || 0)) maxAreaByPage.set(page, area)
  }
  for (const a of result) {
    const page = String(a.sourcePage || '')
    const alt = String(a.alt || '').trim().toLowerCase()
    const title = String(a.imgTitle || '').trim().toLowerCase()
    if (alt && (altCount.get(page + '\n' + alt) || 0) > 1) a.altShared = true
    if (title && (titleCount.get(page + '\n' + title) || 0) > 1) a.imgTitleShared = true
    a.pageMaxArea = maxAreaByPage.get(page) || 0
  }
  return result
}
