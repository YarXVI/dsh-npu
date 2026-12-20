import io

p = 'D:/工作区/dsh-npu/lib/backend-service.mjs'
s = io.open(p, encoding='utf-8').read()

anchor = "  backendStates() {"
assert anchor in s

block = '''  /**
   * 删掉某个后端下面的一个模型。
   *   - llama.cpp：直接删 mods 里的 .gguf（先确认路径确实在 mods 目录内）
   *   - FLM：走它自己的 `flm remove <tag>`，不手删文件
   * @returns {Promise<{ok:boolean, removed:string}>}
   */
  async deleteModel(backendId, name) {
    const target = String(name || '').trim()
    if (!target) throw new Error('缺模型名')

    if (backendId === 'flm') {
      if (!this.flmExe || !fs.existsSync(this.flmExe)) throw new Error('找不到 flm.exe')
      await runCmd(this.flmExe, ['remove', target], 60000)
      this.chosen = null
      this.resolvedAt = 0
      return { ok: true, removed: target }
    }

    // llama.cpp：只允许删 mods 目录内的文件
    const mods = this.modsDir()
    const models = scanMods(mods)
    const hit = findModel(models, target)
    if (!hit) throw new Error('mods 里没有这个模型：' + target)

    const resolved = path.resolve(hit.path)
    const root = path.resolve(mods) + path.sep
    if (!resolved.startsWith(root)) throw new Error('拒绝删除 mods 目录之外的文件')

    fs.unlinkSync(resolved)
    this.chosen = null
    this.resolvedAt = 0
    return { ok: true, removed: hit.file }
  }

  backendStates() {'''

s = s.replace(anchor, block, 1)

# 小的命令执行助手
s = s.replace("export class BackendService {",
"""function runCmd(exe, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let out = ''
    let done = false
    const child = spawn(exe, args, { windowsHide: true })
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { child.kill() } catch { /* ignore */ }
      reject(new Error('命令超时：' + exe + ' ' + args.join(' ')))
    }, timeoutMs || 60000)
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { out += c })
    child.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(new Error(Exception_message(e)))
    })
    child.on('exit', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (code === 0) resolve(out)
      else reject(new Error('命令失败（exit ' + code + '）：' + out.slice(0, 300)))
    })
  })
}

function Exception_message(e) {
  return (e && e.message) ? e.message : String(e)
}

export class BackendService {""", 1)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('deleteModel added')
