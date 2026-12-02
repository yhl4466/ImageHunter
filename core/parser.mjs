/**
 * 容错 HTML 解析器:不依赖第三方库,扫描标签 + 属性,
 * 提取图片候选(src、srcset、picture、data- 懒加载、og/twitter、JSON-LD、CSS)与页面链接。
 * 只做"发现",不做渲染;畸形 HTML 不应抛错。
 */

const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noscript', 'svg'])

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  '#39': "'", '#34': '"', '#38': '&', '#x27': "'", '#x2f': '/', '#47': '/',
}

export function decodeEntities(s) {
  return String(s == null ? '' : s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (all, name) => {
    const key = name.toLowerCase()
    if (ENTITIES[key] != null) return ENTITIES[key]
    if (key.startsWith('#x')) {
      const code = parseInt(key.slice(2), 16)
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : all
    }
    if (key.startsWith('#')) {
      const code = parseInt(key.slice(1), 10)
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : all
    }
    return all
  })
}

/** 解析单个标签的属性串 */
export function parseAttrs(text) {
  const attrs = {}
  const re = /([^\s"'>/=]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
  let m
  while ((m = re.exec(text))) {
    const name = m[1].toLowerCase()
    if (!name) continue
    let value = m[2] == null ? '' : (m[3] != null ? m[3] : (m[4] != null ? m[4] : m[5]))
    value = decodeEntities(value || '')
    if (!(name in attrs)) attrs[name] = value
  }
  return attrs
}

function isTagStart(s, i) {
  const c = s[i + 1]
  return c && /[a-zA-Z]/.test(c)
}

/** 从 i(指向 '<')开始扫描一个标签;返回 {name, attrs, end} 或 null */
function readTag(s, i) {
  let j = i + 1
  let name = ''
  while (j < s.length && /[a-zA-Z0-9:-]/.test(s[j])) name += s[j++]
  if (!name) return null
  let inQuote = null
  let k = j
  for (; k < s.length; k++) {
    const ch = s[k]
    if (inQuote) { if (ch === inQuote) inQuote = null; continue }
    if (ch === '"' || ch === "'") { inQuote = ch; continue }
    if (ch === '>') break
  }
  const raw = s.slice(j, k)
  const closed = k < s.length
  return { name: name.toLowerCase(), attrs: parseAttrs(raw), end: closed ? k + 1 : s.length }
}

/** 解析 srcset,返回 [{url, descriptor, width, density}] */
export function parseSrcset(value) {
  const out = []
  const s = String(value || '')
  let i = 0
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i])) i++
    if (i >= s.length) break
    const start = i
    while (i < s.length && !/\s/.test(s[i])) i++
    let url = s.slice(start, i).replace(/,$/, '')
    let desc = ''
    const dstart = i
    while (i < s.length && s[i] !== ',') i++
    desc = s.slice(dstart, i).trim()
    i++
    if (!url) continue
    const wm = /^(\d+)w$/.exec(desc)
    const xm = /^([\d.]+)x$/.exec(desc)
    out.push({
      url,
      descriptor: desc,
      width: wm ? Number(wm[1]) : 0,
      density: xm ? Number(xm[1]) : 0,
    })
  }
  return out
}

function cssUrls(text) {
  const out = []
  const re = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi
  let m
  while ((m = re.exec(String(text || '')))) out.push(m[2].trim())
  return out
}

function collectJsonLdImages(node, acc, depth) {
  if (!node || depth > 6) return
  if (Array.isArray(node)) { for (const x of node) collectJsonLdImages(x, acc, depth + 1); return }
  if (typeof node !== 'object') return
  for (const [k, v] of Object.entries(node)) {
    if (/^(image|thumbnailUrl|contentUrl)$/i.test(k)) {
      if (typeof v === 'string') acc.push(v)
      else if (v && typeof v === 'object' && typeof v.url === 'string') acc.push(v.url)
      else if (Array.isArray(v)) for (const x of v) { if (typeof x === 'string') acc.push(x); else if (x && x.url) acc.push(x.url) }
    } else {
      collectJsonLdImages(v, acc, depth + 1)
    }
  }
}

/**
 * 主入口。
 * 返回 {
 *   title, lang, baseHref, canonical,
 *   images: [{url, kind, width, height, alt}],
 *   links: [{href, rel, text}],
 *   meta: {ogImage[], twitterImage[], description, robots}
 * }
 */
