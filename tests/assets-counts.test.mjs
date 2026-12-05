import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../storage/db.mjs'
import { AssetStore } from '../storage/assets.mjs'
import { isUiChromeAsset } from '../services/task-service.mjs'

test('statusCounts:通过/待复核/被过滤分开统计', () => {
  const db = openDb(':memory:')
  db.prepare("INSERT INTO tasks (id, name, mode, status, config, stats, created_at, updated_at) VALUES ('t1','x','auto','COMPLETED','{}','{}','2026-01-01','2026-01-01')").run()
  const store = new AssetStore(db)
  store.upsert({ taskId: 't1', imageUrl: 'https://a/1.jpg', relevance: 0.8 })
  store.upsert({ taskId: 't1', imageUrl: 'https://a/2.jpg', relevance: 0, reviewFlag: 'low-confidence', filteredReason: '证据不足' })
  store.upsert({ taskId: 't1', imageUrl: 'https://a/3.jpg', relevance: 0, filteredReason: '相关度低' })
  const c = store.statusCounts({ taskId: 't1' })
  assert.equal(c.total, 3)
  assert.equal(c.passed, 1)
  assert.equal(c.review, 1)
  assert.equal(c.filtered, 1, '待复核与被过滤是两层,不能重复计数')
  assert.equal(store.list({ taskId: 't1', passedOnly: true }).total, 1)
  db.close()
})

test('低置信的站点装饰资源会被丢弃', () => {
  assert.equal(isUiChromeAsset({ imageUrl: 'https://live.staticflickr.com/2162/buddyicons/1.jpg' }), true)
  assert.equal(isUiChromeAsset({ imageUrl: 'https://combo.staticflickr.com/ap/build/images/getty/x.jpg' }), true)
  assert.equal(isUiChromeAsset({ imageUrl: 'https://x/proxima-nova-thin.svg' }), true)
  assert.equal(isUiChromeAsset({ imageUrl: 'https://x/elaina-illustration.jpg', alt: '伊蕾娜 插画' }), false)
})
