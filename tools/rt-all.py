import io

p = 'D:/工作区/dsh-npu/lib/runtimes.mjs'
s = io.open(p, encoding='utf-8').read()

start = s.index("  'llamacpp-cuda': {")
end = s.index("}\n\n/**\n * @param {string} id 运行时 id")

new = """  'llamacpp-vulkan': {
    id: 'llamacpp-vulkan',
    kind: 'llamacpp',
    label: 'llama.cpp · Vulkan',
    note: 'AMD / Intel / NVIDIA 通吃，装它最稳',
    file: `llama-${LLAMACPP_BUILD}-bin-win-vulkan-x64.zip`,
    sizeMB: 35,
    sha256: '34a0366b9d9d22d09a58dd2958570f2549568067f3f15de771fc1909e888dd80',
    exe: 'llama-server.exe',
    needs: [],
  },
  'llamacpp-cuda': {
    id: 'llamacpp-cuda',
    kind: 'llamacpp',
    label: 'llama.cpp · CUDA 12.4',
    note: 'NVIDIA 显卡专用，还要额外下 cudart 包',
    file: `llama-${LLAMACPP_BUILD}-bin-win-cuda-12.4-x64.zip`,
    sizeMB: 260,
    sha256: '',
    exe: 'llama-server.exe',
    needs: [`cudart-llama-bin-win-cuda-12.4-x64.zip`],
    sizeNote: '合计约 630 MB',
  },
  'llamacpp-rocm': {
    id: 'llamacpp-rocm',
    kind: 'llamacpp',
    label: 'llama.cpp · ROCm 10.0',
    note: 'AMD 显卡（独显支持较好，核显常常识别不到）',
    file: `llama-${LLAMACPP_BUILD}-bin-win-rocm-10.0-x64.zip`,
    sizeMB: 252,
    sha256: '',
    exe: 'llama-server.exe',
    needs: [],
  },
"""

s = s[:start] + new + s[end:]
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('runtimes: vulkan/cuda/rocm all downloadable')
