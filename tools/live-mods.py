import io

p = 'D:/工作区/dsh-npu/tools/live-fallback.mjs'
s = io.open(p, encoding='utf-8').read()

old = """const MODEL = process.env.LIVE_MODEL || path.join(ROOT, 'models', 'Qwen2.5-1.5B-Instruct-Q4_K_M.gguf')"""
new = """const MODS = path.join(ROOT, 'mods')"""
assert old in s
s = s.replace(old, new, 1)

old2 = """import { pickBackend } from '../lib/select.mjs'"""
new2 = """import { pickBackend } from '../lib/select.mjs'
import { scanMods, findModel } from '../lib/mods.mjs'"""
assert old2 in s
s = s.replace(old2, new2, 1)

old3 = """  const plan = planBackends(hw)
  say('后端链:', describePlan(plan))"""
new3 = """  // 模型：不预装，全部来自用户放进去的 mods 目录
  const models = scanMods(MODS)
  say(`mods 目录: ${MODS}  找到 ${models.length} 个模型`)
  for (const m of models) {
    say(`  - ${m.file}  ${m.sizeMB} MB${m.quant ? '  ' + m.quant : ''}${m.params ? '  ' + m.params : ''}`)
  }
  const want = process.env.LIVE_MODEL
  const picked = want ? findModel(models, want) : models[0]
  if (!picked) {
    say('✗ mods 里没有可用的 .gguf，请先放一个进去')
    process.exit(2)
  }
  const MODEL = picked.path
  say('选用模型:', picked.file)

  const plan = planBackends(hw)
  say('后端链:', describePlan(plan))"""
assert old3 in s
s = s.replace(old3, new3, 1)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('live-fallback uses mods')
