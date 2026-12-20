import io

p = 'D:/工作区/dsh-npu/lib/supervisor.mjs'
s = io.open(p, encoding='utf-8').read()

# 1) 选项里加 bindHost
old = "this.opts = { readyTimeoutSec: 120, frontPort: 0, apiToken: '', log: () => {}, ...opts }"
new = "this.opts = { readyTimeoutSec: 120, frontPort: 0, bindHost: '127.0.0.1', apiToken: '', log: () => {}, ...opts }"
assert old in s
s = s.replace(old, new)

# 2) listen 用 bindHost
old2 = "this.server.listen(port, '127.0.0.1')"
new2 = "this.server.listen(port, this.opts.bindHost || '127.0.0.1')"
assert old2 in s
s = s.replace(old2, new2)

# 3) frontURL / publicURL
old3 = "return `http://127.0.0.1:${port}/v1`"
new3 = """const host = this.opts.bindHost && this.opts.bindHost !== '0.0.0.0' ? this.opts.bindHost : '127.0.0.1'
    return `http://${host}:${port}/v1`"""
assert old3 in s
s = s.replace(old3, new3)

# 4) 鉴权：本机免 token，局域网必须带 token
old4 = """    // 可选鉴权：给局域网里的其它软件用时设个 token
    if (this.opts.apiToken) {
      const auth = req.headers.authorization || ''
      const got = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      if (got !== this.opts.apiToken) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'unauthorized' } }))
        return
      }
    }"""
new4 = """    // 鉴权：
    //  - 绑到局域网时，非本机来源一律要 Bearer token；没配 token 直接 403，并说明原因。
    //  - 本机来源（127.0.0.1 / ::1）不强制，保证浏览器扩展、本地脚本不用改。
    //  - 配了 token 的话，本机也得带（保持原有行为）。
    const remote = (req.socket && (req.socket.remoteAddress || '')) || ''
    const isLocal = /^(::1|127\\.|::ffff:127\\.)/.test(remote)
    const auth = req.headers.authorization || ''
    const got = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''

    if (!isLocal) {
      if (!this.opts.apiToken) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          error: {
            message: '这个端口对局域网开放，但没有设置 apiToken；请在 dsh-npu 设置面板里填一个 token 再试。'
          }
        }))
        return
      }
      if (got !== this.opts.apiToken) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'unauthorized' } }))
        return
      }
    } else if (this.opts.apiToken && got !== this.opts.apiToken) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'unauthorized' } }))
      return
    }"""
assert old4 in s
s = s.replace(old4, new4)

# 5) CORS：局域网页面来调用时也要放行（仅当绑了非 loopback）
old5 = """    const origin = req.headers.origin || ''
    if (/^http:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\])(:\\d+)?$/.test(origin)) {"""
new5 = """    const origin = req.headers.origin || ''
    const lanOpen = (this.opts.bindHost || '127.0.0.1') !== '127.0.0.1'
    const originOk = /^http:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\])(:\\d+)?$/.test(origin) ||
      (lanOpen && /^https?:\\/\\/[\\w.-]+(:\\d+)?$/.test(origin))
    if (originOk) {"""
assert old5 in s
s = s.replace(old5, new5)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('supervisor: bindHost + LAN auth wired')
