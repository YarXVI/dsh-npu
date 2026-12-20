// 第三轮 runtime 测试夹具：/v1/models 延迟 1800ms；chat 流持续约 3 秒且期间单线程阻塞，模拟 router 正在服务长请求。
const http = require('http')
const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : '' }
const port = Number(arg('--port'))
let loaded = false
const srv = http.createServer((req, res) => {
  const u = String(req.url)
  if (u.startsWith('/v1/models')) {
    setTimeout(() => { if (res.writableEnded || res.destroyed) return; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [{ id: 'chat', status: { value: loaded ? 'loaded' : 'unloaded' } }] })) }, 1800)
    return
  }
  if (u.startsWith('/v1/chat/completions')) {
    let b = ''; req.on('data', (c) => { b += c }); req.on('end', () => {
      loaded = true
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      let n = 0; const t = setInterval(() => {
        if (res.writableEnded || res.destroyed) { clearInterval(t); return }
        n += 1; res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: ' tok' + n } }] }) + '\n\n')
        if (n >= 100) { clearInterval(t); res.end('data: [DONE]\n\n') }
      }, 100)
    })
    return
  }
  res.writeHead(404); res.end()
})
srv.listen(port, '127.0.0.1')