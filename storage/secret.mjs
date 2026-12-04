import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 本机密钥文件:用于加密 AI Provider 的 API Key。
 * 密钥只存在于本机磁盘,数据库里只存密文;绝不下发给前端或写日志。
 */

let cached = null
let cachedPath = ''

export function secretPath() {
  return process.env.IH_SECRET_FILE || path.join(process.cwd(), 'data', '.ai-secret')
}

export function loadKey(file) {
  const target = file || secretPath()
  if (cached && cachedPath === target) return cached
  try {
    const hex = fs.readFileSync(target, 'utf8').trim()
    if (/^[0-9a-f]{64}$/i.test(hex)) {
      cached = Buffer.from(hex, 'hex')
      cachedPath = target
      return cached
    }
  } catch { /* 不存在则创建 */ }
  const key = crypto.randomBytes(32)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, key.toString('hex'), { encoding: 'utf8', mode: 0o600 })
  cached = key
  cachedPath = target
  return key
}

export function encrypt(plain, file) {
  if (plain == null || plain === '') return null
  const key = loadKey(file)
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, body]).toString('base64')
}

export function decrypt(payload, file) {
  if (!payload) return ''
  try {
    const buf = Buffer.from(payload, 'base64')
    const key = loadKey(file)
    const iv = buf.subarray(0, 12)
    const tag = buf.subarray(12, 28)
    const body = buf.subarray(28)
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  } catch {
    return ''
  }
}

/** 只显示末尾 4 位,用于确认配置的是哪把钥匙 */
export function maskKey(plain) {
  const s = String(plain || '')
  if (!s) return ''
  if (s.length <= 8) return '****'
  return '****' + s.slice(-4)
}
