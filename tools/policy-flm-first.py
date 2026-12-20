import io

p = 'D:/工作区/dsh-npu/lib/policy.mjs'
s = io.open(p, encoding='utf-8').read()

# 恢复 rocm 条目（附加包）
if "'llamacpp-rocm'" not in s:
    old = "  'llamacpp-vulkan': {"
    new = """  'llamacpp-rocm': {
    id: 'llamacpp-rocm',
    label: 'llama.cpp · ROCm',
    runtime: 'llamacpp-rocm',
    hardware: 'gpu-amd',
  },
  'llamacpp-vulkan': {"""
    assert old in s
    s = s.replace(old, new, 1)

# 链子：FLM 永远第一（默认框架），然后按厂商选附加包，Vulkan 兜底
start = s.index('  // 1) AMD NPU')
end = s.index('  return plan\n}')
new_plan = """  // 1) FLM 是默认框架：永远排第一，装了 flm.exe 就用它
  push('flm', '默认框架，优先级最高（需要本机装有 flm.exe）')

  // 2) 按显卡厂商排附加包
  if (gpu && gpu.vendor === 'nvidia') push('llamacpp-cuda', `NVIDIA 显卡：${gpu.name}`)
  else if (gpu && gpu.vendor === 'amd') push('llamacpp-rocm', `AMD 显卡：${gpu.name}`)

  // 3) Vulkan 兜底：前面失败或没装附加包时用它
  push('llamacpp-vulkan', gpu ? '通用兜底，AMD / Intel / NVIDIA 都能跑' : '没认出显卡，先试 Vulkan')

"""
s = s[:start] + new_plan + s[end:]
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('policy: flm first, vendor addon, vulkan fallback')
