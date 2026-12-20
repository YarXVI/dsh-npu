import io

p = 'D:/工作区/dsh-npu/docs/backend-expansion.md'
s = io.open(p, encoding='utf-8').read()

anchor = '## 六、现实约束（先摆出来）'
block = '''## 五之二、真机实测（2026-10-25，本机）

硬件：AMD Radeon 8060S（核显）+ AMD XDNA2 NPU，C: 剩 14.4 GB / D: 剩 21 GB。

### 运行时下载

| 包 | 体积 | 耗时 | 结果 |
|---|---|---|---|
| llama.cpp Vulkan | 35.3 MB | 22 s（插件内下载） | ✔ sha256 校验通过，解压可用 |
| llama.cpp ROCm | 252 MB | 230 s | ✔ 下来了，但**没有可用设备** |

### 后端实际表现

| 后端 | `--list-devices` | 服务 | 真实加速 |
|---|---|---|---|
| llama.cpp Vulkan | `Vulkan0: AMD Radeon 8060S (16459 MiB)` | ✔ 1.6 s 就绪 | ✔ 真 GPU |
| llama.cpp ROCm | `(none)` | ✔ 能启动、能回答 | **✗ 悄悄跑在 CPU 上** |
| FLM（已有 NPU 实例） | — | ✔ | ✔ NPU |

**这是本次最重要的发现**：ROCm 构建在没有 ROCm 设备的机器上不会报错，
它会静默降级到 CPU，`/health` 照样 200。只看健康探测会把 252 MB 白下、还拿不到加速。
所以选型必须**先跑 `--list-devices`**，设备列表为空就跳过（`lib/select.mjs` 已实现并有测试）。

### 回退链实测

```
探测 → 1. FLM（跳过：本机已装，非内置）→ 2. ROCm（跳过：无可用设备）→ 3. Vulkan ✔
[1.7s] ✓ 选中 llama.cpp · Vulkan，设备 Vulkan0 AMD Radeon 8060S
[3.3s] 服务就绪
[3.4s] 首字 44 ms，总耗时 262 ms
```

### 翻译质量对照（同一句话）

原文：`Uploaded: 13 hours, 14 minutes ago (2026-10-24 00:40:33). Please try again in 30 seconds.`

| 模型 | 译文 | 日期 | 30 秒 | 13 小时 |
|---|---|---|---|---|
| FLM `hy-mt2-flash:1.8b`（1631 ms） | 上传时间：14小时14分钟前（2026-10-24 00:40:33）。请30秒后再次尝试。 | ✔ | ✔ | ✗（13→14） |
| llama.cpp `Qwen2.5-1.5B-Q4_K_M`（262 ms） | 上传：2026-10-24 00:40:33（2小时前14分钟）。请30秒后重试。 | ✔ | ✔ | ✗（13→2） |

两个小模型都算不对相对时间；hy-mt2 更接近（14 vs 13），Qwen2.5-1.5B 差得远。
**结论：通用小模型不能替代专职翻译模型**，hy-mt2 继续做翻译主力，
llama.cpp 这条线适合"通用问答/整理"和"没有 NPU 的机器"。

### 模型下载的坑

`-hf`（llama.cpp 内置下载）在**国内连不上 huggingface.co**（超时）。
`hf-mirror.com` 通（HTTP 200）。所以模型供给必须由插件自己走镜像下载，
再把本地路径用 `-m` 传给 llama-server，不能依赖 `-hf`。

'''

s = s.replace(anchor, block + anchor, 1)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('live results appended')
