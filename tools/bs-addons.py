import io

p = 'D:/工作区/dsh-npu/lib/backend-service.mjs'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

rep("import { scanMods, findModel, ensureModsDir, MODS_DIRNAME } from './mods.mjs'",
    "import { scanMods, findModel, ensureModsDir, MODS_DIRNAME } from './mods.mjs'\nimport { RUNTIMES, installed, removeRuntime, urlOf } from './runtimes.mjs'",
    'import')

# 每个附加包的状态：装没装、多大、下载地址
rep("""  /** 改手动偏好（面板用）：立即作废已选结果 */""",
    """  /**
   * 所有后端的当前状态，给面板画列表用。
   * FLM 不在下载清单里（用户自己装），所以单独判断 exe 在不在。
   */
  backendStates() {
    const list = []
    list.push({
      id: 'flm',
      label: 'FastFlowLM',
      note: '默认框架 · AMD NPU 原生',
      kind: 'builtin',
      installed: !!(this.flmExe && fs.existsSync(this.flmExe)),
      exe: this.flmExe || '',
      sizeMB: 0,
      canDownload: false,
    })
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
        downloading: this.download && this.download.runtime === id && this.download.state === 'running',
        progress: this.download && this.download.runtime === id ? this.download : null,
      })
    }
    return list
  }

  /** 下载指定附加包（面板上的「下载」按钮） */
  async downloadRuntime(id, onProgress) {
    const r = RUNTIMES[id]
    if (!r) throw new Error('没有这个附加包：' + id)
    this.download = { runtime: id, state: 'running', got: 0, total: 0 }
    try {
      const out = await ensureRuntime(id, {
        root: this.runtimeRoot,
        log: this.log,
        onProgress: (got, total) => {
          this.download = { runtime: id, state: 'running', got, total }
          if (onProgress) onProgress(got, total)
        },
      })
      this.download = { runtime: id, state: 'done', got: 0, total: 0 }
      this.chosen = null
      this.resolvedAt = 0
      return out
    } catch (e) {
      this.download = { runtime: id, state: 'error', error: String(e && e.message || e) }
      throw e
    }
  }

  /** 删掉某个附加包（腾磁盘） */
  async removeAddon(id) {
    await removeRuntime(id, { root: this.runtimeRoot })
    this.chosen = null
    this.resolvedAt = 0
    return { ok: true }
  }

  /** 某个附加包的下载地址（面板可以显示或复制） */
  urlOf(id) {
    return urlOf(id)
  }

  /** 改手动偏好（面板用）：立即作废已选结果 */""",
    'states')

rep("import fs from 'node:fs'", "import fs from 'node:fs'", 'fs already')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('backend-service: states/download/remove')
