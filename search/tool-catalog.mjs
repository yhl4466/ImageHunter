import { ENGINES } from '../engines.mjs'
import { WEB_PROVIDERS } from './web-search.mjs'

/**
 * 动态搜索工具目录(3.4.1)
 *
 * 只把"当前环境真的可以执行"的搜索工具暴露给 AI:
 *  - 需要 API Key 但未配置 → available=false
 *  - 需要代理但代理未启用 → available=false
 *  - 自建 SearXNG 未填地址 → available=false
 *  - 源码里存在但运行环境不可用的适配器,不会被标记为已覆盖。
 */

export const TOOL_CATEGORIES = [
  { id: 'web_general', label: '通用网页搜索', modes: ['web'], desc: '发现页面、资料、创作者页与来源页' },
  { id: 'image_general', label: '通用图片搜索', modes: ['image'], desc: '通用图片索引,常带来源页' },
  { id: 'image_community', label: '插画/创作社区', modes: ['image'], desc: 'Pixiv、ArtStation、Danbooru、壁纸社区等' },
  { id: 'open_archive', label: '开放授权/馆藏', modes: ['image'], desc: 'Wikimedia、Openverse、博物馆与公共档案' },
  { id: 'stock_api', label: '授权图库 API', modes: ['image'], desc: 'Unsplash/Pexels/Pixabay/Flickr 等需 Key 的图库' },
  { id: 'self_hosted', label: '自建聚合搜索', modes: ['web', 'image'], desc: '用户自建 SearXNG 实例' },
]

const IMAGE_CATEGORY = {
  bing: 'image_general', bing_all: 'image_general', so360: 'image_general', duckduckgo: 'image_general',
  artstation: 'image_community', pixiv: 'image_community', danbooru: 'image_community', wallhaven: 'image_community',
  wikimedia: 'open_archive', openverse: 'open_archive', artic: 'open_archive', cleveland: 'open_archive', nasa: 'open_archive', loc: 'open_archive',
  unsplash: 'stock_api', pexels: 'stock_api', pixabay: 'stock_api', flickr: 'stock_api',
  searx: 'self_hosted',
}

const KEY_FIELD = { unsplash: 'unsplash', pexels: 'pexels', pixabay: 'pixabay', flickr: 'flickr' }

function keyOf(ctx, name) {
  return !!(ctx && ctx.keys && ctx.keys[name])
}

function webCategory(id) { return id === 'searx-web' ? 'self_hosted' : 'web_general' }

export function describeImageEngine(id, ctx) {
  const e = ENGINES[id]
  if (!e) return null
  const key = KEY_FIELD[id]
  const needsKey = !!key
  const configuredKey = key ? keyOf(ctx, key) : true
  const needsProxy = !!e.needsProxy
  const proxyOk = !needsProxy || !!(ctx && ctx.proxy)
  const searxOk = id !== 'searx' || !!(ctx && ctx.searx)
  const available = configuredKey && proxyOk && searxOk
  const reasons = []
  if (!configuredKey) reasons.push('未配置 ' + key + ' API Key')
  if (!proxyOk) reasons.push('需要代理,但代理未启用')
  if (!searxOk) reasons.push('未配置 SearXNG 实例地址')
  return {
    id, name: e.name, mode: 'image', group: e.group || '图片搜索',
    category: IMAGE_CATEGORY[id] || 'image_general',
    needsProxy, needsKey, configured: configuredKey && proxyOk && searxOk,
    available, reason: available ? '' : reasons.join('; '),
    capabilities: { imageSearch: true, pageUrl: true, imageMetadata: true, siteRestrictedQuery: false },
    limitations: e.note || '',
  }
}

export function describeWebProvider(id, ctx) {
  const p = WEB_PROVIDERS[id]
  if (!p) return null
  const needsSearx = id === 'searx-web'
  const searxOk = !needsSearx || !!(ctx && ctx.searx)
  return {
    id, name: p.name || id, mode: 'web', group: p.group || '网页搜索',
    category: webCategory(id),
    needsProxy: false, needsKey: false,
    configured: searxOk, available: searxOk,
    reason: searxOk ? '' : '未配置 SearXNG 实例地址',
    capabilities: { webSearch: true, pageUrl: true, imageMetadata: false, siteRestrictedQuery: true },
    limitations: p.note || '',
  }
}

export function buildToolCatalog(opts) {
  const o = opts || {}
  const ctx = o.ctx || {}
  const imageIds = (o.engineIds && o.engineIds.length ? o.engineIds : Object.keys(ENGINES)).filter((id) => !!ENGINES[id])
  const webIds = (o.webIds && o.webIds.length ? o.webIds : Object.keys(WEB_PROVIDERS))
  const tools = []
  for (const id of webIds) {
    const t = describeWebProvider(id, ctx)
    if (t) tools.push(t)
  }
  for (const id of imageIds) {
    const t = describeImageEngine(id, ctx)
    if (t) tools.push(t)
  }
  const categories = TOOL_CATEGORIES.map((c) => {
    const providers = tools.filter((t) => t.category === c.id)
    return {
      id: c.id, label: c.label, modes: c.modes, desc: c.desc,
      providers: providers.map((p) => p.id),
      availableProviders: providers.filter((p) => p.available).map((p) => p.id),
      unavailableProviders: providers.filter((p) => !p.available).map((p) => ({ id: p.id, reason: p.reason })),
      hasTools: providers.some((p) => p.available),
      total: providers.length,
    }
  })
  return {
    tools,
    categories,
    byId: Object.fromEntries(tools.map((t) => [t.id, t])),
    availableWeb: tools.filter((t) => t.mode === 'web' && t.available).map((t) => t.id),
    availableImage: tools.filter((t) => t.mode === 'image' && t.available).map((t) => t.id),
    configuredCount: tools.filter((t) => t.available).length,
    unavailableCount: tools.filter((t) => !t.available).length,
    totalCount: tools.length,
    generatedAt: new Date().toISOString(),
  }
}
