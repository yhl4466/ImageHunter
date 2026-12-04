import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { parseHtml } from '../core/parser.mjs'
import { extractImages } from '../core/image-extractor.mjs'
import { scoreAsset, buildRequirementGroups } from '../core/relevance.mjs'
import { Crawler } from '../core/crawler.mjs'
import { Fetcher } from '../core/fetcher.mjs'

const HTML = `<!doctype html><html><head>
<title>Elaina illustration gallery</title>
<meta name="description" content="Collection of Elaina witch illustrations">
</head><body>
<h1>Elaina 魔女之旅 gallery</h1>
<figure><img src="/img/a.jpg" alt="Elaina standing in the rain"><figcaption>Elaina in the rain, digital illustration</figcaption></figure>
<div><p>This page collects fan illustrations of the witch Elaina.</p>
<a href="/detail/2">Elaina detail gallery<img src="/img/b.jpg" alt=""></a></div>
<p>Some unrelated footer text about our privacy policy and cookies.</p>
</body></html>`

test('页面与图片上下文完整传递到资源对象', () => {
  const parsed = parseHtml(HTML, 'https://example.com/gallery')
  const assets = extractImages(parsed, 'https://example.com/gallery')
  const a = assets.find((x) => x.imageUrl.endsWith('/img/a.jpg'))
  assert.ok(a, '应提取到 a.jpg')
  assert.equal(a.pageTitle, 'Elaina illustration gallery')
  assert.match(a.pageDescription, /Elaina witch/)
  assert.match(a.pageH1, /魔女之旅/)
  assert.match(a.pageText, /fan illustrations/)
  assert.equal(a.alt, 'Elaina standing in the rain')
  assert.match(a.caption, /rain, digital illustration/)
  assert.ok(a.nearbyText.length > 0, '应有附近文字')

  const b = assets.find((x) => x.imageUrl.endsWith('/img/b.jpg'))
  assert.ok(b)
  assert.match(b.anchorText, /detail|Elaina/i, '锚文本应被捕获')
})

test('同义词分组:组内任一表达命中即可,不需要全部命中', () => {
  const groups = buildRequirementGroups({ subject: '猫', subjectTerms: ['猫', 'cat', 'kitten'], keywords: ['猫', 'cat'] })
  assert.ok(groups.subject.includes('cat'))
  assert.deepEqual(groups.keywords, [], '与主体重复的关键词应被剥离')
  const s = scoreAsset({ imageUrl: 'https://x/a.jpg', alt: 'a cute kitten sleeping' }, { subject: '猫', subjectTerms: ['猫', 'cat', 'kitten'], relevanceThreshold: 0.3 })
  assert.equal(s.pass, true)
  assert.equal(s.evidence[0].group, 'subject')
  assert.equal(s.evidence[0].field, 'alt')
})

test('字段加权:alt/图注比页面正文更有证明力', () => {
  const intent = { subject: 'elaina', relevanceThreshold: 0.3 }
  const inAlt = scoreAsset({ imageUrl: 'https://x/a.jpg', alt: 'elaina portrait', pageText: 'gallery page' }, intent)
  const onlyText = scoreAsset({ imageUrl: 'https://x/b.jpg', pageText: 'this page mentions elaina somewhere in a long paragraph' }, intent)
  assert.ok(inAlt.relevance > onlyText.relevance, 'alt 命中应高于仅正文命中: ' + inAlt.relevance + ' vs ' + onlyText.relevance)
  assert.ok(inAlt.dimensions.subject > onlyText.dimensions.subject)
})

test('缺少图片局部文本时标记低置信而不是直接判为相关', () => {
  const s = scoreAsset({ imageUrl: 'https://x/1.jpg', pageText: 'elaina gallery' }, { subject: 'elaina', relevanceThreshold: 0.5 })
  assert.equal(s.pass, false)
  assert.equal(s.reviewFlag, 'low-confidence')
  assert.match(s.filteredReason, /证据不足/)
})

test('排除词在所有字段生效并一票否决', () => {
  const s = scoreAsset({ imageUrl: 'https://x/a.jpg', alt: 'elaina portrait', nearbyText: 'black and white version' }, { subject: 'elaina', exclude: ['黑白', 'black and white'], relevanceThreshold: 0.2 })
  assert.equal(s.pass, false)
  assert.match(s.filteredReason, /排除词/)
  assert.ok(s.excluded.length >= 1)
})

