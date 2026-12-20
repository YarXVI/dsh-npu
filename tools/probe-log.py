import io

p = 'D:/工作区/dsh-npu/tools/probe-panel.mjs'
s = io.open(p, encoding='utf-8').read()

s = s.replace("apply(ctx, { configFile, slots: [], logFile: '' })",
              "const logFile = path.join(dir, 'probe.log')\napply(ctx, { configFile, slots: [], logFile })")

old = "fs.rmSync(dir, { recursive: true, force: true })\nprocess.exit(0)"
new = """try {
  const lg = fs.readFileSync(logFile, 'utf8').split('\\n')
  const hit = lg.filter((l) => l.includes('出错') || l.includes('Error') || l.includes('at '))
  if (hit.length) {
    console.log('\\n--- host 日志（最近）---')
    for (const l of lg.slice(-18)) console.log('  ' + l)
  }
} catch { /* ignore */ }

fs.rmSync(dir, { recursive: true, force: true })
process.exit(0)"""
assert old in s
s = s.replace(old, new, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('probe logs to file')
