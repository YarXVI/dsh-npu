import io

p = 'D:/工作区/dsh-npu/lib/backend-service.mjs'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# FLM 目录：如果 mods/flm 存在（迁移过），就用它；否则用它自己的 ~/.flm
rep("""  flmDir() {
    return process.env.FLM_MODELS_DIR || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.flm')
  }""",
    """  flmDir() {
    if (process.env.FLM_MODELS_DIR) return process.env.FLM_MODELS_DIR
    const moved = path.join(this.modsDir(), 'flm')
    try {
      // 迁移过（mods/flm 里有模型）就显示 D 盘这份；否则还是它自己的 ~/.flm
      if (fs.existsSync(moved) && fs.readdirSync(moved).length) return moved
    } catch { /* ignore */ }
    return path.join(process.env.USERPROFILE || process.env.HOME || '.', '.flm')
  }

  /** FLM 原始目录（迁移前的位置） */
  flmHomeDir() {
    return path.join(process.env.USERPROFILE || process.env.HOME || '.', '.flm')
  }

  /** FLM 进程在不在（迁移前必须停掉） */
  flmRunning() {
    return new Promise((resolve) => {
      const child = spawn('tasklist', ['/FI', 'IMAGENAME eq flm.exe', '/NH'], { windowsHide: true })
      let out = ''
      child.stdout.on('data', (c) => { out += c })
      child.on('error', () => resolve(false))
      child.on('exit', () => resolve(/flm\\.exe/i.test(out)))
    })
  }

  /**
   * 把 FLM 的模型库从 C:\\Users\\<user>\\.flm 搬到 <dataRoot>/mods/flm，
   * 原位置留一个目录联接，FLM 自己感知不到变化。
   * FLM 在跑的时候拒绝执行（文件被占用）。
   */
  async migrateFlmDir(onProgress) {
    if (await this.flmRunning()) {
      throw new Error('FLM 正在运行，先在面板里停掉它（或重启 DSH）再迁移')
    }
    const src = this.flmHomeDir()
    const dst = path.join(this.modsDir(), 'flm')
    if (!fs.existsSync(src)) throw new Error('没找到 FLM 模型目录：' + src)
    if (fs.existsSync(dst) && fs.readdirSync(dst).length) {
      throw new Error('目标目录已经有东西：' + dst)
    }

    const { execFile } = await import('node:child_process')
    const run = (cmd, args) => new Promise((resolve, reject) => {
      execFile(cmd, args, { windowsHide: true, timeout: 1800000 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(String(stderr || err.message).slice(0, 300)))
        resolve(stdout)
      })
    })

    // robocopy 拷贝（退出码 < 8 都算成功）
    const copy = (args) => new Promise((resolve, reject) => {
      execFile('robocopy', args, { windowsHide: true, timeout: 1800000 }, (err) => {
        const code = err ? err.code : 0
        if (err && code >= 8) return reject(new Error('robocopy 失败 code=' + code))
        resolve()
      })
    })

    await copy([src, dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/R:2', '/W:1'])
    if (onProgress) onProgress('copied')

    // 拷完先改名，再建联接；确认联接可用后才删旧目录
    const bak = src + '.bak-' + Date.now()
    fs.renameSync(src, bak)
    try {
      await run('cmd', ['/c', 'mklink', '/J', src, dst])
    } catch (e) {
      // 建联接失败就回滚，别把用户数据卡在中间状态
      try { fs.renameSync(bak, src) } catch { /* ignore */ }
      throw new Error('建立目录联接失败，已回滚：' + e.message)
    }
    try { fs.rmSync(bak, { recursive: true, force: true }) } catch { /* 删不掉就留着 */ }
    if (onProgress) onProgress('done')
    return { from: bak, to: dst }
  }""",
    'migrate')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('backend-service: FLM migration')
