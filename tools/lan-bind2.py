import io

p = 'D:/工作区/dsh-npu/lib/supervisor.mjs'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS: ' + name
    s = s.replace(old, new, 1)

rep("this.opts = { readyTimeoutSec: 120, frontPort: 0, apiToken: '', log: () => {}, ...opts }",
    "this.opts = { readyTimeoutSec: 120, frontPort: 0, bindHost: '127.0.0.1', apiToken: '', log: () => {}, ...opts }",
    'opts')

rep("this.server.listen(port, '127.0.0.1')",
    "this.server.listen(port, this.opts.bindHost || '127.0.0.1')",
    'listen')

rep("return `http://127.0.0.1:${port}/v1`",
    "const host = this.opts.bindHost && this.opts.bindHost !== '0.0.0.0' ? this.opts.bindHost : '127.0.0.1'\n    return `http://${host}:${port}/v1`",
    'frontURL')

rep("""    // 可选鉴权：给局域网里的其它软件用时设一个 token
    if (this.opts.apiToken) {
      const auth = req.headers.authorization || ''
      const got = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      if (got !== this.opts.apiToken) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'unauthorized' } }))
        return
      }
    }""",
    """    // 鉴权：
    //  - 绑到局域网时，非本机来源一律要 Bearer token；没配 token 直接 403 并说明原因，
    //    避免「把 NPU 裸奔到整个局域网」这种事默认发生。
    //  - 本机来源（127.0.0.1 / ::1）不强制，浏览器扩展和本地脚本不用改。
    //  - 配了 token 的话，本机也得带（保持原有行为）。
    const remote = (req.socket && (req.socket.remoteAddress || '')) || ''
    const isLocal = /^(::1|127\\.|::ffff:127\\.)/.test(remote)
    const auth = req.headers.authorization || ''
    const got = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''

    if (!isLocal && !this.opts.apiToken) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        error: { message: '这个端口对局域网开放，但没设置 apiToken；先在 dsh-npu 设置面板里填一个 token。' }
      }))
      return
    }
    if (this.opts.apiToken && got !== this.opts.apiToken) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'unauthorized' } }))
      return
    }""",
    'auth')

rep("""    const origin = req.headers.origin || ''
    if (/^http:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\])(:\\d+)?$/.test(origin)) {""",
    """    const origin = req.headers.origin || ''
    const lanOpen = (this.opts.bindHost || '127.0.0.1') !== '127.0.0.1'
    const originOk = /^http:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\])(:\\d+)?$/.test(origin) ||
      (lanOpen && /^https?:\\/\\/[\\w.-]+(:\\d+)?$/.test(origin))
    if (originOk) {""",
    'cors')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('supervisor patched')
