/**
 * 容错 HTML 解析器:扫描标签 + 属性,同时收集"图片上下文"。
 * 3.1 起除 url 外,还为每张图记录 alt/title/图注/附近文字/所属链接文本,
 * 并把页面标题、描述、H1、正文片段一起带出,供相关性评分使用。
 */

const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noscript', 'svg'])
const BLOCK = new Set(['p', 'div', 'li', 'tr', 'section', 'article', 'br', 'td', 'dd', 'figcaption'])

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

export function parseSrcset(value) {
  const out = []
  const s = String(value || '')
  let i = 0
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i])) i++
    if (i >= s.length) break
    const start = i
    while (i < s.length && !/\s/.test(s[i])) i++
    const url = s.slice(start, i).replace(/,$/, '')
    const dstart = i
    while (i < s.length && s[i] !== ',') i++
    const desc = s.slice(dstart, i).trim()
    i++
    if (!url) continue
    const wm = /^(\d+)w$/.exec(desc)
    const xm = /^([\d.]+)x$/.exec(desc)
    out.push({ url, descriptor: desc, width: wm ? Number(wm[1]) : 0, density: xm ? Number(xm[1]) : 0 })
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

function tail(text, n) {
  const s = String(text || '').trim()
  return s.length > n ? s.slice(-n) : s
}

/**
 * 解析页面。
 * 返回 {
 *   title, lang, baseHref, canonical, description, h1, headings[], text,
 *   images: [{url, kind, width, height, alt, title, caption, nearbyText, anchorText}],
 *   links: [{href, rel, text}],
 *   meta: {ogImage[], twitterImage[], description, robots}
 * }
 */
