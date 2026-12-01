import { classify, classifyCode, TIER } from './license.mjs'
import { proxyFetch } from './proxy.mjs'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const BOT_UA = 'ImageHunter/1.0 (local personal use)'
const BING_LICENSE = '+filterui:license-L1_L2_L3_L4'

function qs(o) {
  return Object.keys(o).filter(function (k) { return o[k] !== undefined && o[k] !== null && o[k] !== '' })
    .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(o[k]) }).join('&')
}

/** 统一 GET:按引擎声明决定走代理还是直连,返回 {status,text,json} */
async function get(url, ctx, opts) {
  opts = opts || {}
  const headers = Object.assign({
    'user-agent': opts.bot ? BOT_UA : UA,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    accept: opts.accept || '*/*',
  }, opts.headers || {})
  if (opts.referer) headers.referer = opts.referer
  const timeout = opts.timeout || 20000
  if (opts.proxy && ctx && ctx.proxy) {
    const r = await proxyFetch(url, { proxy: ctx.proxy, timeout: timeout, headers: headers })
    const text = r.text()
    return { status: r.status, text: function () { return text }, json: function () { return JSON.parse(text) } }
  }
  const ctl = new AbortController()
  const timer = setTimeout(function () { ctl.abort() }, timeout)
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: headers, redirect: 'follow' })
    const text = await r.text()
    return { status: r.status, text: function () { return text }, json: function () { return JSON.parse(text) } }
  } finally { clearTimeout(timer) }
}

/** 带重试的 GET(博物馆接口偶发超时/截断) */
async function getRetry(url, ctx, opts, attempts) {
  const n = attempts || 3
  let last = null
  for (let i = 0; i < n; i++) {
    try {
      const r = await get(url, ctx, opts)
      if (r.status === 200) {
        try { r.json(); return r } catch (e) { /* JSON 截断时重试 */ }
      }
      last = 'HTTP ' + r.status
    } catch (e) { last = String(e.message || e) }
    await new Promise(function (res) { setTimeout(res, 600 * (i + 1)) })
  }
  throw new Error((opts && opts.name ? opts.name + ' ' : '') + (last || '请求失败'))
}

