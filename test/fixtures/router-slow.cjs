// 第三轮 runtime 测试夹具：延迟 1200ms 才监听，/v1/models 始终返回启动时的旧 sections 快照。
const fs = require('fs')
const http = require('http')
const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : '' }
const port = Number(arg('--port'))
const stateFile = arg('--state')
const snapshot = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
setTimeout(() => {
  const srv = http.createServer((req, res) => {
    if (String(req.url).startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: snapshot.sections.map((s) => ({ id: s.section, object: 'model', status: { value: 'unloaded' } })) }))
      return
    }
    let b = ''; req.on('data', (c) => { b += c }); req.on('end', () => {
      let model = ''; try { model = JSON.parse(b).model } catch { /* ignore */ }
      const ok = snapshot.sections.some((s) => s.section === model)
      if (ok) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model, choices: [{ message: { role: 'assistant', content: 'pong' } }] })) }
      else { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: "model '" + model + "' not found" } })) }
    })
  })
  srv.listen(port, '127.0.0.1')
}, 1200)