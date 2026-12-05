import test from 'node:test'
import assert from 'node:assert/strict'
import { assessEntityEvidence } from '../discovery/entity-evidence.mjs'
import { reviewCandidate } from '../discovery/source-finder.mjs'

const INTENT = { subject: '伊蕾娜', subjectTerms: ['伊蕾娜', 'elaina'], keywords: ['伊蕾娜', '魔女之旅'], exclude: ['cosplay'], excludeTerms: ['cosplay'] }

test('证据分级:原文/别名强,拉丁转写弱,同名物种冲突', () => {
  const raw = assessEntityEvidence({ title: '伊蕾娜 插画合集', url: 'https://a/1' }, INTENT)
  assert.equal(raw.strength, 'strong')
  const latin = assessEntityEvidence({ title: 'Elaina sketch', url: 'https://a/2' }, INTENT)
  assert.equal(latin.strength, 'weak')
  const moth = assessEntityEvidence({ title: 'Glaucocharis elaina (moth)', url: 'https://w/3' }, INTENT)
  assert.equal(moth.strength, 'conflict')
  const co = assessEntityEvidence({ title: 'Elaina cosplay photos', url: 'https://c/4' }, INTENT)
  assert.equal(co.strength, 'conflict')
  const none = assessEntityEvidence({ title: 'mountain wallpaper', url: 'https://gallery.example/photos/1' }, INTENT)
  assert.equal(none.strength, 'none')
})

test('图库/照片路径不能单独让候选通过准入', () => {
  const galleryOnly = reviewCandidate({ title: 'random photos', snippet: '', url: 'https://gallery.example/photos/album/1' }, INTENT)
  assert.equal(galleryOnly.status, 'reject')
  const knownDomain = reviewCandidate({ title: 'random mountain', snippet: '', url: 'https://www.artstation.com/artwork/x' }, INTENT)
  assert.equal(knownDomain.status, 'reject')
  const latinGallery = reviewCandidate({ title: 'Elaina sketch', snippet: '', url: 'https://x.example/gallery/1' }, INTENT)
  assert.equal(latinGallery.status, 'pending', '拉丁转写 + 图库路径仍只能是待验证')
  const strong = reviewCandidate({ title: '伊蕾娜 插画', snippet: '', url: 'https://x.example/photos/1' }, INTENT)
  assert.equal(strong.status, 'accept')
})
