/**
 * URL 工具:规范化、同域判断、图片判定、作用域校验。
 * 目标:同一个资源在不同写法下得到同一个 key,便于去重与队列判重。
 */

const IMAGE_EXT = new Set([
  'jpg', 'jpeg', 'jpe', 'jfif', 'png', 'apng', 'gif', 'webp', 'avif',
  'svg', 'bmp', 'ico', 'tif', 'tiff', 'heic', 'heif',
])

// 明确不是网页的扩展名:遇到直接不当作页面抓取
const NON_PAGE_EXT = new Set([
  'zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'pdf', 'doc', 'docx', 'xls',
  'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'mp3', 'mp4', 'm4a', 'avi', 'mov',
  'mkv', 'flv', 'wmv', 'exe', 'dmg', 'apk', 'iso', 'woff', 'woff2', 'ttf',
  'eot', 'css', 'js', 'mjs', 'json', 'xml', 'rss', 'map',
])

const TRACKING_PARAMS = [
  /^utm_/i, /^ga_/i, /^fbclid$/i, /^gclid$/i, /^yclid$/i, /^msclkid$/i,
  /^mc_cid$/i, /^mc_eid$/i, /^ref$/i, /^ref_src$/i, /^spm$/i, /^from$/i,
  /^_ga$/i, /^igshid$/i, /^share_/i,
]

function stripBrackets(host) {
  const h = String(host || '')
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h
}

/**
 * 规范化 URL;不可用(非 http/https、解析失败)时返回 null。
 * - 去掉 fragment
 * - host 小写、去尾点、去默认端口
 * - 去掉跟踪参数,其余参数按名称+值排序(同参数不同顺序视为同一页面)
 * - 路径压缩重复斜杠,空路径补 '/'
 */
export function normalizeUrl(raw, base) {
  if (raw == null) return null
  const s = String(raw).trim()
  if (!s || s.startsWith('#') || /^(mailto|javascript|tel|data|blob|about):/i.test(s)) return null
  let u
  try { u = base ? new URL(s, base) : new URL(s) } catch { return null }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null

  u.hash = ''
  u.hostname = stripBrackets(u.hostname).toLowerCase().replace(/\.+$/, '')
  if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) u.port = ''

  const kept = []
  for (const [k, v] of u.searchParams.entries()) {
    if (TRACKING_PARAMS.some((re) => re.test(k))) continue
    kept.push([k, v])
  }
  kept.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
  const qs = kept.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&')
  u.search = qs ? '?' + qs : ''

  const pathname = u.pathname.replace(/\/{2,}/g, '/')
  u.pathname = pathname || '/'
  return u.toString()
}

/** 稳定短 key:用于内存去重集合 */
export function urlKey(raw, base) {
  const n = normalizeUrl(raw, base)
  return n || ''
}

export function parseUrl(raw, base) {
  const n = normalizeUrl(raw, base)
  if (!n) return null
  try { return new URL(n) } catch { return null }
}

export function hostOf(urlOrHost) {
  const s = String(urlOrHost || '')
  if (s.includes('://')) {
    try { return stripBrackets(new URL(s).hostname).toLowerCase() } catch { return '' }
  }
  return stripBrackets(s).toLowerCase()
}

/** 主页域名(去掉 www.;保留其余子域) */
export function baseHost(host) {
  const h = hostOf(host)
  return h.startsWith('www.') ? h.slice(4) : h
}

export function extensionOf(url) {
  let pathname = ''
  try { pathname = new URL(String(url)).pathname } catch { pathname = String(url).split(/[?#]/)[0] }
  const m = /\.([a-z0-9]{1,6})$/i.exec(pathname)
  return m ? m[1].toLowerCase() : ''
}

export function isImageUrl(url) {
  return IMAGE_EXT.has(extensionOf(url))
}

export function isProbablyPage(url) {
  const ext = extensionOf(url)
  if (!ext) return true
  if (IMAGE_EXT.has(ext)) return false
  return !NON_PAGE_EXT.has(ext)
}

/**
 * 目标是否在允许的域名范围内。
 * allowedHosts 为空时退化为"与种子同站"。
 */
export function withinScope(url, allowedHosts, opts) {
  const host = hostOf(url)
  if (!host) return false
  const list = (allowedHosts || []).map((h) => String(h).toLowerCase()).filter(Boolean)
  if (!list.length) return false
  const allowSub = !opts || opts.subdomains !== false
  for (const allowed of list) {
    const a = baseHost(allowed)
    if (host === a) return true
    if (allowSub && host.endsWith('.' + a)) return true
  }
  return false
}

/** 判断 a 是否与 b 同站(用于默认作用域) */
export function sameSite(a, b) {
  return baseHost(hostOf(a)) === baseHost(hostOf(b)) && !!hostOf(a)
}
