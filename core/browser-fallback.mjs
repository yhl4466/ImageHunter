import { withPage } from '../browser.mjs'

/** 判断页面是否"薄"(几乎没有可见文本,且没有图片/链接),用于决定是否启用浏览器渲染 */
export function isThinHtml(html, opts) {
  const o = opts || {}
  const minText = o.minText == null ? 160 : o.minText
  const s = String(html || '')
  if (!s.trim()) return true
  // 先剔除 script/style,避免脚本里的模板字符串被当成真实图片/正文
  const clean = s
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  const stripped = clean.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  const hasImg = /<img[\s>]/i.test(clean) || /og:image/i.test(s)
  return stripped.length < minText && !hasImg
}

const RENDER_EXPR = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const step = Math.max(300, window.innerHeight * 0.8)
  for (let i = 0; i < 3; i++) { window.scrollBy(0, step); await sleep(400) }
  window.scrollTo(0, 0)
  await sleep(300)
  return { html: document.documentElement.outerHTML, url: location.href, images: document.images.length }
})()`

/**
 * 用无头浏览器渲染页面,返回渲染后的 HTML。
 * 只在 HTTP 抓取拿不到有效内容时调用;失败抛错,由调用方决定降级。
 */
export async function renderHtml(url, opts) {
  const o = opts || {}
  const result = await withPage(url, RENDER_EXPR, {
    wait: o.waitMs || 2500,
    taskId: o.taskId || 'anonymous',
    isCancelled: o.isCancelled,
    onEvent: o.onEvent,
    startTimeoutMs: o.startTimeoutMs,
  })
  if (!result || typeof result.html !== 'string') throw new Error('浏览器未返回 HTML')
  return result
}
