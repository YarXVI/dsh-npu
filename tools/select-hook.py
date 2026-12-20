import io

p = 'D:/工作区/dsh-npu/lib/select.mjs'
s = io.open(p, encoding='utf-8').read()

old = """export async function pickBackend(plan, opts = {}) {
  const probe = opts.probe || ((exe) => probeDevices(exe, opts))
  const log = opts.log || (() => {})
  const skipped = []"""
new = """export async function pickBackend(plan, opts = {}) {
  const probe = opts.probe || ((exe) => probeDevices(exe, opts))
  const install = opts.install || ((id, o) => ensureRuntime(id, o))
  const log = opts.log || (() => {})
  const skipped = []"""
assert old in s
s = s.replace(old, new, 1)

old2 = """      const r = await ensureRuntime(item.id, {
        root: opts.root,
        baseUrl: opts.baseUrl,
        onProgress: opts.onProgress,
        log,
      })"""
new2 = """      const r = await install(item.id, {
        root: opts.root,
        baseUrl: opts.baseUrl,
        onProgress: opts.onProgress,
        log,
      })"""
assert old2 in s
s = s.replace(old2, new2, 1)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('install hook added')