export function parseHtml(html, pageUrl) {
  const s = String(html || '')
  const out = {
    title: '', lang: '', baseHref: '', canonical: '', description: '', h1: '', headings: [], text: '', mainText: '',
    images: [], links: [],
    meta: { ogImage: [], twitterImage: [], description: '', robots: '' },
  }
  const scripts = []
  const cssChunks = []
  let titleText = ''
  let textBuf = ''
  let mainBuf = ''
  let mainDepth = 0
  let headingBuf = null
  let headingTag = ''
  const anchors = []
  const figures = []
  let captionTarget = null

  const pushText = (raw) => {
    const t = decodeEntities(raw).replace(/\s+/g, ' ')
    if (!t.trim()) return
    textBuf = (textBuf + ' ' + t).slice(-8000)
    if (mainDepth > 0) mainBuf = (mainBuf + ' ' + t).slice(-8000)
    if (headingBuf != null) headingBuf = (headingBuf + ' ' + t).slice(0, 300)
    if (captionTarget) captionTarget.caption = (captionTarget.caption + ' ' + t).slice(0, 400)
    for (const a of anchors) a.text = (a.text + ' ' + t).slice(0, 300)
  }

  const pushImage = (rec) => {
    out.images.push(rec)
    if (anchors.length) anchors[anchors.length - 1].images.push(rec)
    if (figures.length) figures[figures.length - 1].images.push(rec)
  }

  let i = 0
  const n = s.length
  while (i < n) {
    const lt = s.indexOf('<', i)
    if (lt < 0) { pushText(s.slice(i)); break }
    if (lt > i) pushText(s.slice(i, lt))
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4)
      i = end < 0 ? n : end + 3
      continue
    }
    if (s[lt + 1] === '/') {
      const m = /^<\/([a-zA-Z0-9:-]+)/.exec(s.slice(lt, lt + 40))
      const cname = m ? m[1].toLowerCase() : ''
      if (cname === 'main' || cname === 'article') mainDepth = Math.max(0, mainDepth - 1)
      if (cname === 'a' && anchors.length) {
        const a = anchors.pop()
        const link = a.link
        if (link) link.text = (a.text || '').trim().slice(0, 200) || link.text
      } else if (cname === 'figcaption') {
        captionTarget = null
      } else if (cname === 'figure' && figures.length) {
        const fig = figures.pop()
        if (fig.caption) for (const img of fig.images) if (!img.caption) img.caption = fig.caption
      } else if ((cname === 'h1' || cname === 'h2' || cname === 'h3') && headingBuf != null) {
        const txt = headingBuf.trim().slice(0, 200)
        if (txt) {
          out.headings.push(txt)
          if (!out.h1 && cname === 'h1') out.h1 = txt
        }
        headingBuf = null
      }
      const gt = s.indexOf('>', lt)
      i = gt < 0 ? n : gt + 1
      continue
    }
    if (!isTagStart(s, lt)) { i = lt + 1; continue }
    const tag = readTag(s, lt)
    if (!tag) { i = lt + 1; continue }
    const { name, attrs } = tag
    i = tag.end
    if (name === 'main' || name === 'article') mainDepth += 1

    if (name === 'html' && attrs.lang) out.lang = attrs.lang
    if (name === 'base' && attrs.href && !out.baseHref) out.baseHref = attrs.href
    if (name === 'link' && attrs.rel && attrs.rel.toLowerCase().includes('canonical') && attrs.href) out.canonical = attrs.href

    if (name === 'meta') {
      const key = (attrs.property || attrs.name || attrs.itemprop || '').toLowerCase()
      const content = attrs.content || ''
      if (key === 'og:image' || key === 'og:image:url' || key === 'og:image:secure_url') out.meta.ogImage.push(content)
      else if (key === 'twitter:image' || key === 'twitter:image:src') out.meta.twitterImage.push(content)
      else if (key === 'description' || key === 'og:description') out.meta.description = content
      else if (key === 'robots') out.meta.robots = content
      else if (key === 'image' && attrs.itemprop) pushImage({ url: content, kind: 'meta', width: 0, height: 0, alt: '', title: '', caption: '', nearbyText: '', anchorText: '' })
    }

    if (name === 'img') {
      const base = {
        kind: 'img', width: Number(attrs.width) || 0, height: Number(attrs.height) || 0,
        alt: attrs.alt || '', title: attrs.title || '',
        caption: captionTarget ? captionTarget.caption : '',
        nearbyText: tail(textBuf, 240),
        anchorText: anchors.length ? anchors[anchors.length - 1].text : '',
      }
      if (attrs.src) pushImage(Object.assign({}, base, { url: attrs.src }))
      for (const k of ['data-src', 'data-original', 'data-lazy-src', 'data-echo', 'data-url', 'data-image']) {
        if (attrs[k]) pushImage(Object.assign({}, base, { url: attrs[k], kind: 'lazy' }))
      }
      if (attrs.srcset) for (const c of parseSrcset(attrs.srcset)) pushImage(Object.assign({}, base, { url: c.url, kind: 'srcset', width: c.width }))
      if (attrs['data-srcset']) for (const c of parseSrcset(attrs['data-srcset'])) pushImage(Object.assign({}, base, { url: c.url, kind: 'srcset', width: c.width }))
      if (attrs.poster) pushImage(Object.assign({}, base, { url: attrs.poster, kind: 'poster' }))
      if (attrs.style) for (const u of cssUrls(attrs.style)) pushImage(Object.assign({}, base, { url: u, kind: 'css' }))
    }

    if (name === 'source') {
      const base = { kind: 'srcset', width: 0, height: 0, alt: '', title: '', caption: '', nearbyText: tail(textBuf, 240), anchorText: anchors.length ? anchors[anchors.length - 1].text : '' }
      if (attrs.srcset) for (const c of parseSrcset(attrs.srcset)) pushImage(Object.assign({}, base, { url: c.url, width: c.width }))
      if (attrs.src) pushImage(Object.assign({}, base, { url: attrs.src, kind: 'img' }))
    }

    if (name === 'video' && attrs.poster) pushImage({ url: attrs.poster, kind: 'poster', width: 0, height: 0, alt: '', title: '', caption: '', nearbyText: tail(textBuf, 240), anchorText: '' })

    if (name === 'a' && attrs.href) {
      const link = { href: attrs.href, rel: (attrs.rel || '').toLowerCase(), text: (attrs.title || attrs['aria-label'] || '').trim() }
      out.links.push(link)
      anchors.push({ link, text: '', images: [] })
    }

    if (name === 'figure') figures.push({ caption: '', images: [] })
    if (name === 'figcaption') { if (figures.length) { figures[figures.length - 1].caption = ''; captionTarget = figures[figures.length - 1] } }
    if (name === 'h1' || name === 'h2' || name === 'h3') { headingBuf = ''; headingTag = name }

    if (BLOCK.has(name)) textBuf = tail(textBuf, 600)

    if (name === 'style') {
      const end = s.toLowerCase().indexOf('</style', i)
      cssChunks.push(s.slice(i, end < 0 ? n : end))
      i = end < 0 ? n : end
      continue
    }
    if (name === 'script') {
      const end = s.toLowerCase().indexOf('</script', i)
      if (/ld\+json/i.test(attrs.type || '')) scripts.push(s.slice(i, end < 0 ? n : end))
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
  out.description = out.meta.description
  out.text = textBuf.trim().slice(0, 6000)
  out.mainText = mainBuf.trim().slice(0, 6000)
  if (!out.h1 && out.headings.length) out.h1 = out.headings[0]

  for (const chunk of cssChunks) for (const u of cssUrls(chunk)) pushImage({ url: u, kind: 'css', width: 0, height: 0, alt: '', title: '', caption: '', nearbyText: '', anchorText: '' })
  for (const raw of scripts) {
    let data
    try { data = JSON.parse(raw.trim().replace(/^\s*<!--/, '').replace(/-->\s*$/, '')) } catch { continue }
    const imgs = []
    collectJsonLdImages(data, imgs, 0)
    for (const u of imgs) pushImage({ url: u, kind: 'jsonld', width: 0, height: 0, alt: '', title: '', caption: '', nearbyText: '', anchorText: '' })
  }
  for (const u of out.meta.ogImage) pushImage({ url: u, kind: 'og', width: 0, height: 0, alt: '', title: '', caption: '', nearbyText: '', anchorText: '' })
  for (const u of out.meta.twitterImage) pushImage({ url: u, kind: 'twitter', width: 0, height: 0, alt: '', title: '', caption: '', nearbyText: '', anchorText: '' })

  return out
}
