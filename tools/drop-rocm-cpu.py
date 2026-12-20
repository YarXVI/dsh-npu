import io, re

# ---------- 1) runtimes：删掉 ROCm 和 CPU ----------
p = 'D:/工作区/dsh-npu/lib/runtimes.mjs'
s = io.open(p, encoding='utf-8').read()

start = s.index("  'llamacpp-rocm': {")
end = s.index("}\n\nexport function extrasDir")
s = s[:start] + s[end:]

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('runtimes: rocm/cpu removed')

# ---------- 2) policy：链子只留 FLM / CUDA(外挂) / Vulkan ----------
p2 = 'D:/工作区/dsh-npu/lib/policy.mjs'
t = io.open(p2, encoding='utf-8').read()

# 删掉 BACKENDS 里的 rocm 和 cpu
for key in ['llamacpp-rocm', 'llamacpp-cpu']:
    m = re.search(r"  '%s': \{.*?\n  \},\n" % re.escape(key), t, re.S)
    assert m, 'missing ' + key
    t = t[:m.start()] + t[m.end():]

old_plan = t[t.index('  const npu = npus.find'):t.index('  return plan\n}')]
new_plan = """  const npu = npus.find((n) => n.vendor) || null
  const realGpus = gpus.filter((g) => !g.virtual && g.vendor)
  const rank = { nvidia: 0, amd: 1, intel: 2, qualcomm: 3 }
  const gpu = realGpus.slice().sort((a, b) => (rank[a.vendor] ?? 9) - (rank[b.vendor] ?? 9))[0] || null

  // 1) AMD NPU：走原生 FLM（模型是 FLM 自己的目录，跟 mods 互不影响）
  if (npu && npu.vendor === 'amd') {
    push('flm', '检测到 AMD NPU，用原生 NPU 运行时')
  }

  // 2) NVIDIA 显卡：CUDA 优先（包由用户自己放，插件不下载）
  if (gpu && gpu.vendor === 'nvidia') {
    push('llamacpp-cuda', `检测到 NVIDIA 显卡：${gpu.name}（CUDA 包需自备）`)
  }

  // 3) Vulkan 兜底：AMD / Intel / NVIDIA 通吃，也是插件唯一随包下载的运行时
  push('llamacpp-vulkan', gpu
    ? (gpu.vendor === 'intel' ? 'Intel 显卡走 Vulkan' : '通用回退，AMD/NVIDIA 都能跑')
    : '没认出显卡型号，先试 Vulkan')

"""
t = t.replace(old_plan, new_plan, 1)

# 去掉 CPU 兜底那一行
t = t.replace("  // 4) 最后的 CPU 兜底\n  push('llamacpp-cpu', '前几项都起不来时退回 CPU')\n\n", "")

io.open(p2, 'w', encoding='utf-8', newline='\n').write(t)
print('policy: chain = flm? -> cuda? -> vulkan')
