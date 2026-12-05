import test from 'node:test'
import assert from 'node:assert/strict'
import { assessEntityEvidence, buildSubjectProfile, contextTermsFromText } from '../discovery/entity-evidence.mjs'
import { pageContentKind } from '../discovery/page-kind.mjs'

const INTENT = {
  subject: '伊蕾娜（魔女之旅）',
  subjectTerms: ['伊蕾娜（魔女之旅）', 'witch', 'elaina'],
  keywords: ['伊蕾娜', '魔女之旅', '动漫', '插画', '同人图', '官图', '绘画作品'],
  styles: ['anime', 'illustration'],
  exclude: ['cosplay'],
  excludeTerms: ['cosplay'],
}
const QUERIES = ['Elaina Wandering Witch official art', '伊蕾娜 魔女之旅 插画']

test('主体拆分:括号中的作品进入 workTerms,不再把完整短语当唯一原文', () => {
  const p = buildSubjectProfile(INTENT, { extraContext: QUERIES })
  assert.equal(p.primary, '伊蕾娜')
  assert.equal(p.qualifier, '魔女之旅')
  assert.ok(p.nameTexts.includes('伊蕾娜'))
  assert.ok(p.latin.includes('elaina'))
  assert.ok(!p.latin.includes('witch'), 'witch 是通用词,不能当主体别名')
  assert.ok(p.workTerms.some((x) => x.includes('魔女之旅')))
  assert.ok(p.workTerms.some((x) => x.toLowerCase() === 'wandering witch'))
})

test('多语言组合证据:中文/日文原名、英文官方名 + 作品上下文可 strong', () => {
  const cases = [
    { title: '伊蕾娜 魔女之旅 插画' },
    { title: 'エレナ 魔女の旅々 イラスト' },
    { title: 'Elaina | Wandering Witch Wiki' },
    { title: 'Elaina - Wandering Witch fanart', url: 'https://www.artstation.com/artwork/x' },
    { title: 'Elaina illustrations', url: 'https://www.pixiv.net/tags/%E9%AD%94%E5%A5%B3%E3%81%AE%E6%97%85%E3%80%85/illustrations' },
  ]
  for (const page of cases) {
    const ev = assessEntityEvidence(page, Object.assign({}, INTENT, { subject: page.title.indexOf('エレナ') >= 0 ? 'エレナ' : INTENT.subject }), { extraContext: QUERIES })
    assert.equal(ev.strength, 'strong', JSON.stringify({ page, ev }))
  }
})

test('拉丁转写单独出现只能 weak;作品背景或页面检查才能升级', () => {
  const latin = assessEntityEvidence({ title: 'Elaina sketch' }, INTENT, { extraContext: QUERIES })
  assert.equal(latin.strength, 'weak')
  assert.equal(latin.contradiction, 'latin-no-work')
  const withTag = assessEntityEvidence({ title: 'Elaina sketch', url: 'https://www.pixiv.net/tags/%E9%AD%94%E5%A5%B3%E3%81%AE%E6%97%85%E3%80%85' }, INTENT, { extraContext: QUERIES })
  assert.equal(withTag.strength, 'strong')
})

test('已检查页面形成一致身份 → strong+verified;摘要与正文矛盾 → weak', () => {
  const good = assessEntityEvidence({
    title: 'Elaina | Wandering Witch', url: 'https://a.example/x',
    inspected: { ok: true, title: 'Elaina | Wandering Witch Wiki', description: 'Elaina is the protagonist of Wandering Witch', text: 'Elaina official artwork', imageAlts: ['Elaina'] },
  }, INTENT, { extraContext: QUERIES })
  assert.equal(good.strength, 'strong')
  assert.equal(good.verified, true)

  const bad = assessEntityEvidence({
    title: '伊蕾娜 插画', snippet: '伊蕾娜 魔女之旅', url: 'https://b.example/x',
    inspected: { ok: true, title: 'mountain wallpaper', description: 'travel photos', text: 'rock and lake' },
  }, INTENT, { extraContext: QUERIES })
  assert.equal(bad.strength, 'weak')
  assert.equal(bad.contradiction, 'inspected-mismatch')
})

test('导航/页脚偶发名称不能当正文主体证据', () => {
  const ev = assessEntityEvidence({
    title: 'Gallery', url: 'https://c.example/x',
    inspected: { ok: true, title: 'Gallery', description: 'random photos', mainText: 'random photos of mountains and lakes', text: 'Elaina nav footer Elaina', imageAlts: [] },
  }, INTENT, { extraContext: QUERIES })
  assert.equal(ev.strength, 'none')
})

test('AI evidence 短语只有在页面真实出现时才计入上下文', () => {
  const page = { title: 'Elaina official art by Majo No Tabitabi mangaka' }
  const without = assessEntityEvidence(page, INTENT, { extraContext: QUERIES })
  assert.equal(without.strength, 'weak')
  const withEvidence = assessEntityEvidence(page, INTENT, { extraContext: QUERIES.concat(['Majo No Tabitabi']) })
  assert.equal(withEvidence.strength, 'strong')
})

test('排除词/cosplay/同名物种保持 conflict', () => {
  assert.equal(assessEntityEvidence({ title: 'Elaina cosplay photos' }, INTENT, { extraContext: QUERIES }).strength, 'conflict')
  assert.equal(assessEntityEvidence({ title: 'Glaucocharis elaina (moth)' }, INTENT, { extraContext: QUERIES }).strength, 'conflict')
})

test('页面类型:主体明确的手办/新闻/资料页不能被当成图片源', () => {
  assert.equal(pageContentKind({ title: '潮趣:《魔女之旅》伊蕾娜 粘土人 Good Smile - 搞趣网', url: 'https://news.gao7.com/a' }).imageSource, false)
  assert.equal(pageContentKind({ title: '批发 魔女之旅 伊蕾娜手办 二次元周边 摆件模型-阿里巴巴', url: 'https://detail.1688.com/offer/1.html' }).imageSource, false)
  assert.equal(pageContentKind({ title: 'Neue Wandering Witch Figur zeigt Elaina im blauen Rock', url: 'https://www.anime2you.de/news/1' }).imageSource, false)
  assert.equal(pageContentKind({ title: 'Wandering Witch: The Journey of Elaina, vol.1-16 Light Novel', url: 'https://tokopedia.com/x' }).imageSource, false)
  assert.equal(pageContentKind({ title: 'Elaina - Wandering Witch Wiki', url: 'https://wandering-witch.fandom.com/wiki/Elaina' }).imageSource, false)
  assert.equal(pageContentKind({ title: 'Wandering Witch: The Journey of Elaina | Anime-Planet', url: 'https://www.anime-planet.com/anime/wandering-witch-the-journey-of-elaina' }).imageSource, false)
  assert.equal(pageContentKind({ title: 'Elaina/Image Gallery | Wandering Witch Wiki', url: 'https://wandering-witch.fandom.com/wiki/Elaina/Image_Gallery' }).imageSource, true)
  assert.equal(pageContentKind({ title: '伊蕾娜|ene的魔女之旅插画图片 | BoBoPic', url: 'https://bobopic.com/1.html' }).imageSource, true)
  assert.equal(pageContentKind({ title: 'Elaina - Wandering Witch fanart', url: 'https://www.artstation.com/artwork/x' }).imageSource, true)
})

test('contextTermsFromText 不产生 wandering 这种单词伪作品', () => {
  const terms = contextTermsFromText('Elaina Wandering Witch official art')
  assert.ok(terms.some((t) => t.toLowerCase() === 'wandering witch'))
  assert.ok(!terms.includes('wandering'))
})
