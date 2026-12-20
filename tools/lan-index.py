import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS: ' + name
    s = s.replace(old, new, 1)

# 1) 默认值
rep("""  frontPort: DEFAULT_PORT,""",
    """  frontPort: DEFAULT_PORT,
  bindHost: '127.0.0.1',   // 想给局域网用就改成 0.0.0.0（或某个具体网卡地址）""",
    'defaults')

# 2) 传给 supervisor
rep("""      frontPort: Number(cfg.frontPort) || DEFAULT_PORT,""",
    """      frontPort: Number(cfg.frontPort) || DEFAULT_PORT,
      bindHost: cfg.bindHost || '127.0.0.1',""",
    'supervisor opts')

# 3) publicConfig 里加地址信息
rep("""      frontPort: cfg.frontPort,""",
    """      frontPort: cfg.frontPort,
      bindHost: cfg.bindHost || '127.0.0.1',
      apiUrl: apiUrlOf(),
      lanAddresses: lanAddresses(),""",
    'publicConfig')

# 4) saveConfig 接受 bindHost
rep("""    for (const key of ['provider', 'displayName', 'exePath', 'frontPort', 'readyTimeoutSec', 'apiToken']) {""",
    """    for (const key of ['provider', 'displayName', 'exePath', 'frontPort', 'bindHost', 'readyTimeoutSec', 'apiToken']) {""",
    'saveConfig keys')

# 5) 帮助函数：拼对外地址、列出本机局域网 IPv4
rep("""  /** 当前生效的配置（脱敏：token 只回长度） */""",
    """  /** 面板和外部软件要用的完整 API 地址 */
  function apiUrlOf() {
    const port = Number(cfg.frontPort) || DEFAULT_PORT
    const host = cfg.bindHost || '127.0.0.1'
    if (host === '0.0.0.0') {
      const lan = lanAddresses()
      return `http://${lan[0] || '127.0.0.1'}:${port}`
    }
    return `http://${host}:${port}`
  }

  /** 本机的局域网 IPv4（排除回环和 link-local） */
  function lanAddresses() {
    const out = []
    try {
      const nets = os.networkInterfaces()
      for (const name of Object.keys(nets || {})) {
        for (const ni of nets[name] || []) {
          const fam = ni.family === 'IPv4' || ni.family === 4
          if (!fam || ni.internal) continue
          if (ni.address.startsWith('169.254.')) continue
          out.push(ni.address)
        }
      }
    } catch { /* ignore */ }
    return out
  }

  /** 当前生效的配置（脱敏：token 只回长度） */""",
    'helpers')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('index.js patched')
