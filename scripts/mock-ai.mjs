import http from 'node:http'

const PORT = Number(process.env.MOCK_AI_PORT || 9100)
const INTENT = {
  subject: '伊蕾娜', keywords: ['伊蕾娜', 'elaina', '魔女之旅'], exclude: ['黑白'],
  styles: ['illustration', 'anime'], mediaType: 'illustration',
  minWidth: 1600, minHeight: 900, formats: ['PNG'], language: 'zh',
  timeRange: null, locations: [], maxImages: 12, quality: 'high',
  relevanceThreshold: 0.4, notes: [],
}

const srv = http.createServer(async (req, res) => {
  let body = ''
  for await (const c of req) body += c
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  if (req.method === 'GET' && req.url.endsWith('/models')) return json(200, { data: [{ id: 'mock-model' }] })
  if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
    if ((req.headers.authorization || '') === 'Bearer bad-key') return json(401, { error: { message: 'invalid api key' } })
    return json(200, {
      model: 'mock-model',
      choices: [{ message: { content: JSON.stringify(INTENT) } }],
      usage: { prompt_tokens: 42, completion_tokens: 88 },
    })
  }
  json(404, { error: { message: 'not found' } })
})
srv.listen(PORT, '127.0.0.1', () => console.log('mock ai on', PORT))
