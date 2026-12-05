import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSearxJson, WEB_PROVIDERS } from '../search/web-search.mjs'

test('Web Provider 目录:新增 bing-cn-web / searx-web 且都有真实 search 函数', () => {
  assert.equal(typeof WEB_PROVIDERS['bing-cn-web'].search, 'function')
  assert.equal(typeof WEB_PROVIDERS['searx-web'].search, 'function')
  assert.match(WEB_PROVIDERS['bing-cn-web'].name, /Bing/)
  assert.match(WEB_PROVIDERS['searx-web'].name, /SearXNG/)
})

test('SearXNG JSON 结果映射:保留来源页 URL、标题、摘要,过滤非 http', () => {
  const items = parseSearxJson({
    results: [
      { url: 'https://a.example/elaina', title: 'Elaina - Wandering Witch', content: 'fan art' },
      { url: '/relative', title: 'bad', content: '' },
      { url: 'https://b.example/2', title: 'B', content: 'C' },
    ],
  }, 10)
  assert.equal(items.length, 2)
  assert.equal(items[0].url, 'https://a.example/elaina')
  assert.equal(items[0].title, 'Elaina - Wandering Witch')
  assert.equal(items[0].snippet, 'fan art')
})
