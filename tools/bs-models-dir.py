import io

p = 'D:/工作区/dsh-npu/lib/backend-service.mjs'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) 每个后端自己的模型目录
rep("""  backendStates() {
    const list = []""",
    """  /** FLM 的模型目录（它自己管，默认 ~/.flm） */
  flmDir() {
    return process.env.FLM_MODELS_DIR || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.flm')
  }

  /** 某个后端该去哪个目录导入模型 */
  modelsDirOf(id) {
    if (id === 'flm') return this.flmDir()
    return this.modsDir()
  }

  /**
   * 打开某个后端的模型目录（资源管理器）。
   * 目录不存在就先建出来，免得 explorer 报错。
   */
  openModelsDir(id) {
    const dir = this.modelsDirOf(id)
    try { fs.mkdirSync(dir, { recursive: true }) } catch { /* 建不了就让 explorer 自己报 */ }
    const { spawn } = require('node:child_process')
    spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore', windowsHide: false }).unref()
    return dir
  }

  backendStates() {
    const list = []""",
    'dirs')

# 2) 状态里带上目录和模型清单（llama.cpp 用 mods 扫描；FLM 由调用方填）
rep("""    for (const [id, r] of Object.entries(RUNTIMES)) {
      const exe = installed(this.runtimeRoot, id)
      list.push({
        id,
        label: r.label,
        note: r.note || '',
        kind: 'addon',
        installed: !!exe,
        exe: exe || '',
        sizeMB: r.sizeMB,
        sizeNote: r.sizeNote || '',
        canDownload: true,""",
    """    const ggufs = this.listModels()
    for (const [id, r] of Object.entries(RUNTIMES)) {
      const exe = installed(this.runtimeRoot, id)
      list.push({
        id,
        label: r.label,
        note: r.note || '',
        kind: 'addon',
        installed: !!exe,
        exe: exe || '',
        sizeMB: r.sizeMB,
        sizeNote: r.sizeNote || '',
        canDownload: true,
        modelsDir: this.modsDir(),
        models: ggufs.map((m) => ({
          id: m.path,
          name: m.file,
          meta: [m.sizeMB + ' MB', m.quant, m.params].filter(Boolean).join(' · '),
          kind: 'gguf',
        })),""",
    'models per backend')

# 3) FLM 那条也带目录（模型清单由 index.js 用 flm list 填）
rep("""      installed: !!(this.flmExe && fs.existsSync(this.flmExe)),
      exe: this.flmExe || '',
      sizeMB: 0,
      canDownload: false,""",
    """      installed: !!(this.flmExe && fs.existsSync(this.flmExe)),
      exe: this.flmExe || '',
      sizeMB: 0,
      canDownload: false,
      modelsDir: this.flmDir(),
      models: [],""",
    'flm models')

# 4) require 在 ESM 里不可用，改成顶部导入 spawn
rep("import fs from 'node:fs'", "import fs from 'node:fs'\nimport { spawn } from 'node:child_process'", 'import spawn')
rep("    const { spawn } = require('node:child_process')\n    spawn('explorer.exe'", "    spawn('explorer.exe'", 'use import')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('backend-service: per-backend models dir + open')
