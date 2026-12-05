/**
 * 页面类型分类(3.4.1)
 *
 * 主体证据 strong 只证明"页面在讲这个角色",不证明"页面是图片/插画来源页"。
 * 商品/手办/新闻/视频/书籍/角色资料页即使主体明确,也不应仅凭主体证据进入爬虫。
 * 该模块只做保守的本地分类;unknown 不强行拒绝,但强制收尾时只接受明确的图片源。
 */

const POSITIVE = [
  /(gallery|galleries|image\s*gallery|image\s*board|artwork|art\s*work|illustration|illustrations|fan\s*art|fanart|wallpaper|wallpapers|图集|图片|插画|插畫|壁纸|壁紙|绘画|繪畫|同人图|同人圖|美图|美圖|作品集|イラスト|画像)/i,
  /(official\s*art|character\s*art|visual\s*collection)/i,
]
const PRODUCT = /(figure|figurine|pvc|statue|nendoroid|粘土人|黏土人|手办|手辦|摆件|擺件|模型|周边|周邊|商品|批发|批發|预售|預售|shop|store|buy|amazon|1688|tokopedia|merchoid|good\s*smile|ねんどろいど|フィギュア)/i
const NEWS = /(news|article|nachrichten|资讯|資訊|新闻|新聞|报道|報導)/i
const VIDEO = /(video|youtube|douyin|tiktok|bilibili\.com\/video|短视频|短視頻|视频|影片)/i
const BOOK = /(light\s*novel|novel|manga|comic|volume|小说|小說|漫画|漫畫|书籍|書籍|文库|文庫)/i
const WIKI = /(wiki|fandom|百科|维基|維基)/i
const DATABASE = /(anime-planet|myanimelist|anidb|anilist|kitsu|imdb|tmdb|tvmaze|crunchyroll|wikipedia|wikidata|baike|bangumi)/i
const SOCIAL = /(pinterest|tumblr|twitter|x\.com|reddit|instagram|facebook)/i

const IMAGE_HOSTS = /(pixiv\.net|artstation\.com|deviantart\.com|zerochan\.net|danbooru\.donmai\.us|wallhaven\.cc|bobopic\.com|mikagogo\.com|duitang\.com|haowallpaper\.com|cheetahfun\.com|wallpaper|alpha\.coders|anime-pictures)/i

function textOf(page) {
  const p = page || {}
  const inspected = p.inspected || {}
  return [p.title, p.h1, p.snippet, p.description, p.url, p.pageUrl, inspected.title, inspected.h1, inspected.description, inspected.text, inspected.mainText]
    .filter(Boolean).join(' ').toLowerCase()
}

export function pageContentKind(page) {
  const p = page || {}
  const text = textOf(p)
  const url = String(p.url || p.pageUrl || '')
  const positive = POSITIVE.some((re) => re.test(text)) || (IMAGE_HOSTS.test(url) && /(artwork|art|gallery|image|illustration|tag|post)/i.test(url))
  const product = PRODUCT.test(text)
  const news = NEWS.test(text)
  const video = VIDEO.test(text)
  const book = BOOK.test(text)
  const wiki = WIKI.test(text)
  const database = DATABASE.test(text)
  const social = SOCIAL.test(text)
  let kind = 'unknown'
  if (product) kind = 'product'
  else if (video) kind = 'video'
  else if (book) kind = 'book'
  else if (news) kind = 'news'
  else if (wiki && !positive) kind = 'wiki'
  else if (database && !positive) kind = 'database'
  else if (positive) kind = 'image'
  else if (social) kind = 'social'
  const imageSource = positive ? true : (product || news || video || book || (wiki && !positive) || (database && !positive)) ? false : null
  const reasons = []
  if (positive) reasons.push('标题/URL 含图片/插画/画廊语义')
  if (product) reasons.push('页面像商品/手办/周边')
  if (video) reasons.push('页面像视频')
  if (book) reasons.push('页面像书籍/漫画/小说')
  if (news) reasons.push('页面像新闻/资讯')
  if (wiki && !positive) reasons.push('页面像角色资料/wiki,非图片源')
  if (database && !positive) reasons.push('页面像动漫数据库/资料站,非图片源')
  return { kind, imageSource, confidence: imageSource === true ? 0.8 : (imageSource === false ? 0.75 : 0.35), reasons, text: text.slice(0, 300) }
}

export function isLikelyImageSource(page) {
  return pageContentKind(page).imageSource === true
}
