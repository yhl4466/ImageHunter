/**
 * 无 AI 模式下的规则解析器:把自然语言需求抽成结构化 intent。
 * 目标不是"理解语义",而是尽可能稳定地抽出主体、数量、分辨率、格式、排除词等硬条件。
 */

const CN_NUM = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 二十: 20, 三十: 30, 五十: 50, 一百: 100 }

const STYLE_RULES = [
  { re: /壁纸|wallpaper/i, tag: 'wallpaper', mediaType: 'wallpaper' },
  { re: /插画|illustration|artwork|绘图/i, tag: 'illustration', mediaType: 'illustration' },
  { re: /摄影|照片|photograph|\bphotos?\b/i, tag: 'photo', mediaType: 'photo' },
  { re: /图标|icon/i, tag: 'icon', mediaType: 'icon' },
  { re: /海报|poster/i, tag: 'poster', mediaType: 'any' },
  { re: /头像|avatar/i, tag: 'avatar', mediaType: 'any' },
  { re: /截图|screenshot/i, tag: 'screenshot', mediaType: 'screenshot' },
  { re: /地图|\bmap\b/i, tag: 'map', mediaType: 'any' },
  { re: /水彩|watercolor/i, tag: 'watercolor', mediaType: 'illustration' },
  { re: /线稿|线画|line ?art/i, tag: 'lineart', mediaType: 'illustration' },
  { re: /像素|pixel ?art/i, tag: 'pixel', mediaType: 'illustration' },
  { re: /二次元|动漫|anime|manga/i, tag: 'anime', mediaType: 'illustration' },
  { re: /3d|渲染/i, tag: '3d', mediaType: 'any' },
  { re: /logo|标志/i, tag: 'logo', mediaType: 'any' },
  { re: /纹理|texture/i, tag: 'texture', mediaType: 'any' },
]

const FILLERS_CJK = [
  '帮我找', '帮我收集', '帮我下载', '帮我抓取', '我想要', '我想', '我需要', '需要',
  '收集', '搜集', '下载', '抓取', '爬取', '寻找', '获取', '一批', '一些', '一组', '图片', '照片',
  '给我找', '给我', '找一下', '找点', '找些', '找', '看看', '想看', '想要',
]

// 英文填充词必须按整词删除,否则会误伤 night/english 这类单词
const FILLERS_LATIN = [
  'please', 'find', 'collect', 'download', 'grab', 'get', 'some', 'of', 'the', 'me',
  'want', 'i', 'image', 'images', 'photo', 'photos', 'picture', 'pictures', 'only',
]

const STOPWORDS = new Set([
  '的', '了', '和', '与', '及', '或', '在', '是', '有', '要', '把', '被', '为', '个', '张', '幅',
  'about', 'with', 'for', 'and', 'or', 'from', 'that', 'this', 'in', 'on', 'at', 'to', 'a', 'an',
  // 质量/风格的形容词不该进入主体
  'real', 'realistic', 'actual', 'authentic', 'true', 'genuine', 'original',
  'high', 'quality', 'good', 'nice', 'beautiful', 'pretty', 'best', 'latest', 'new', 'hd',
  'photography', 'photograph', 'shot', 'image', 'photo', 'picture', 'pics',
  'wallpaper', 'illustration', 'icon', 'poster', 'avatar', 'logo', 'anime', 'manga',
])

const QUALITY_RE = /高清|超清|大图|高分辨率|high[- ]?res|hi[- ]?res|4k|8k|2k|1080p|720p/i

