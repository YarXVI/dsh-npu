import io

p = 'D:/工作区/dsh-npu/lib/select.mjs'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

# 1) 引入 fs（判断 flm.exe 存不存在）
rep("import { spawn } from 'node:child_process'",
    "import { spawn } from 'node:child_process'\nimport fs from 'node:fs'",
    'import')

# 2) pickBackend 支持「用户指定后端」和「FLM 可用性检查」
rep("""export async function pickBackend(plan, opts = {}) {
  const probe = opts.probe || ((exe) => probeDevices(exe, opts))
  const install = opts.install || ((id, o) => ensureRuntime(id, o))
  const log = opts.log || (() => {})
  const skipped = []

  for (const item of plan || []) {""",
    """export async function pickBackend(plan, opts = {}) {
  const probe = opts.probe || ((exe) => probeDevices(exe, opts))
  const install = opts.install || ((id, o) => ensureRuntime(id, o))
  const log = opts.log || (() => {})
  const skipped = []

  // 用户手动指定的后端优先：只试它，失败就把原因说清楚，不偷偷换成别的
  const pref = opts.pref && opts.pref !== 'auto' ? opts.pref : ''
  let candidates = plan || []
  if (pref) {
    const hit = candidates.filter((p) => p.id === pref)
    candidates = hit.length ? hit : [{
      id: pref,
      label: pref,
      reason: '你手动指定的后端',
    }]
  }

  for (const item of candidates) {""",
    'pref')

# 3) FLM：只要有 flm.exe 就算可用（它不在下载清单里，是用户自己装的）
rep("""    // FLM 是用户自己装的（不在我们的下载清单里），只做存在性检查
    if (!rt) {
      skipped.push({ id: item.id, reason: '不是内置运行时（需要本机已安装）', needsExternal: true })
      continue
    }""",
    """    // FLM：用户自己装的，检查 exe 在不在就够（模型清单由它自己管）
    if (item.id === 'flm') {
      const exe = opts.flmExe
      if (!exe || !fs.existsSync(exe)) {
        skipped.push({ id: item.id, reason: '没找到 flm.exe（在面板里填对路径）', needsExternal: true })
        continue
      }
      log(`FLM 可用：${exe}`)
      return { chosen: item, exe, skipped, devices: [] }
    }

    if (!rt) {
      skipped.push({ id: item.id, reason: '不是内置运行时（需要本机已安装）', needsExternal: true })
      continue
    }""",
    'flm')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('select: pref + flm availability')