function stripTags(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

/* ---------------- Bing 图片(版权筛选) ---------------- */
async function bingSearch(q, limit, ctx, opts) {
  opts = opts || {}
  const out = []
  const seen = new Set()
  for (let page = 0; page < 6 && out.length < limit; page++) {
    const params = { q: q, first: page * 35, count: 35, mmasync: 1, form: 'IRFLTR' }
    if (!opts.anyLicense) params.qft = BING_LICENSE
    const url = 'https://www.bing.com/images/async?' + qs(params)
    let html = ''
    try {
      const r = await get(url, ctx, { referer: 'https://www.bing.com/images/search?q=' + encodeURIComponent(q), accept: 'text/html' })
      if (r.status !== 200) break
      html = r.text()
    } catch (e) { break }
    const re = /class="iusc"[^>]*?m="([^"]+)"/g
    let m
    let pageHits = 0
    while ((m = re.exec(html))) {
      let j
      try { j = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')) } catch (e) { continue }
      const src = j.murl
      if (!src || seen.has(src)) continue
      seen.add(src)
      pageHits++
      let thumb = j.turl || src
      thumb = thumb.replace(/^https?:\/\/[a-z0-9-]+\.mm\.bing\.net\//i, 'https://th.bing.com/')
      out.push({
        engine: 'bing', url: src, thumb: thumb, page: j.purl || '', title: stripTags(j.t || j.desc || ''),
        width: 0, height: 0,
        license: opts.anyLicense
          ? { code: 'unknown', label: 'Bing 全量·授权未知', tier: TIER.UNKNOWN, note: '未启用版权筛选,请自行核对' }
          : { code: 'bing-free', label: 'Bing 版权筛选·可免费使用', tier: TIER.CC, note: 'Bing 按其版权筛选返回,建议到来源页复核' },
      })
      if (out.length >= limit) return out
    }
    if (!pageHits) break
  }
  return out
}

/* ---------------- Wikimedia Commons ---------------- */
async function wikimediaSearch(q, limit, ctx) {
  const url = 'https://commons.wikimedia.org/w/api.php?' + qs({
    action: 'query', format: 'json', formatversion: 2, generator: 'search', gsrnamespace: 6,
    gsrsearch: 'filetype:bitmap ' + q, gsrlimit: Math.min(limit, 50),
    prop: 'imageinfo', iiprop: 'url|size|extmetadata|mime', iiurlwidth: 480,
  })
  let j = null, last = ''
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await get(url, ctx, { bot: true, accept: 'application/json' })
    if (r.status === 200) { j = r.json(); break }
    last = 'wikimedia HTTP ' + r.status
    if (r.status !== 429 && r.status < 500) break
    await new Promise(function (res) { setTimeout(res, 1200 * (attempt + 1)) })
  }
  if (!j) throw new Error(last || 'wikimedia 无响应')
  const pages = (j.query && j.query.pages) || []
  const out = []
  for (const p of pages) {
    const info = (p.imageinfo || [])[0]
    if (!info || !info.url) continue
    if (!/^image\/(jpeg|png|webp|gif)$/.test(info.mime || '')) continue
    const meta = info.extmetadata || {}
    const licText = stripTags((meta.LicenseShortName && meta.LicenseShortName.value) || '')
    const lic = classify(licText)
    out.push({
      engine: 'wikimedia', url: info.url, thumb: info.thumburl || info.url,
      page: info.descriptionurl || ('https://commons.wikimedia.org/wiki/' + encodeURIComponent(p.title || '')),
      title: stripTags(p.title || '').replace(/^File:/, ''),
      width: info.width || 0, height: info.height || 0,
      license: { code: lic.code, label: licText || lic.label, tier: lic.tier },
      author: stripTags((meta.Artist && meta.Artist.value) || ''),
    })
  }
  return out.slice(0, limit)
}

/* ---------------- Openverse(CC/公有领域聚合,授权明确) ---------------- */
async function openverseSearch(q, limit, ctx) {
  const url = 'https://api.openverse.org/v1/images/?' + qs({ q: q, page_size: Math.min(limit, 50) })
  let r = null
  for (let attempt = 0; attempt < 3; attempt++) {
    r = await get(url, ctx, { proxy: true, accept: 'application/json', timeout: 25000 })
    if (r.status === 200) break
    if (r.status !== 429 && r.status !== 401 && r.status < 500) break
    await new Promise(function (res) { setTimeout(res, 1500 * (attempt + 1)) })
  }
  if (r.status !== 200) throw new Error('openverse HTTP ' + r.status)
  const j = r.json()
  return (j.results || []).map(function (it) {
    const lic = classifyCode(it.license, it.license_version)
    return {
      engine: 'openverse',
      url: it.url,
      thumb: it.thumbnail || it.url,
      page: it.foreign_landing_url || '',
      title: stripTags(it.title || ''),
      width: it.width || 0, height: it.height || 0,
      tags: (it.tags || []).map(function (t) { return t && t.name ? t.name : t }),
      license: Object.assign({}, lic, { text: (it.license || '').toUpperCase(), provider: it.provider, creator: it.creator }),
    }
  }).filter(function (x) { return !!x.url }).slice(0, limit)
}