function stripFillers(text) {
  let s = ' ' + String(text || '') + ' '
  for (const f of FILLERS_CJK) s = s.split(f).join(' ')
  for (const f of FILLERS_LATIN) s = s.replace(new RegExp('\\b' + f + '\\b', 'gi'), ' ')
  return s.replace(/[\s,，。;；、!?！？"'“”‘’()（）[\]【】<>/\\|]+/g, ' ').trim()
}

function splitTerms(text) {
  return String(text || '').split(/[\s,，。;；、/|]+/).map((x) => x.trim()).filter(Boolean)
}

function tokenize(text) {
  const out = []
  for (const raw of splitTerms(text)) {
    const lower = raw.toLowerCase()
    if (STOPWORDS.has(lower) || STOPWORDS.has(raw)) continue
    // 过短的英文/符号片段丢弃,中文单字保留(如 "猫")
    if (/^[a-z]{1,2}$/i.test(raw)) continue
    if (/^\d+$/.test(raw)) continue
    const trimmed = raw.replace(/[的得地]$/, '').replace(/^[的得地]/, '')
    if (trimmed) out.push(trimmed)
  }
  return out
}

function parseCount(text) {
  const m = /(\d{1,5}|[一二两三四五六七八九十百]{1,3})\s*(张|幅|枚|个|pics?|images?|photos?|pictures?|items?|wallpapers?|icons?|illustrations?|artworks?|avatars?|posters?)/i.exec(text)
  if (!m) return null
  const raw = m[1]
  const n = /^\d+$/.test(raw) ? Number(raw) : (CN_NUM[raw] || 0)
  return n > 0 ? n : null
}

function parseResolution(text) {
  let minWidth = 0
  let minHeight = 0
  const dim = /(\d{3,5})\s*[x×*]\s*(\d{3,5})/i.exec(text)
  if (dim) { minWidth = Number(dim[1]); minHeight = Number(dim[2]) }
  if (/\b8k\b|7680/i.test(text)) { minWidth = Math.max(minWidth, 3840); minHeight = Math.max(minHeight, 2160) }
  else if (/\b4k\b|3840/i.test(text)) { minWidth = Math.max(minWidth, 1920); minHeight = Math.max(minHeight, 1080) }
  else if (/2k|1440p/i.test(text)) { minWidth = Math.max(minWidth, 1280); minHeight = Math.max(minHeight, 720) }
  else if (/1080p/i.test(text)) { minWidth = Math.max(minWidth, 1280); minHeight = Math.max(minHeight, 720) }
  else if (/720p/i.test(text)) { minWidth = Math.max(minWidth, 960); minHeight = Math.max(minHeight, 540) }
  if (QUALITY_RE.test(text) && !minWidth) { minWidth = 1200; minHeight = 800 }
  return { minWidth, minHeight }
}

function parseExcludes(text) {
  const out = []
  const re = /(?:不要|排除|除了|不含|去掉|except|exclude|without|no)\s*[:：]?\s*([^,，。;；!?！？]+)/gi
  let m
  while ((m = re.exec(text))) {
    for (const t of splitTerms(m[1])) {
      const clean = stripFillers(t)
      if (clean && clean.length <= 24) out.push(clean)
    }
  }
  return Array.from(new Set(out))
}

function parseTime(text) {
  // 先剔除分辨率(1920x1080),避免把它当成年份
  const cleaned = String(text || '').replace(/\d{3,5}\s*[x×*]\s*\d{3,5}/g, ' ')
  const years = []
  const re = /(19\d{2}|20\d{2})\s*年?/g
  let m
  while ((m = re.exec(cleaned))) years.push(Number(m[1]))
  if (!years.length && /最近|近期|latest|recent/i.test(text)) return { relative: 'recent', from: null, to: null }
  if (!years.length) return null
  const min = Math.min(...years)
  const max = Math.max(...years)
  return { from: String(min) + '-01-01', to: String(max) + '-12-31' }
}

function parseLanguage(text) {
  if (/中文|汉语|简体/.test(text)) return 'zh'
  if (/英文|英语|english/i.test(text)) return 'en'
  if (/日文|日语|japanese/i.test(text)) return 'ja'
  return 'any'
}

/**
 * 解析自然语言需求 → intent。
 * 纯规则,无网络调用。
 */
export function parseIntentRules(prompt) {
  const raw = String(prompt || '').trim()
  const lower = raw.toLowerCase()
  const warnings = []

  const maxImages = parseCount(raw) || 40
  const { minWidth, minHeight } = parseResolution(raw)
  const excluded = parseExcludes(raw)
  const timeRange = parseTime(raw)
  const language = parseLanguage(raw)

  const formats = []
  const fRe = /\b(png|jpe?g|webp|gif|svg|bmp|avif)\b/gi
  let fm
  while ((fm = fRe.exec(raw))) formats.push(fm[1].toUpperCase().replace('JPG', 'JPEG').replace('JPE', 'JPEG'))

  const styles = []
  let mediaType = 'any'
  for (const rule of STYLE_RULES) {
    if (rule.re.test(raw)) {
      styles.push(rule.tag)
      if (mediaType === 'any') mediaType = rule.mediaType
    }
  }

  const locations = []
  const locRe = /(?:在|位于|拍摄于)\s*([\u4e00-\u9fa5]{2,10})(?:的|拍摄|取景|街|市|省|国)/g
  let lm
  while ((lm = locRe.exec(raw))) locations.push(lm[1])

  // 主体:去掉填充词、已识别的条件片段
  let work = raw
  work = work.replace(/(?:不要|排除|除了|不含|去掉|except|exclude|without|no)\s*[:：]?\s*[^,，。;；!?！？]+/gi, ' ')
  work = work.replace(/\d{1,5}\s*(张|幅|枚|个|pics?|images?|photos?|items?)/gi, ' ')
  work = work.replace(/\d{3,5}\s*[x×*]\s*\d{3,5}/gi, ' ')
  work = work.replace(/\b(png|jpe?g|webp|gif|svg|bmp|avif)\b/gi, ' ')
  for (const rule of STYLE_RULES) work = work.replace(new RegExp(rule.re.source, 'gi'), ' ')
  work = work.replace(/高清|超清|大图|高分辨率|high[- ]?res|hi[- ]?res|4k|8k|2k|1080p|720p/gi, ' ')
  work = work.replace(/中文|汉语|简体|英文|英语|english|日文|日语|japanese/gi, ' ')
  work = work.replace(/只要|必须|精确|大概|类似|相似|差不多|similar/gi, ' ')
  work = work.replace(/\b(19\d{2}|20\d{2})\s*年?/g, ' ')
  work = stripFillers(work)

  const tokens = tokenize(work)
  const subject = tokens.join(' ').slice(0, 80).trim()

  const keywords = Array.from(new Set([subject, ...tokens].filter(Boolean)))
  if (!subject) warnings.push({ type: 'empty-subject', message: '没有从描述中识别出图片主体,已退化为按完整描述搜索' })

  let relevanceThreshold = 0.35
  if (/只要|必须|精确|strict|exactly/i.test(lower)) relevanceThreshold = 0.55
  if (/大概|类似|相似|差不多|similar/i.test(lower)) relevanceThreshold = 0.2

  const intent = {
    subject: subject || raw.slice(0, 60),
    keywords,
    exclude: excluded,
    styles: Array.from(new Set(styles)),
    mediaType,
    minWidth,
    minHeight,
    formats: Array.from(new Set(formats)),
    language,
    timeRange,
    locations: Array.from(new Set(locations)),
    maxImages,
    quality: QUALITY_RE.test(raw) ? 'high' : 'any',
    relevanceThreshold,
    notes: [],
    source: 'rules',
    confidence: subject ? 0.55 : 0.3,
  }

  intent.notes = detectConflicts(intent).map((w) => w.message)
  return { intent, warnings: intent.notes.length ? detectConflicts(intent) : warnings }
}

/** 矛盾条件检测:排除词与主体/关键词冲突、分辨率不合理、格式冲突等 */
export function detectConflicts(intent) {
  const out = []
  const kw = (intent.keywords || []).map((x) => String(x).toLowerCase())
  for (const ex of intent.exclude || []) {
    const e = String(ex).toLowerCase()
    if (kw.some((k) => k && (k === e || k.includes(e) || e.includes(k)))) {
      out.push({ type: 'exclude-subject', message: '排除词「' + ex + '」与主体关键词重叠,将以排除为准' })
    }
  }
  if (intent.minWidth > 8000 || intent.minHeight > 8000) {
    out.push({ type: 'resolution-too-high', message: '分辨率要求过高,已按上限处理' })
    intent.minWidth = Math.min(intent.minWidth, 8000)
    intent.minHeight = Math.min(intent.minHeight, 8000)
  }
  if (intent.mediaType === 'icon' && intent.minWidth > 1024) {
    out.push({ type: 'size-conflict', message: '图标类图片通常尺寸较小,分辨率要求可能过滤掉全部结果' })
  }
  return out
}
