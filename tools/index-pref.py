import io

p = 'D:/工作区/dsh-npu/index.js'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) 配置项：后端偏好
rep("  dataRoot: '',            // 运行时的 mods/runtimes 放哪；留空 = 配置文件所在目录",
    """  dataRoot: '',            // 运行时的 mods/runtimes 放哪；留空 = 配置文件所在目录
  backendPref: 'auto',     // auto | flm | llamacpp-vulkan | llamacpp-cuda""",
    'default')

# 2) backendService 带上偏好和 flm 路径
rep("""    backend = new BackendService({ root, log })""",
    """    backend = new BackendService({
      root,
      log,
      pref: cfg.backendPref || 'auto',
      flmExe: resolveFlmExe(),
    })""",
    'service opts')

# 3) flm.exe 解析（配置里可能是裸名 'flm'，走 PATH）
rep("""  /** 只拉起代理，不加载模型；重复调用复用同一个实例 */""",
    """  /** 把配置里的 exePath 解析成绝对路径：裸名就从 PATH 里找 */
  function resolveFlmExe() {
    const raw = String(cfg.exePath || 'flm')
    if (path.isAbsolute(raw) || /[\\\\/]/.test(raw)) return raw
    const exts = (process.env.PATHEXT || '.EXE').split(';').filter(Boolean)
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      if (!dir) continue
      for (const ext of exts) {
        const candidate = path.join(dir, raw + ext.toLowerCase())
        try { if (fs.existsSync(candidate)) return candidate } catch { /* ignore */ }
      }
    }
    return raw
  }

  /** 只拉起代理，不加载模型；重复调用复用同一个实例 */""",
    'resolveFlmExe')

# 4) publicConfig 暴露偏好（面板要回显）
rep("      dataRoot: cfg.dataRoot || '',",
    "      dataRoot: cfg.dataRoot || '',\n      backendPref: cfg.backendPref || 'auto',",
    'publicConfig')

# 5) 保存配置时允许改偏好
rep("    for (const key of ['provider', 'displayName', 'exePath', 'frontPort', 'bindHost', 'dataRoot', 'readyTimeoutSec', 'apiToken']) {",
    "    for (const key of ['provider', 'displayName', 'exePath', 'frontPort', 'bindHost', 'dataRoot', 'backendPref', 'readyTimeoutSec', 'apiToken']) {",
    'saveConfig')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('index: backendPref wired')
