import test from 'node:test'
import assert from 'node:assert/strict'
import { scoreAsset } from '../core/relevance.mjs'
import { responsiveImageKey, dedupeAssets } from '../core/image-extractor.mjs'

const INTENT = { subject: 'elaina', subjectTerms: ['elaina'], keywords: ['witch'], styles: ['illustration'], exclude: ['cosplay'], relevanceThreshold: 0.35 }

test('图片级:页面相关但图片局部无证据 → 待复核,不通过', () => {
  const s = scoreAsset({ imageUrl: 'https://x/giraffe.jpg', pageTitle: 'Elaina illustrations', alt: 'giraffe feeding', pageText: 'Elaina gallery' }, INTENT)
  assert.equal(s.pass, false)
  assert.equal(s.reviewFlag, 'low-confidence')
  assert.match(s.filteredReason, /局部文本|证据不足/)
})

test('图片级:局部 alt/图注命中 → 通过;文件名命中但上下文无关 → 待复核', () => {
  const local = scoreAsset({ imageUrl: 'https://x/1.jpg', pageTitle: 'Elaina gallery', alt: 'elaina witch illustration' }, INTENT)
  assert.equal(local.pass, true)
  const filenameOnly = scoreAsset({ imageUrl: 'https://x/elaina.jpg', pageTitle: 'Travel photos', alt: 'mountain lake' }, INTENT)
  assert.equal(filenameOnly.pass, false)
})

test('只有页面/附近文字、没有图片自身 alt/图注/标题 → 不通过', () => {
  const s = scoreAsset({ imageUrl: 'https://x/a.jpg', pageTitle: 'Elaina illustrations', pageH1: 'Elaina', nearbyText: 'Elaina gallery', anchorText: 'Elaina illustrations' }, INTENT)
  assert.equal(s.pass, false)
  assert.equal(s.reviewFlag, 'low-confidence')
})

test('同一页面不同图片分别判断', () => {
  const a = scoreAsset({ imageUrl: 'https://x/a.jpg', pageTitle: 'Elaina gallery', alt: 'elaina portrait' }, INTENT)
  const b = scoreAsset({ imageUrl: 'https://x/b.jpg', pageTitle: 'Elaina gallery', alt: 'mountain landscape' }, INTENT)
  assert.equal(a.pass, true)
  assert.equal(b.pass, false)
})

test('排除词在图片局部证据中生效', () => {
  const s = scoreAsset({ imageUrl: 'https://x/a.jpg', alt: 'elaina cosplay photo', pageTitle: 'Elaina' }, INTENT)
  assert.equal(s.pass, false)
  assert.match(s.filteredReason, /排除词/)
})

test('关键词 alt 且没有主体证据 → 不通过', () => {
  const s = scoreAsset({ imageUrl: 'https://x/a.jpg', alt: '二次元 动漫少女', pageTitle: '伊蕾娜壁纸', pageText: '伊蕾娜 魔女之旅' }, INTENT)
  assert.equal(s.pass, false)
  assert.match(s.filteredReason, /主体/)
})

test('同页多图共用 alt → 模板文本不能作为图片局部证据', () => {
  const assets = dedupeAssets([
    { imageUrl: 'https://x/1.jpg', sourcePage: 'https://x/page', alt: '伊蕾娜', pageTitle: '伊蕾娜壁纸' },
    { imageUrl: 'https://x/2.jpg', sourcePage: 'https://x/page', alt: '伊蕾娜', pageTitle: '伊蕾娜壁纸' },
  ])
  assert.ok(assets.every((a) => a.altShared === true))
  const s = scoreAsset(Object.assign({}, assets[0], { pageText: '伊蕾娜 魔女之旅' }), INTENT)
  assert.equal(s.pass, false)
})

test('尺寸过小/非页面主图 → 待复核', () => {
  const tiny = scoreAsset({ imageUrl: 'https://x/icon.jpg', width: 120, height: 120, alt: 'elaina', pageTitle: 'Elaina' }, INTENT)
  assert.equal(tiny.pass, false)
  assert.match(tiny.filteredReason, /尺寸过小/)
  const card = scoreAsset({ imageUrl: 'https://x/card.jpg', width: 890, height: 501, pageMaxArea: 2000000, alt: 'elaina', pageTitle: 'Elaina' }, INTENT)
  assert.equal(card.pass, false)
  assert.match(card.filteredReason, /主图|卡片|缩略图/)
})

test('响应式图片变体归一到同一 key', () => {
  const base = responsiveImageKey('https://a.example/red-panda-header.jpg')
  assert.equal(responsiveImageKey('https://a.example/red-panda-header-1024x535.jpg'), base)
  assert.equal(responsiveImageKey('https://a.example/red-panda-header.jpg?format=1500w'), base)
  assert.notEqual(responsiveImageKey('https://a.example/red-panda-header-2.jpg'), base)
})
