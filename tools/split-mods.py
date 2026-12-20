import io

p = 'D:/工作区/dsh-npu/lib/backend-service.mjs'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 模型目录按框架分开：mods/flm（FLM 用，经由联接指过去）、mods/llamacpp（三个 llama 包共用）
rep("""  /** 某个后端该去哪个目录导入模型 */
  modelsDirOf(id) {
    if (id === 'flm') return this.flmDir()
    return this.modsDir()
  }""",
    """  /** llama.cpp 三个包共用的模型目录 */
  llamaModsDir() {
    return path.join(this.modsDir(), 'llamacpp')
  }

  /** 某个后端该去哪个目录导入模型：FLM 与 llama 分开，互不混放 */
  modelsDirOf(id) {
    if (id === 'flm') return this.flmDir()
    return this.llamaModsDir()
  }""",
    'modelsDirOf')

# llama 的模型清单：先扫 mods/llamacpp，再兼容老位置 mods/*.gguf
rep("""  listModels() {
    return scanMods(this.modsDir())
  }""",
    """  listModels() {
    const main = scanMods(this.llamaModsDir())
    if (main.length) return main
    // 兼容旧版：模型直接放在 mods/ 根下
    return scanMods(this.modsDir()).filter((m) => !m.path.includes(path.sep + 'flm' + path.sep))
  }""",
    'listModels')

# 下载模型也放进 llamacpp 子目录
rep("""    if (!/\\.gguf$/i.test(name || '')) throw new Error('只支持 .gguf 文件')
    const dir = this.modsDir()""",
    """    if (!/\\.gguf$/i.test(name || '')) throw new Error('只支持 .gguf 文件')
    const dir = this.llamaModsDir()""",
    'download dir')

# 删除时也按 llamacpp 目录定位
rep("""    const mods = this.modsDir()
    const models = scanMods(mods)
    const hit = findModel(models, target)""",
    """    const mods = this.llamaModsDir()
    const models = this.listModels()
    const hit = findModel(models, target)""",
    'delete dir')

# 迁移：把旧版直接放在 mods/ 下的 gguf 挪进 llamacpp/
rep("""  modsDir() {
    return ensureModsDir(this.root)
  }""",
    """  modsDir() {
    const dir = ensureModsDir(this.root)
    // 一次性的目录整理：mods/*.gguf → mods/llamacpp/*.gguf
    try {
      const llamaDir = path.join(dir, 'llamacpp')
      fs.mkdirSync(llamaDir, { recursive: true })
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isFile() || !/\\.gguf$/i.test(e.name)) continue
        try { fs.renameSync(path.join(dir, e.name), path.join(llamaDir, e.name)) } catch { /* 占用就跳过 */ }
      }
    } catch { /* ignore */ }
    return dir
  }""",
    'migrate')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('backend-service: per-framework model dirs')
