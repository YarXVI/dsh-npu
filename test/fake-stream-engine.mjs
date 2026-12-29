// Fake streaming engine for phase tracking tests (1.9.135): prefill delay + SSE tokens.
import http from 'node:http'

const argv = process.argv.slice(2)
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d }
const model = arg('--model', 'fake')
const port = Number(arg('--port', 0))
const PREFILL_MS = Number(arg('--prefill-ms', 350))
const TOKEN_MS = Number(arg('--token-ms', 120))
const TOKENS = Number(arg('--tokens', 6))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function sendJson(res, obj) {
  const b = JSON.stringify(obj)
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) })
  res.end(b)
}

const srv = http.createServer((req, res) => {
  if (req.url.startsWith('/v1/models')) {
    sendJson(res, { object: 'list', data: [{ id: model, object: 'model' }] })
    return
  }
  if (!req.url.startsWith('/v1/chat/completions')) {
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
    return
  }
  let b = ''
  req.on('data', (c) => { b += c })
  req.on('end', async () => {
    let body = {}
    try { body = JSON.parse(b || '{}') } catch { /* ignore */ }
    if (body.stream !== true) {
      await sleep(PREFILL_MS + TOKEN_MS * TOKENS)
      sendJson(res, {
        id: 'fake',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      })
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    await sleep(PREFILL_MS)
    res.write('data: ' + JSON.stringify({
      choices: [{ index: 0, delta: { role: 'assistant', content: null }, finish_reason: null }],
    }) + '\n\n')
    for (let i = 0; i < TOKENS; i += 1) {
      await sleep(TOKEN_MS)
      res.write('data: ' + JSON.stringify({
        choices: [{ index: 0, delta: { content: 't' + i }, finish_reason: null }],
      }) + '\n\n')
    }
    res.write('data: [DONE]\n\n')
    res.end()
  })
})

srv.listen(port, '127.0.0.1', () => {
  if (process.send) process.send({ ready: true, port: srv.address().port })
})
