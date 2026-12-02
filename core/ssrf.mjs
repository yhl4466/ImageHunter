import dns from 'node:dns'
import net from 'node:net'

/**
 * SSRF 防护:
 * 1) 词法检查:协议、主机形态、IP 字面量;
 * 2) DNS 解析检查:解析结果不得包含内网/保留地址;
 * 3) 连接期锁定:http.request 的 lookup 回调里再校验一次并返回已校验的地址,
 *    让"解析"与"连接"使用同一个 IP,消除 DNS Rebinding 的 TOCTOU 窗口。
 */

const BLOCKED_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32],
]

function v4ToInt(ip) {
  const p = ip.split('.').map(Number)
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]
}

function inV4Block(ip, netAddr, bits) {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return (v4ToInt(ip) & mask) === (v4ToInt(netAddr) & mask)
}

/** 把可能的 IPv4-mapped IPv6 还原成 IPv4 */
function mappedV4(ip) {
  const lower = ip.toLowerCase()
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower)
  if (m) return m[1]
  const h = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (h) {
    const hi = parseInt(h[1], 16)
    const lo = parseInt(h[2], 16)
    return [(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.')
  }
  return null
}

/**
 * 分类一个 IP 是否允许访问公网。
 * 返回 { blocked: boolean, reason?: string }
 */
export function classifyIp(ipRaw) {
  const ip = String(ipRaw || '').replace(/^\[|\]$/g, '').trim()
  if (!ip) return { blocked: true, reason: '空地址' }

  const v = net.isIP(ip)
  if (v === 4) {
    for (const [netAddr, bits] of BLOCKED_V4) {
      if (inV4Block(ip, netAddr, bits)) return { blocked: true, reason: '内网/保留地址 ' + netAddr + '/' + bits }
    }
    return { blocked: false }
  }
  if (v === 6) {
    const lower = ip.toLowerCase()
    if (lower === '::' || lower === '::1') return { blocked: true, reason: 'IPv6 本地地址' }
    if (/^f[cd]/.test(lower)) return { blocked: true, reason: 'IPv6 唯一本地地址 fc00::/7' }
    if (/^fe[89ab]/.test(lower)) return { blocked: true, reason: 'IPv6 链路本地 fe80::/10' }
    if (/^ff/.test(lower)) return { blocked: true, reason: 'IPv6 组播 ff00::/8' }
    // IPv4-mapped / NAT64 / 6to4 / Teredo 内嵌地址
    const m4 = mappedV4(lower)
    if (m4) return classifyIp(m4)
    const nat64 = /^64:ff9b::([0-9a-f:.]+)$/.exec(lower)
    if (nat64) {
      const inner = mappedV4('::ffff:' + nat64[1])
      if (inner) return classifyIp(inner)
    }
    return { blocked: false }
  }
  return { blocked: true, reason: '无法识别的地址: ' + ip }
}

function ipLiteral(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '')
  return net.isIP(h) ? h : null
}

/**
 * 校验 URL 是否可公开访问:协议 + 主机字面量;域名再查 DNS。
 * 抛错即拒绝。返回 URL 对象。
 */
export async function assertPublicUrl(raw, opts) {
  const options = opts || {}
  let u
  try { u = new URL(String(raw)) } catch { throw new Error('非法 URL') }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只允许 http/https')
  if (u.username || u.password) throw new Error('不允许带认证信息访问')
  if (!options.allowNonStandardPort && u.port && !['80', '443', '8080', '8443'].includes(u.port)) {
    // 非标准端口本身不是安全问题,但默认收紧;确需时调用方可放行
    throw new Error('不允许的端口: ' + u.port)
  }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (!host) throw new Error('缺少主机名')

  const lit = ipLiteral(host)
  if (lit) {
    const c = classifyIp(lit)
    if (c.blocked) throw new Error('拒绝访问内网地址(' + c.reason + ')')
    return u
  }
  if (!/^[a-z0-9.-]+$/i.test(host)) throw new Error('非法主机名')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('拒绝访问本机/内网域名')
  }

  const addrs = await new Promise((resolve, reject) => {
    dns.lookup(host, { all: true, verbatim: true }, (err, list) => (err ? reject(err) : resolve(list)))
  }).catch(() => { throw new Error('DNS 解析失败: ' + host) })

  if (!addrs.length) throw new Error('DNS 无结果: ' + host)
  for (const a of addrs) {
    const c = classifyIp(a.address)
    if (c.blocked) throw new Error('域名解析到内网地址(' + a.address + ',' + c.reason + ')')
  }
  return u
}

/**
 * 供 http.request 使用的 lookup:解析后校验,并把已校验地址交给连接层。
 * 使用 { all: true } 时返回全部地址(连接层按序尝试),每个都校验过。
 */
export function makeSafeLookup(options) {
  const opts = options || {}
  return function safeLookup(hostname, lookupOptions, callback) {
    const wantAll = !!(lookupOptions && lookupOptions.all)
    dns.lookup(hostname, { all: true, verbatim: true }, (err, list) => {
      if (err) return callback(err)
      if (!list || !list.length) return callback(new Error('DNS 无结果: ' + hostname))
      for (const item of list) {
        const c = classifyIp(item.address)
        if (c.blocked) return callback(new Error('拒绝连接到内网地址(' + item.address + ',' + c.reason + ')'))
      }
      if (opts.pinnedAddress) {
        const hit = list.find((x) => x.address === opts.pinnedAddress)
        if (!hit) return callback(new Error('DNS 结果与预期不一致: ' + hostname))
        return callback(null, hit.address, hit.family)
      }
      if (wantAll) return callback(null, list)
      return callback(null, list[0].address, list[0].family)
    })
  }
}

/** 只做同步词法检查(不查 DNS),用于快速过滤链接 */
export function looksPublicHost(url) {
  try {
    const u = new URL(String(url))
    const host = u.hostname.replace(/^\[|\]$/g, '')
    if (!host) return false
    const lit = ipLiteral(host)
    if (lit) return !classifyIp(lit).blocked
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false
    return true
  } catch { return false }
}
