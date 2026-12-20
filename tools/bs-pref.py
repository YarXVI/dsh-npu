import io

p = 'D:/工作区/dsh-npu/lib/backend-service.mjs'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) 增加手动偏好 + flm 路径
rep("""    this.root = opts.root || path.join(process.cwd(), 'data')""",
    """    this.root = opts.root || path.join(process.cwd(), 'data')
    this.pref = opts.pref || 'auto'     // auto | flm | llamacpp-vulkan | llamacpp-cuda
    this.flmExe = opts.flmExe || ''     // 用户自己装的 flm.exe""",
    'ctor')

# 2) resolve 时把偏好和 flm 路径传下去
rep("""    const r = await pickBackend(this.plan, {
      root: this.runtimeRoot,""",
    """    const r = await pickBackend(this.plan, {
      root: this.runtimeRoot,
      pref: this.pref,
      flmExe: this.flmExe,""",
    'resolve opts')

# 3) 改偏好就作废缓存
rep("""  /** 后端对应的 slot 定义""",
    """  /** 改手动偏好（面板用）：立即作废已选结果 */
  setPref(pref) {
    this.pref = pref || 'auto'
    this.chosen = null
    this.exe = null
    this.skipped = []
    this.devices = []
    this.resolvedAt = 0
  }

  /** 后端对应的 slot 定义""",
    'setPref')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('backend-service: pref wired')
