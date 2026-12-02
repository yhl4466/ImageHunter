import test from 'node:test'
import assert from 'node:assert/strict'
import { parseHtml, parseSrcset, decodeEntities, parseAttrs } from '../core/parser.mjs'
import { extractImages, dedupeAssets } from '../core/image-extractor.mjs'
import { discoverLinks, isHtmlResponse } from '../core/discovery.mjs'

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <base href="https://example.com/gallery/">
  <title>Gallery &amp; Muse</title>
  <link rel="canonical" href="/gallery/index.html">
  <meta property="og:image" content="/media/hero-1600.jpg">
  <meta name="twitter:image" content="https://cdn.example.com/tw/cover.png">
  <meta name="description" content="demo">
  <style>.a{background-image:url('/media/bg.jpg')}</style>
  <script type="application/ld+json">{"@type":"ImageObject","image":{"@type":"ImageObject","url":"/media/ld.jpg"}}</script>
</head>
<body>
  <!-- <img src="/media/commented.jpg"> -->
  <img src="pic1.jpg" width="800" height="600" alt="one">
  <img data-src="/media/lazy1.jpg" alt="lazy">
  <img srcset="small.jpg 320w, big.jpg 1280w" alt="set">
  <img src="/media/pixel.gif" width="1" height="1">
  <picture><source srcset="/media/source1.webp 2x, /media/source2.webp 1x"><img src="/media/fallback.jpg"></picture>
  <video poster="/media/poster.jpg"></video>
  <div style="background: url('/media/inline.png')"></div>
  <a href="/gallery/page/2/">下一页</a>
  <a href="detail-a.html">作品</a>
  <a href="https://other.com/a.html">外链</a>
  <a href="/wp-login.php">登录</a>
  <a href="javascript:void(0)">js</a>
  <a href="/media/pic9.jpg">直接图片</a>
</body>
</html>`

test('属性与实体解析', () => {
  assert.deepEqual(parseAttrs(' src="a.jpg" data-x=\'1\' hidden'), { src: 'a.jpg', 'data-x': '1', hidden: '' })
  assert.equal(decodeEntities('a &amp; b &#65; &#x42; &quot;q&quot;'), 'a & b A B "q"')
})

test('srcset 解析取宽度', () => {
  const r = parseSrcset('a.jpg 320w, b.jpg 1280w,c.png 2x')
  assert.equal(r.length, 3)
  assert.equal(r[1].width, 1280)
  assert.equal(r[2].density, 2)
})

test('HTML 解析:图片/元数据/链接/标题', () => {
  const p = parseHtml(HTML, 'https://example.com/gallery/index.html')
  assert.equal(p.title, 'Gallery & Muse')
  assert.equal(p.lang, 'zh-CN')
  assert.equal(p.baseHref, 'https://example.com/gallery/')
  assert.equal(p.canonical, '/gallery/index.html')
  assert.ok(p.meta.ogImage.includes('/media/hero-1600.jpg'))
  assert.ok(p.meta.twitterImage.length === 1)
  const kinds = new Set(p.images.map((x) => x.kind))
  for (const k of ['img', 'lazy', 'srcset', 'poster', 'css', 'jsonld', 'og', 'twitter']) assert.ok(kinds.has(k), 'missing ' + k)
  assert.ok(!p.images.some((x) => String(x.url).includes('commented')))
  assert.ok(p.images.some((x) => x.url === 'big.jpg' && x.width === 1280))
  assert.equal(p.links.length, 6)
})

test('图片提取:相对路径归一、去像素、去重', () => {
  const p = parseHtml(HTML, 'https://example.com/gallery/index.html')
  const assets = extractImages(p, 'https://example.com/gallery/index.html', { discoveredAt: '2026-01-01T00:00:00Z' })
  const urls = assets.map((a) => a.imageUrl)
  assert.ok(urls.includes('https://example.com/gallery/pic1.jpg'))
  assert.ok(urls.includes('https://example.com/media/lazy1.jpg'))
  assert.ok(urls.includes('https://cdn.example.com/tw/cover.png'))
  assert.ok(!urls.some((u) => u.includes('pixel.gif')))
  assert.equal(new Set(urls).size, urls.length)
  const hero = assets.find((a) => a.imageUrl.endsWith('hero-1600.jpg'))
  assert.equal(hero.variant, 'original')
  assert.equal(hero.licenseStatus, 'unknown')
  const dedup = dedupeAssets(assets.concat(assets))
  assert.equal(dedup.length, assets.length)
})

test('链接发现:作用域、分页优先级、跳过登录与图片', () => {
  const p = parseHtml(HTML, 'https://example.com/gallery/index.html')
  const links = discoverLinks(p, 'https://example.com/gallery/index.html', 0, { allowedHosts: ['example.com'] })
  const urls = links.map((l) => l.url)
  assert.ok(urls.includes('https://example.com/gallery/page/2/'))
  assert.ok(urls.includes('https://example.com/gallery/detail-a.html'))
  assert.ok(!urls.some((u) => u.includes('other.com')))
  assert.ok(!urls.some((u) => u.includes('wp-login')))
  assert.ok(!urls.some((u) => u.endsWith('.jpg')))
  assert.equal(links[0].reason, 'pagination')
  assert.equal(links[0].depth, 1)
  assert.ok(links[0].priority >= links[links.length - 1].priority)
})

test('HTML 响应判定', () => {
  assert.equal(isHtmlResponse({ contentType: 'text/html' }), true)
  assert.equal(isHtmlResponse({ contentType: 'image/jpeg' }), false)
  assert.equal(isHtmlResponse({ contentType: '' , text: '<html>' }), true)
})