/* ---------------- DuckDuckGo(经代理) ---------------- */
async function ddgSearch(q, limit, ctx) {
  const h = await get('https://duckduckgo.com/?' + qs({ q: q, iax: 'images', ia: 'images' }), ctx, { proxy: true, accept: 'text/html', timeout: 20000 })
  const vm = /vqd=["']?([\d-]+)["']?/.exec(h.text())
  if (!vm) throw new Error('DDG 拿不到 vqd')
  const r = await get('https://duckduckgo.com/i.js?' + qs({ l: 'wt-wt', o: 'json', q: q, vqd: vm[1], f: ',,,', p: 1 }), ctx, { proxy: true, accept: 'application/json', referer: 'https://duckduckgo.com/', timeout: 25000 })
  if (r.status !== 200) throw new Error('DDG HTTP ' + r.status)
  const j = r.json()
  return (j.results || []).slice(0, limit).map(function (it) {
    return {
      engine: 'duckduckgo', url: it.image, thumb: it.thumbnail, page: it.url || '',
      title: stripTags(it.title || ''), width: it.width || 0, height: it.height || 0,
      license: { code: 'unknown', label: '未标注授权', tier: TIER.UNKNOWN },
    }
  }).filter(function (x) { return !!x.url })
}

/* ---------------- 360 图片 ---------------- */
async function so360Search(q, limit, ctx) {
  const url = 'https://image.so.com/j?' + qs({ q: q, src: 'srp', correct: q, sn: 0, pn: limit })
  const r = await get(url, ctx, { accept: 'application/json' })
  if (r.status !== 200) throw new Error('360 HTTP ' + r.status)
  const j = r.json()
  return (j.list || []).slice(0, limit).map(function (it) {
    return {
      engine: 'so360', url: it.img || it.thumb, thumb: it.thumb || it.img,
      page: it.purl || it.url || '', title: stripTags(it.title || ''),
      width: it.width || 0, height: it.height || 0,
      license: { code: 'unknown', label: '未标注授权(360 图片)', tier: TIER.UNKNOWN },
    }
  }).filter(function (it) { return !!it.url })
}

/* ---------------- ArtStation(经代理,需拉详情拿大图) ---------------- */
async function artstationSearch(q, limit, ctx) {
  const r = await get('https://www.artstation.com/projects.json?' + qs({ q: q, page: 1 }), ctx, { proxy: true, accept: 'application/json', timeout: 25000 })
  if (r.status !== 200) throw new Error('artstation HTTP ' + r.status)
  const j = r.json()
  const list = (j.data || []).slice(0, Math.min(limit, 30))
  const out = []
  for (const p of list) {
    const cover = p.cover || {}
    const thumb = cover.small_square_url || cover.micro_square_image_url || ''
    out.push({
      engine: 'artstation',
      url: cover.small_square_url || '',   // 先占位,详情拿到大图后替换
      thumb: thumb,
      page: p.permalink || ('https://www.artstation.com/artwork/' + p.hash_id),
      title: stripTags(p.title || '') + (p.user && p.user.username ? ' · ' + p.user.username : ''),
      width: 0, height: 0,
      license: { code: 'unknown', label: '未标注授权(ArtStation)', tier: TIER.UNKNOWN },
      _detail: p.hash_id,
      tags: p.tag_list || [],
    })
  }
  // 取前若干个的四舍五入大图
  const enrich = out.slice(0, Math.min(out.length, 10))
  await Promise.all(enrich.map(async function (it) {
    try {
      const d = await get('https://www.artstation.com/projects/' + it._detail + '.json', ctx, { proxy: true, accept: 'application/json', timeout: 20000 })
      if (d.status !== 200) return
      const dj = d.json()
      const asset = (dj.assets || []).filter(function (a) { return a.image_url && a.asset_type !== 'video' && a.asset_type !== 'video_clip' })[0]
      if (asset) {
        it.url = asset.image_url
        it.thumb = asset.small_image_url || asset.medium_image_url || it.thumb
        it.width = asset.width || 0
        it.height = asset.height || 0
      }
    } catch (e) { /* 保留封面 */ }
  }))
  return out.filter(function (x) { return !!x.url })
}


/* ---------------- Wallhaven(壁纸,SFW) ---------------- */
async function wallhavenSearch(q, limit, ctx) {
  const url = 'https://wallhaven.cc/api/v1/search?' + qs({ q: q, purity: 100, categories: '111', sorting: 'relevance', atleast: '1600x900' })
  const r = await get(url, ctx, { proxy: true, accept: 'application/json', timeout: 25000 })
  if (r.status !== 200) throw new Error('wallhaven HTTP ' + r.status)
  const j = r.json()
  return (j.data || []).slice(0, limit).map(function (it) {
    const res = String(it.resolution || '').split('x')
    return {
      engine: 'wallhaven', url: it.path, thumb: (it.thumbs && (it.thumbs.large || it.thumbs.original)) || it.path,
      page: it.url || ('https://wallhaven.cc/w/' + it.id), title: String(it.id || '') + ' · ' + (it.resolution || '') + ' wallpaper',
      width: Number(res[0]) || 0, height: Number(res[1]) || 0,
      license: { code: 'unknown', label: '壁纸站·需遵守站点条款', tier: TIER.UNKNOWN },
    }
  }).filter(function (x) { return !!x.url })
}

/* ---------------- 站点定向(复用 Bing 索引,提升垂类精度) ---------------- */
function makeSiteEngine(id, name, site, note) {
  return {
    id: id, name: name, group: '垂直站(经 Bing 索引)', licenseAware: true, needsProxy: false, note: note,
    search: async function (q, limit, ctx) {
      const items = await bingSearch(q + ' site:' + site, limit, ctx)
      // Bing 有时会忽略 site:,对返回结果做域名校验,宁可为 0 也不混入无关图
      const kept = items.filter(function (it) {
        const hay = (it.page || '') + ' ' + (it.url || '')
        return hay.indexOf(site) >= 0
      })
      return kept.map(function (it) {
        it.engine = id
        it.license = { code: 'bing-free', label: 'Bing 版权筛选·可免费使用', tier: TIER.CC, note: '来自 ' + site + ',需到来源页复核' }
        return it
      })
    },
  }
}

/* ---------------- Unsplash(需 API Key) ---------------- */
async function unsplashSearch(q, limit, ctx) {
  const key = (ctx.keys && ctx.keys.unsplash || '').trim()
  if (!key) throw new Error('未配置 Unsplash Access Key')
  const url = 'https://api.unsplash.com/search/photos?' + qs({ query: q, per_page: Math.min(limit, 30), client_id: key })
  const r = await get(url, ctx, { proxy: true, accept: 'application/json', timeout: 25000 })
  if (r.status === 401 || r.status === 403) throw new Error('Unsplash Key 无效')
  if (r.status !== 200) throw new Error('unsplash HTTP ' + r.status)
  const j = r.json()
  return (j.results || []).map(function (p) {
    return {
      engine: 'unsplash',
      url: p.urls && (p.urls.full || p.urls.regular),
      thumb: p.urls && (p.urls.small || p.urls.thumb),
      page: (p.links && p.links.html) || '',
      title: String(p.alt_description || p.description || '').slice(0, 80) || ('Unsplash ' + (p.id || '')),
      width: p.width || 0, height: p.height || 0,
      license: { code: 'unsplash', label: 'Unsplash License·免费使用', tier: TIER.CC, note: '可不署名使用,禁止转售原图' },
    }
  }).filter(function (x) { return !!x.url })
}

/* ---------------- Pexels(需 API Key) ---------------- */
async function pexelsSearch(q, limit, ctx) {
  const key = (ctx.keys && ctx.keys.pexels || '').trim()
  if (!key) throw new Error('未配置 Pexels API Key')
  const url = 'https://api.pexels.com/v1/search?' + qs({ query: q, per_page: Math.min(limit, 40) })
  const r = await get(url, ctx, { proxy: true, headers: { authorization: key }, accept: 'application/json', timeout: 25000 })
  if (r.status === 401 || r.status === 403) throw new Error('Pexels Key 无效')
  if (r.status !== 200) throw new Error('pexels HTTP ' + r.status)
  const j = r.json()
  return (j.photos || []).map(function (p) {
    return {
      engine: 'pexels',
      url: (p.src && (p.src.large2x || p.src.original || p.src.large)) || '',
      thumb: (p.src && (p.src.medium || p.src.small)) || '',
      page: p.url || '',
      title: String(p.alt || '').slice(0, 80) || ('Pexels ' + (p.id || '')),
      width: p.width || 0, height: p.height || 0,
      license: { code: 'pexels', label: 'Pexels License·免费使用', tier: TIER.CC, note: '免费商用,禁止转售原图/人物肖像商用需谨慎' },
    }
  }).filter(function (x) { return !!x.url })
}


/* ---------------- 公共领域馆藏:Art Institute of Chicago ---------------- */
async function articSearch(q, limit, ctx) {
  const url = 'https://api.artic.edu/api/v1/artworks/search?' + qs({
    q: q, limit: Math.min(limit, 50), fields: 'id,title,image_id,artist_display,date_display',
  })
  const r = await getRetry(url, ctx, { proxy: true, accept: 'application/json', timeout: 25000, name: 'artic' })
  const j = r.json()
  return (j.data || []).filter(function (d) { return d.image_id }).map(function (d) {
    return {
      engine: 'artic',
      url: 'https://www.artic.edu/iiif/2/' + d.image_id + '/full/1686,/0/default.jpg',
      thumb: 'https://www.artic.edu/iiif/2/' + d.image_id + '/full/400,/0/default.jpg',
      page: 'https://www.artic.edu/artworks/' + d.id,
      title: stripTags(d.title || ''),
      width: 0, height: 0,
      license: { code: 'pd', label: '公有领域(芝加哥艺术博物馆开放获取)', tier: TIER.PD },
      tags: [d.artist_display || '', d.date_display || ''],
    }
  }).slice(0, limit)
}

/* ---------------- 克利夫兰艺术博物馆 ---------------- */
async function clevelandSearch(q, limit, ctx) {
  const url = 'https://openaccess-api.clevelandart.org/api/artworks/?' + qs({ q: q, has_image: 1, limit: Math.min(limit, 50) })
  const r = await getRetry(url, ctx, { proxy: true, accept: 'application/json', timeout: 25000, name: 'cleveland' })
  const j = r.json()
  return (j.data || []).filter(function (d) { return d.images && d.images.web && d.images.web.url }).map(function (d) {
    const pd = String(d.share_license_status || '').toLowerCase() === 'cc0'
    return {
      engine: 'cleveland',
      url: d.images.web.url,
      thumb: (d.images.thumb && d.images.thumb.url) || d.images.web.url,
      page: 'https://www.clevelandart.org/art/' + (d.id || ''),
      title: stripTags(d.title || ''),
      width: 0, height: 0,
      license: pd
        ? { code: 'pd', label: 'CC0 公有领域(克利夫兰艺术博物馆)', tier: TIER.PD }
        : { code: 'unknown', label: '克利夫兰馆藏·授权待核实', tier: TIER.UNKNOWN },
      tags: [(d.creators && d.creators[0] && d.creators[0].description) || '', d.type || ''],
    }
  }).slice(0, limit)
}

/* ---------------- NASA 图像库 ---------------- */
async function nasaSearch(q, limit, ctx) {
  const url = 'https://images-api.nasa.gov/search?' + qs({ q: q, media_type: 'image' })
  const r = await getRetry(url, ctx, { proxy: true, accept: 'application/json', timeout: 25000, name: 'nasa' })
  const j = r.json()
  const items = (j.collection && j.collection.items) || []
  return items.map(function (it) {
    const d = (it.data && it.data[0]) || {}
    const thumb = (it.links && it.links[0] && it.links[0].href) || ''
    const id = d.nasa_id || ''
    if (!id) return null
    return {
      engine: 'nasa',
      url: 'https://images-assets.nasa.gov/image/' + id + '/' + id + '~medium.jpg',
      thumb: thumb || ('https://images-assets.nasa.gov/image/' + id + '/' + id + '~thumb.jpg'),
      page: 'https://images.nasa.gov/details-' + encodeURIComponent(id),
      title: stripTags(d.title || ''),
      width: 0, height: 0,
      license: { code: 'pd', label: '公有领域(NASA)', tier: TIER.PD },
      tags: [d.description || '', (d.keywords || []).join(' ')],
    }
  }).filter(Boolean).slice(0, limit)
}

/* ---------------- 美国国会图书馆 ---------------- */
async function locSearch(q, limit, ctx) {
  const url = 'https://www.loc.gov/photos/?' + qs({ q: q, fo: 'json', c: Math.min(limit, 25) })
  let r = null, j = null
  for (let attempt = 0; attempt < 2; attempt++) {
    r = await get(url, ctx, { proxy: true, accept: 'application/json', timeout: 25000 })
    if (r.status !== 200) continue
    try { j = r.json(); break } catch (e) { await new Promise(function (res) { setTimeout(res, 800) }) }
  }
  if (!j) throw new Error('loc HTTP ' + (r && r.status) + ' JSON 解析失败')
  return (j.results || []).map(function (it) {
    let img = it.image_url
    if (Array.isArray(img)) img = img[img.length - 1]
    if (!img) return null
    return {
      engine: 'loc',
      url: String(img).split('#')[0],
      thumb: String(img).split('#')[0],
      page: it.id ? ('https://www.loc.gov/item/' + it.id + '/') : '',
      title: stripTags(it.title || ''),
      width: 0, height: 0,
      license: { code: 'pd', label: '公有领域(美国国会图书馆)', tier: TIER.PD },
      tags: [it.description || ''],
    }
  }).filter(Boolean).slice(0, limit)
}


/* ---------------- Pixabay(需 API Key) ---------------- */
async function pixabaySearch(q, limit, ctx) {
  const key = (ctx.keys && ctx.keys.pixabay || '').trim()
  if (!key) throw new Error('未配置 Pixabay API Key')
  const url = 'https://pixabay.com/api/?' + qs({ key: key, q: q, image_type: 'photo', per_page: Math.min(Math.max(limit, 3), 50), safesearch: 'true' })
  const r = await get(url, ctx, { proxy: true, accept: 'application/json', timeout: 25000 })
  if (r.status !== 200) throw new Error('pixabay HTTP ' + r.status)
  const j = r.json()
  return (j.hits || []).map(function (p) {
    return {
      engine: 'pixabay',
      url: p.largeImageURL || p.webformatURL,
      thumb: p.webformatURL || p.previewURL,
      page: p.pageURL || '',
      title: stripTags(p.tags || ''),
      width: p.imageWidth || 0, height: p.imageHeight || 0,
      license: { code: 'pixabay', label: 'Pixabay 内容许可·免费使用', tier: TIER.CC, note: '免费商用,禁止转售原图' },
      tags: [p.tags || ''],
    }
  }).filter(function (x) { return !!x.url })
}


/* ---------------- SearXNG(自建/私有实例,聚合几十个引擎) ---------------- */
async function searxSearch(q, limit, ctx) {
  const base = String((ctx && ctx.searx) || '').replace(/\/+$/, '')
  if (!base) throw new Error('未配置 SearXNG 地址')
  const url = base + '/search?' + qs({ q: q, categories: 'images', format: 'json', safesearch: 1, language: 'all' })
  const r = await get(url, ctx, { accept: 'application/json', timeout: 20000 })
  if (r.status !== 200) throw new Error('searx HTTP ' + r.status + '(实例可能禁用了 JSON 输出)')
  const j = r.json()
  return (j.results || []).filter(function (x) { return x.img_src }).map(function (x) {
    return {
      engine: 'searx',
      url: x.img_src,
      thumb: x.thumbnail_src || x.img_src,
      page: x.url || '',
      title: stripTags(x.title || ''),
      width: x.img_width || 0, height: x.img_height || 0,
      license: { code: 'unknown', label: 'SearXNG 聚合·授权未知', tier: TIER.UNKNOWN },
      tags: [x.engine || ''],
    }
  }).slice(0, limit)
}


/* ---------------- Flickr(需 API Key,逐张授权) ---------------- */
const FLICKR_LIC = {
  0: { code: 'arr', label: '版权所有(限制使用)', tier: TIER.RESTRICTED },
  1: { code: 'cc-nc-sa', label: 'CC BY-NC-SA(限制使用)', tier: TIER.RESTRICTED },
  2: { code: 'cc-nc', label: 'CC BY-NC(限制使用)', tier: TIER.RESTRICTED },
  3: { code: 'cc-nc-nd', label: 'CC BY-NC-ND(限制使用)', tier: TIER.RESTRICTED },
  4: { code: 'cc-by', label: 'CC BY(署名)', tier: TIER.CC },
  5: { code: 'cc-by-sa', label: 'CC BY-SA(署名-相同方式共享)', tier: TIER.CC },
  6: { code: 'cc-by-nd', label: 'CC BY-ND(署名-禁止演绎)', tier: TIER.CC },
  7: { code: 'cc-nkc', label: 'No known copyright', tier: TIER.PD },
  8: { code: 'us-gov', label: '美国政府作品(公有领域)', tier: TIER.PD },
  9: { code: 'cc0', label: 'CC0 公有领域', tier: TIER.PD },
  10: { code: 'pdm', label: 'Public Domain Mark', tier: TIER.PD },
}

async function flickrSearch(q, limit, ctx) {
  const key = (ctx.keys && ctx.keys.flickr || '').trim()
  if (!key) throw new Error('未配置 Flickr API Key')
  const url = 'https://api.flickr.com/services/rest/?' + qs({
    method: 'flickr.photos.search',
    api_key: key,
    text: q,
    per_page: Math.min(Math.max(limit, 5), 50),
    extras: 'url_m,url_l,url_o,owner_name,license,tags,description',
    safe_search: 1,
    content_type: 1,
    format: 'json',
    nojsoncallback: 1,
  })
  const r = await get(url, ctx, { proxy: true, accept: 'application/json', timeout: 25000 })
  if (r.status !== 200) throw new Error('flickr HTTP ' + r.status)
  const j = r.json()
  if (j.stat === 'fail') throw new Error('Flickr: ' + (j.message || '接口报错'))
  return (j.photos && j.photos.photo || []).map(function (p) {
    const lic = FLICKR_LIC[Number(p.license)] || { code: 'unknown', label: '未标注授权', tier: TIER.UNKNOWN }
    return {
      engine: 'flickr',
      url: p.url_l || p.url_m || p.url_o,
      thumb: p.url_m || p.url_l,
      page: 'https://www.flickr.com/photos/' + (p.owner || '') + '/' + p.id,
      title: stripTags(p.title || '') || ('Flickr ' + p.id),
      width: 0, height: 0,
      license: Object.assign({}, lic, { creator: p.ownername || '' }),
      tags: String(p.tags || '').split(' ').filter(Boolean),
    }
  }).filter(function (x) { return !!x.url }).slice(0, limit)
}

export const ENGINES = {
  bing: { id: 'bing', name: 'Bing 图片', group: '搜索引擎', licenseAware: true, needsProxy: false, note: '带版权筛选,只请求声明可免费使用的图', search: bingSearch },
  wikimedia: { id: 'wikimedia', name: 'Wikimedia Commons', group: '知识库', licenseAware: true, needsProxy: false, note: '公有领域 / CC,许可逐张可见', search: wikimediaSearch },
  openverse: { id: 'openverse', name: 'Openverse', group: '开放授权', licenseAware: true, needsProxy: true, note: '聚合 Flickr/Wikimedia 等 CC 与公有领域库', search: openverseSearch },
  duckduckgo: { id: 'duckduckgo', name: 'DuckDuckGo 图片', group: '搜索引擎', licenseAware: false, needsProxy: true, note: '结果量大,无授权信息', search: ddgSearch },
  artstation: { id: 'artstation', name: 'ArtStation', group: '创作社区', licenseAware: false, needsProxy: true, note: '数字艺术/插画,无授权信息', search: artstationSearch },
  so360: { id: 'so360', name: '360 图片', group: '搜索引擎', licenseAware: false, needsProxy: false, note: '中文图源多,无授权信息', search: so360Search },
  bing_all: { id: 'bing_all', name: 'Bing 全量(未过滤)', group: '搜索引擎', licenseAware: false, needsProxy: false, note: '不做版权筛选,数量大,授权未知', search: function (q, l, c) { return bingSearch(q, l, c, { anyLicense: true }) } },
  searx: { id: 'searx', name: 'SearXNG', group: '自建聚合', licenseAware: false, needsProxy: false, note: '填自建实例地址,一次聚合几十个引擎', search: searxSearch },
  wallhaven: { id: 'wallhaven', name: 'Wallhaven', group: '壁纸', licenseAware: false, needsProxy: true, note: '高质量壁纸(SFW),无授权信息', search: wallhavenSearch },
  pixiv: makeSiteEngine('pixiv', 'Pixiv(站点定向)', 'pixiv.net', '用 Bing 索引限定 pixiv.net,二次元图精度高'),
  danbooru: makeSiteEngine('danbooru', 'Danbooru(站点定向)', 'danbooru.donmai.us', '用 Bing 索引限定 danbooru,二次元标签图'),
  unsplash: { id: 'unsplash', name: 'Unsplash', group: '免费图库(需Key)', licenseAware: true, needsProxy: true, note: '免费可商用,需在设置里填 Access Key', search: unsplashSearch },
  pexels: { id: 'pexels', name: 'Pexels', group: '免费图库(需Key)', licenseAware: true, needsProxy: true, note: '免费可商用,需在设置里填 API Key', search: pexelsSearch },
  flickr: { id: 'flickr', name: 'Flickr', group: '免费图库(需Key)', licenseAware: true, needsProxy: true, note: '逐张 CC/PD 授权,需填 API Key', search: flickrSearch },
  pixabay: { id: 'pixabay', name: 'Pixabay', group: '免费图库(需Key)', licenseAware: true, needsProxy: true, note: '免费可商用,需在设置里填 API Key', search: pixabaySearch },
  artic: { id: 'artic', name: '芝加哥艺术博物馆', group: '公共领域馆藏', licenseAware: true, needsProxy: true, note: '开放获取藏品,公有领域', search: articSearch },
  cleveland: { id: 'cleveland', name: '克利夫兰艺术博物馆', group: '公共领域馆藏', licenseAware: true, needsProxy: true, note: 'CC0 开放获取藏品', search: clevelandSearch },
  nasa: { id: 'nasa', name: 'NASA 图像库', group: '公共领域馆藏', licenseAware: true, needsProxy: true, note: 'NASA 公有领域图像', search: nasaSearch },
  loc: { id: 'loc', name: '美国国会图书馆', group: '公共领域馆藏', licenseAware: true, needsProxy: true, note: '历史照片,多为公有领域', search: locSearch },
}

export async function searchOne(id, q, limit, ctx) {
  const e = ENGINES[id]
  if (!e) return { id: id, ok: false, error: '未知引擎', items: [] }
  if (e.needsProxy && !(ctx && ctx.proxy)) return { id: id, ok: false, error: '需要代理(设置里填 SteadyLink)', items: [] }
  if (id === 'unsplash' && !(ctx && ctx.keys && ctx.keys.unsplash)) return { id: id, ok: false, error: '未配置 Unsplash Key', items: [] }
  if (id === 'pexels' && !(ctx && ctx.keys && ctx.keys.pexels)) return { id: id, ok: false, error: '未配置 Pexels Key', items: [] }
  if (id === 'pixabay' && !(ctx && ctx.keys && ctx.keys.pixabay)) return { id: id, ok: false, error: '未配置 Pixabay Key', items: [] }
  if (id === 'flickr' && !(ctx && ctx.keys && ctx.keys.flickr)) return { id: id, ok: false, error: '未配置 Flickr Key', items: [] }
  const t0 = Date.now()
  try {
    const items = await e.search(q, limit, ctx || {})
    return { id: id, ok: true, ms: Date.now() - t0, items: items }
  } catch (err) {
    return { id: id, ok: false, error: String(err && err.message || err).slice(0, 120), ms: Date.now() - t0, items: [] }
  }
}
