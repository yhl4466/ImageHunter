// 授权分类:把各家引擎给的许可文字归一成四档
export const TIER = { PD: 'pd', CC: 'cc', UNKNOWN: 'unknown', RESTRICTED: 'restricted' }


/** Openverse / CC 代码(如 by-nc-nd, cc0, pdm)归一 */
export function classifyCode(code, version) {
  const c = String(code || '').toLowerCase()
  if (!c) return { code: 'unknown', label: '未标注授权', tier: TIER.UNKNOWN }
  const v = version ? ' ' + version : ''
  if (c === 'cc0' || c === 'pdm' || c === 'pd') return { code: 'pd', label: 'CC0 / 公有领域', tier: TIER.PD }
  if (c.indexOf('nc') >= 0 || c.indexOf('nd') >= 0) return { code: 'cc-' + c, label: 'CC ' + c.toUpperCase() + v + '(限制使用)', tier: TIER.RESTRICTED }
  if (c === 'by-sa' || c === 'by_sa' || c === 'sa') return { code: 'cc-by-sa', label: 'CC BY-SA' + v, tier: TIER.CC }
  if (c === 'by' || c === 'cc-by') return { code: 'cc-by', label: 'CC BY' + v, tier: TIER.CC }
  return { code: c, label: 'CC ' + c.toUpperCase() + v, tier: TIER.UNKNOWN }
}

export function isFree(tier) {
  return tier === TIER.PD || tier === TIER.CC
}

/**
 * 传入许可名称/描述(例如 "CC BY-SA 4.0"、"Public domain"、"All rights reserved")
 * 返回 { code, label, tier }
 */
export function classify(text) {
  const s = String(text || '').toLowerCase().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  if (!s) return { code: 'unknown', label: '未标注授权', tier: TIER.UNKNOWN }

  // 非商业 / 禁止演绎 先判,避免被 "cc by" 误吞
  if (/non[-\s]?commercial|\bnc\b|非商业/.test(s)) {
    return { code: 'cc-nc', label: 'CC 非商业(限制使用)', tier: TIER.RESTRICTED }
  }
  if (/all rights reserved|\barr\b|保留所有权利|fair use|合理使用/.test(s)) {
    return { code: 'arr', label: '版权所有(限制使用)', tier: TIER.RESTRICTED }
  }
  if (/public domain|\bcc0\b|\bpdm\b|no known copyright|公有领域|公共领域/.test(s)) {
    return { code: 'pd', label: '公有领域 / CC0', tier: TIER.PD }
  }
  if (/share[-\s]?alike|\bsa\b/.test(s) && /creative commons|\bcc\b|attribution|署名/.test(s)) {
    return { code: 'cc-by-sa', label: 'CC BY-SA(署名-相同方式共享)', tier: TIER.CC }
  }
  if (/creative commons|\bcc\b|attribution|署名|\bby\b/.test(s)) {
    return { code: 'cc-by', label: 'CC BY(署名)', tier: TIER.CC }
  }
  return { code: 'unknown', label: '未标注授权', tier: TIER.UNKNOWN }
}