test('评分可解释:证据/维度/缺失条件都在结果里', () => {
  const s = scoreAsset({ imageUrl: 'https://x/a.jpg', alt: 'elaina', caption: 'witch illustration' }, { subject: 'elaina', styles: ['illustration'], keywords: ['witch'], relevanceThreshold: 0.2 })
  assert.ok(s.dimensions && s.dimensions.subject > 0)
  assert.ok(s.evidence.some((e) => e.field === 'alt' && e.term === 'elaina'))
  assert.ok(s.evidence.some((e) => e.group === 'styles'))
  assert.ok(Array.isArray(s.missing))
  assert.equal(s.method, 'rules:weighted-v2')
  assert.ok(s.reasons.length >= 1)
})

test('分类页即使暂时没有图片,只要主题相关仍继续探索', async () => {
  const site = http.createServer((req, res) => {
    const send = (b) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(b) }
    if (req.url === '/') return send('<h1>Elaina gallery index</h1><a href="/category">category</a>')
    if (req.url === '/category') return send('<title>Elaina illustrations category</title><h1>Elaina</h1><p>' + 'elaina illustration collection list. '.repeat(10) + '</p><a href="/detail">detail</a>')
    if (req.url === '/detail') return send('<h1>Elaina</h1><img src="/a.jpg" alt="elaina illustration">')
    res.writeHead(404); res.end('no')
  })
  await new Promise((r) => site.listen(0, '127.0.0.1', r))
  const port = site.address().port
  const crawler = new Crawler({
    taskId: 'tiered', fetcher: new Fetcher({ allowPrivate: true, retries: 0 }),
    config: {
      seedUrls: ['http://127.0.0.1:' + port + '/'], allowedDomains: ['127.0.0.1'],
      maxDepth: 3, maxPages: 8, minIntervalMs: 0, concurrency: 1, respectRobots: false,
      matchTerms: ['elaina'], pageRelevanceThreshold: 0.12, useSitemap: false,
    },
  })
  const stats = await crawler.start()
  site.close()
  assert.ok(stats.pagesFetched >= 3, '应探索到详情页,实际 ' + stats.pagesFetched)
  assert.ok(stats.imagesDiscovered >= 1)
})

test('评测集:新旧评分对比(Precision/Recall)', () => {
  const intent = { subject: 'elaina', subjectTerms: ['elaina'], keywords: ['witch'], styles: ['illustration'], exclude: ['cosplay'], relevanceThreshold: 0.35 }
  const cases = [
    { label: 1, alt: 'elaina witch illustration', caption: 'digital art' },
    { label: 1, alt: '', caption: 'Elaina fan art, witch', nearbyText: 'illustration of elaina' },
    { label: 1, pageTitle: 'Elaina illustrations', alt: '', nearbyText: 'elaina artwork' },
    { label: 0, alt: 'mountain landscape', pageTitle: 'Travel photos' },
    { label: 0, alt: 'elaina cosplay photo', caption: 'cosplay' },
    { label: 0, alt: 'witch halloween costume' },
    { label: 0, alt: 'random wallpaper', pageText: 'unrelated content' },
    { label: 1, alt: 'elaina', pageText: 'witch illustration gallery' },
    { label: 0, alt: 'a cat' },
    { label: 1, alt: 'ELAiNA illustration sketch' },
  ]
  const baseline = (asset) => {
    const text = [asset.alt, asset.caption, asset.nearbyText, asset.pageText].join(' ').toLowerCase()
    const hit = ['elaina', 'witch', 'illustration'].filter((t) => text.includes(t)).length
    return hit / 3 >= 0.35
  }
  const run = (scorer) => {
    let tp = 0, fp = 0, fn = 0
    for (const c of cases) {
      const pred = scorer(c)
      if (pred && c.label === 1) tp += 1
      else if (pred && c.label === 0) fp += 1
      else if (!pred && c.label === 1) fn += 1
    }
    const precision = tp + fp ? tp / (tp + fp) : 0
    const recall = tp + fn ? tp / (tp + fn) : 0
    const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0
    return { precision, recall, f1 }
  }
  const oldScore = run((c) => baseline(c))
  const newScore = run((c) => scoreAsset(Object.assign({ imageUrl: 'https://x/' + Math.random() + '.jpg' }, c), intent).pass)
  assert.ok(newScore.precision >= oldScore.precision, '新版精确率不应低于旧版: ' + JSON.stringify({ oldScore, newScore }))
  assert.ok(newScore.recall >= 0.6, '新版召回率应 >= 0.6: ' + JSON.stringify(newScore))
  assert.ok(newScore.f1 >= oldScore.f1, '新版 F1 不应低于旧版: ' + JSON.stringify({ oldScore, newScore }))
})
