import io

p = 'D:/工作区/dsh-npu/lib/runtimes.mjs'
s = io.open(p, encoding='utf-8').read()

def rep(old, new, name):
    global s
    assert old in s, 'MISS ' + name
    s = s.replace(old, new, 1)

rep("""export function urlOf(id) {
  const r = RUNTIMES[id]
  if (!r) throw new Error('未知运行时: ' + id)
  return `${GITHUB}/${LLAMACPP_BUILD}/${r.file}`
}""",
"""/**
 * @param {string} id 运行时 id
 * @param {string} [baseUrl] 下载源前缀；默认 GitHub。给镜像站或测试用
 */
export function urlOf(id, baseUrl) {
  const r = RUNTIMES[id]
  if (!r) throw new Error('未知运行时: ' + id)
  const base = baseUrl || GITHUB
  return `${base.replace(/\\/+$/, '')}/${LLAMACPP_BUILD}/${r.file}`
}""",
'urlOf')

rep("""  const downloads = [r.file, ...(r.needs || [])]
  for (const file of downloads) {
    const url = `${GITHUB}/${LLAMACPP_BUILD}/${file}`""",
"""  const base = opts.baseUrl || GITHUB
  const downloads = [r.file, ...(r.needs || [])]
  for (const file of downloads) {
    const url = `${base.replace(/\\/+$/, '')}/${LLAMACPP_BUILD}/${file}`""",
'ensure base')

rep("""    if (file === r.file && r.sha256) {
      const got = await sha256File(dest)
      if (got !== r.sha256) {""",
"""    const expect = file === r.file ? (opts.sha256 || r.sha256) : ''
    if (expect) {
      const got = await sha256File(dest)
      if (got !== expect) {""",
'sha override')

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('runtimes: baseUrl + sha override')
