import io

p = 'D:/工作区/dsh-npu/docs/backend-expansion.md'
s = io.open(p, encoding='utf-8').read()

anchor = '## 六、现实约束（先摆出来）'
block = '''## 五之三、最终决定（2026-10-25）

三条约束定下来了，代码已按这个改：

### 1. CUDA 不进插件，改外挂

CUDA 包 260 MB + cudart 373 MB，为了少数机器把插件撑到 600 MB+ 不划算。

- `RUNTIMES['llamacpp-cuda']` 标成 `external: true`，`sizeMB: 0`，**不下载**
- 用户有 N 卡就自己下一个 CUDA 版，解压到 `<数据根>/extras/llamacpp-cuda/`
- 插件探测到就用，探测不到就跳过并提示放哪（`select.mjs` 已有测试）
- 策略链里 CUDA 仍在（NVIDIA 机器上排在 Vulkan 前面），只是"要不要用"取决于用户放没放

插件自带体积：Vulkan 35 MB + ROCm 252 MB + CPU 23 MB ≈ **310 MB**（可只装需要的）。

### 2. 模型不预装，用户放进 mods

```
<数据根>/mods/*.gguf
```

- `lib/mods.mjs` 扫描（支持子目录、跳过 `mmproj-*` 视觉投影文件）
- 从文件名解析量化（Q4_K_M / Q8_0 / IQ4_XS…）、参数量（1.5B / 7B）、家族（qwen/gemma…）
- 面板按文件名列表让用户选，`findModel()` 支持精确/去扩展名/模糊三种匹配

### 3. 下载只走镜像

`lib/mirrors.mjs`：

| 源 | 地址 |
|---|---|
| hf-mirror | `https://hf-mirror.com/<owner>/<repo>/resolve/main/<file>` |
| 魔搭 ModelScope | `https://modelscope.cn/models/<owner>/<repo>/resolve/master/<file>` |

- `isDirectHuggingFace()` 用于拒绝直连
- `normalizeSource()` 把用户粘进来的 HF 直链自动改写成镜像
- 有测试断言「镜像常量里不含 huggingface.co」

实测：`huggingface.co` 超时，`hf-mirror.com` HTTP 200。

'''

s = s.replace(anchor, block + anchor, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('doc updated with final decisions')
