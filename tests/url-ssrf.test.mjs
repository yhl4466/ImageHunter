import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeUrl, withinScope, isImageUrl, isProbablyPage, hostOf, baseHost } from '../core/url-utils.mjs'
import { classifyIp, assertPublicUrl } from '../core/ssrf.mjs'

test('normalizeUrl 去掉 fragment 与跟踪参数并排序', () => {
  assert.equal(
    normalizeUrl('https://Example.COM:443/a//b?utm_source=x&b=2&a=1#frag'),
    'https://example.com/a/b?a=1&b=2'
  )
  assert.equal(normalizeUrl('/x?z=1&y=2', 'http://h.com/dir/page'), 'http://h.com/x?y=2&z=1')
  assert.equal(normalizeUrl('mailto:a@b.c'), null)
  assert.equal(normalizeUrl('javascript:void(0)'), null)
})

test('同域与作用域判断', () => {
  assert.equal(hostOf('https://www.Example.com/a'), 'www.example.com')
  assert.equal(baseHost('www.example.com'), 'example.com')
  assert.equal(withinScope('https://a.example.com/x', ['example.com']), true)
  assert.equal(withinScope('https://evil.com/x', ['example.com']), false)
  assert.equal(withinScope('https://example.com/x', ['example.com'], { subdomains: false }), true)
  assert.equal(withinScope('https://a.example.com/x', ['example.com'], { subdomains: false }), false)
})

test('图片与页面判定', () => {
  assert.equal(isImageUrl('https://a.com/x.JPG?w=1'), true)
  assert.equal(isImageUrl('https://a.com/x.html'), false)
  assert.equal(isProbablyPage('https://a.com/gallery/'), true)
  assert.equal(isProbablyPage('https://a.com/a.pdf'), false)
  assert.equal(isProbablyPage('https://a.com/a.jpg'), false)
})

test('内网地址识别', () => {
  const blocked = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '255.255.255.255', '224.0.0.1', '::1', '::', 'fd00::1',
    'fe80::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254']
  for (const ip of blocked) assert.equal(classifyIp(ip).blocked, true, ip)
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(classifyIp(ip).blocked, false, ip)
  }
})

test('assertPublicUrl 拒绝内网与非 http 协议', async () => {
  for (const bad of ['http://localhost/', 'http://127.0.0.1/', 'http://[::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/latest/meta-data/',
    'ftp://example.com/x', 'file:///etc/passwd', 'http://10.0.0.5:8080/']) {
    await assert.rejects(assertPublicUrl(bad), undefined, bad)
  }
  const ok = await assertPublicUrl('http://1.1.1.1/')
  assert.equal(ok.hostname, '1.1.1.1')
})
