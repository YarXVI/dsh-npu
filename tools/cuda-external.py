import io

p = 'D:/工作区/dsh-npu/lib/runtimes.mjs'
s = io.open(p, encoding='utf-8').read()

# CUDA 改成外挂：不下载、不占体积，用户自己放
old = s[s.index("  'llamacpp-cuda': {"):s.index("  'llamacpp-rocm': {")]
new = """  'llamacpp-cuda': {
    id: 'llamacpp-cuda',
    kind: 'llamacpp',
    label: 'llama.cpp · CUDA（用户自备）',
    // 不随插件下载：CUDA 包 260 MB + cudart 373 MB，为了少数机器把插件撑到 600 MB+ 不值得。
    // 用户自己有 N 卡就自己下一个 llama.cpp 的 CUDA 版，解压到 extras 目录即可。
    external: true,
    folder: 'llamacpp-cuda',
    sizeMB: 0,
    sha256: '',
    exe: 'llama-server.exe',
    needs: [],
    hint: '需要 NVIDIA 显卡。自己下载 llama-XXXXX-bin-win-cuda-12.4-x64.zip 和对应的 cudart 包，解压到 extras/llamacpp-cuda/ 下即可。',
  },
"""
s = s.replace(old, new, 1)

# 外部运行时的目录：<root>/../extras/<folder>
old2 = """export function runtimeDir(root, id) {"""
new2 = """export function extrasDir(root, id) {
  const r = RUNTIMES[id]
  const folder = (r && r.folder) || id
  return path.join(root, '..', 'extras', folder)
}

export function runtimeDir(root, id) {"""
s = s.replace(old2, new2, 1)

# installed() 认外部目录
old3 = """export function installed(root, id) {
  const r = RUNTIMES[id]
  if (!r) return null
  const exe = path.join(runtimeDir(root, id), r.exe)
  return fs.existsSync(exe) ? exe : null
}"""
new3 = """export function installed(root, id) {
  const r = RUNTIMES[id]
  if (!r) return null
  const dirs = r.external ? [extrasDir(root, id)] : [runtimeDir(root, id)]
  for (const d of dirs) {
    const exe = path.join(d, r.exe)
    if (fs.existsSync(exe)) return exe
  }
  return null
}"""
s = s.replace(old3, new3, 1)

# ensureRuntime 对外部运行时直接报错（提示用户自己放）
old4 = """  const root = opts.root || path.join(process.cwd(), 'runtimes')
  const already = installed(root, id)
  if (already) return { exe: already, downloaded: false }"""
new4 = """  const root = opts.root || path.join(process.cwd(), 'runtimes')
  const already = installed(root, id)
  if (already) return { exe: already, downloaded: false }

  if (r.external) {
    throw new Error(r.hint || '这个运行时需要你自己准备')
  }"""
s = s.replace(old4, new4, 1)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('cuda -> external add-on')