export function parseHtml(html, pageUrl) {
  const s = String(html || '')
  const out = {
    title: '', lang: '', baseHref: '', canonical: '',
    images: [], links: [],
    meta: { ogImage: [], twitterImage: [], description: '', robots: '' },
  }
  const scripts = []
  const cssChunks = []
  let titleText = ''

  let i = 0
  const n = s.length
  while (i < n) {
    const lt = s.indexOf('<', i)
    if (lt < 0) break
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4)
      i = end < 0 ? n : end + 3
      continue
    }
    if (!isTagStart(s, lt)) { i = lt + 1; continue }
    const tag = readTag(s, lt)
    if (!tag) { i = lt + 1; continue }
    const { name, attrs } = tag
    i = tag.end

    if (name === 'html' && attrs.lang) out.lang = attrs.lang
    if (name === 'base' && attrs.href && !out.baseHref) out.baseHref = attrs.href
    if (name === 'link' && attrs.rel) {
      const rel = attrs.rel.toLowerCase()
      if (rel.includes('canonical') && attrs.href) out.canonical = attrs.href
    }

    if (name === 'meta') {
      const key = (attrs.property || attrs.name || attrs.itemprop || '').toLowerCase()
      const content = attrs.content || ''
      if (key === 'og:image' || key === 'og:image:url' || key === 'og:image:secure_url') out.meta.ogImage.push(content)
      else if (key === 'twitter:image' || key === 'twitter:image:src') out.meta.twitterImage.push(content)
      else if (key === 'description') out.meta.description = content
      else if (key === 'robots') out.meta.robots = content
      else if (key === 'image' && attrs.itemprop) out.images.push({ url: content, kind: 'meta', width: 0, height: 0, alt: '' })
    }

    if (name === 'img') {
      if (attrs.src) out.images.push({ url: attrs.src, kind: 'img', width: Number(attrs.width) || 0, height: Number(attrs.height) || 0, alt: attrs.alt || '' })
      for (const k of ['data-src', 'data-original', 'data-lazy-src', 'data-echo', 'data-url', 'data-image']) {
        if (attrs[k]) out.images.push({ url: attrs[k], kind: 'lazy', width: 0, height: 0, alt: attrs.alt || '' })
      }
      if (attrs.srcset) {
        for (const cand of parseSrcset(attrs.srcset)) out.images.push({ url: cand.url, kind: 'srcset', width: cand.width, height: 0, alt: attrs.alt || '' })
      }
      if (attrs['data-srcset']) {
        for (const cand of parseSrcset(attrs['data-srcset'])) out.images.push({ url: cand.url, kind: 'srcset', width: cand.width, height: 0, alt: attrs.alt || '' })
      }
      if (attrs.poster) out.images.push({ url: attrs.poster, kind: 'poster', width: 0, height: 0, alt: '' })
      if (attrs.style) for (const u of cssUrls(attrs.style)) out.images.push({ url: u, kind: 'css', width: 0, height: 0, alt: '' })
    }

    if (name === 'source') {
      if (attrs.srcset) for (const cand of parseSrcset(attrs.srcset)) out.images.push({ url: cand.url, kind: 'srcset', width: cand.width, height: 0, alt: '' })
      if (attrs.src) out.images.push({ url: attrs.src, kind: 'img', width: 0, height: 0, alt: '' })
    }

    if (name === 'video' && attrs.poster) out.images.push({ url: attrs.poster, kind: 'poster', width: 0, height: 0, alt: '' })

    if (name === 'a' && attrs.href) {
      out.links.push({
        href: attrs.href,
        rel: (attrs.rel || '').toLowerCase(),
        text: (attrs.title || attrs['aria-label'] || '').trim(),
      })
    }

    if (name === 'style') {
      const end = s.toLowerCase().indexOf('</style', i)
      const body = s.slice(i, end < 0 ? n : end)
      cssChunks.push(body)
      i = end < 0 ? n : end
      continue
    }

    if (name === 'script') {
      const end = s.toLowerCase().indexOf('</script', i)
      const body = s.slice(i, end < 0 ? n : end)
      if (/ld\+json/i.test(attrs.type || '')) scripts.push(body)
      i = end < 0 ? n : end
      continue
    }

    if (name === 'title') {
      const end = s.toLowerCase().indexOf('</title', i)
      titleText += s.slice(i, end < 0 ? n : end) + ' '
      i = end < 0 ? n : end
      continue
    }

    if (RAW_TEXT.has(name)) {
      const close = s.toLowerCase().indexOf('</' + name, i)
      i = close < 0 ? n : close
      continue
    }
  }

  out.title = decodeEntities(titleText).replace(/\s+/g, ' ').trim()
  for (const chunk of cssChunks) for (const u of cssUrls(chunk)) out.images.push({ url: u, kind: 'css', width: 0, height: 0, alt: '' })

  for (const raw of scripts) {
    let data
    try { data = JSON.parse(raw.trim().replace(/^\s*<!--/, '').replace(/-->\s*$/, '')) } catch { continue }
    const imgs = []
    collectJsonLdImages(data, imgs, 0)
    for (const u of imgs) out.images.push({ url: u, kind: 'jsonld', width: 0, height: 0, alt: '' })
  }

  for (const u of out.meta.ogImage) out.images.push({ url: u, kind: 'og', width: 0, height: 0, alt: '' })
  for (const u of out.meta.twitterImage) out.images.push({ url: u, kind: 'twitter', width: 0, height: 0, alt: '' })

  return out
}
