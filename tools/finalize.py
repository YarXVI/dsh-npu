import io, json

# 版本
p = 'D:/工作区/dsh-npu/package.json'
j = json.load(io.open(p, encoding='utf-8'))
j['version'] = '0.5.0'
io.open(p, 'w', encoding='utf-8', newline='\n').write(json.dumps(j, ensure_ascii=False, indent=2) + '\n')
print('version', j['version'])

# README
r = 'D:/工作区/dsh-npu/README.md'
s = io.open(r, encoding='utf-8').read()

anchor = '## 对外暴露：只给本机，还是整个局域网'
assert anchor in s

block = '''## 后端：FLM / llama.cpp（Vulkan）/ CUDA（自备）

插件会**自己扫硬件、自己排优先级**，不需要你选：

```
有 AMD NPU          → FLM（原生 NPU）
有 NVIDIA 显卡       → CUDA（需自备，见下）→ Vulkan
有 AMD / Intel 显卡  → Vulkan
```

| 后端 | 谁提供 | 体积 | 说明 |
|---|---|---|---|
| FLM | 你自己装（`flm.exe`） | — | AMD NPU 原生，翻译质量最好 |
| llama.cpp Vulkan | **插件自动下载** | 35 MB | AMD / Intel / NVIDIA 通吃，唯一随包下载的 |
| llama.cpp CUDA | **你自己放** | 不占插件 | N 卡用户想更快就自己下 |
| ~~ROCm / CPU~~ | 已移除 | — | ROCm 在没设备的机器上会**静默跑 CPU**，不可靠 |

### CUDA 要自己装

CUDA 包 260 MB + cudart 373 MB，为了少数机器把插件撑到 600 MB+ 不划算。要用的话：

1. 去 [llama.cpp releases](https://github.com/ggml-org/llama.cpp/releases) 下载
   `llama-<build>-bin-win-cuda-12.4-x64.zip` 和同版本的 `cudart-llama-bin-win-cuda-12.4-x64.zip`
2. 两个包都解压到 `<数据根>/extras/llamacpp-cuda/`
3. 面板点「重新探测」，它就排到 Vulkan 前面

没放也没关系，会自动跳过并提示。

### 模型：不预装，自己放进 mods

```
<数据根>/mods/*.gguf
```

面板会扫描这个目录（含子目录），按文件名列出让你选；文件名里的量化（`Q4_K_M`）
和参数量（`1.5B`）会被解析出来显示。`mmproj-*` 会被自动忽略（那是视觉投影文件）。

也可以直接在面板里填 `owner/repo` + 文件名，让它从镜像下载：

| 源 | 地址 |
|---|---|
| hf-mirror | `https://hf-mirror.com/<owner>/<repo>/resolve/main/<file>` |
| 魔搭 | `https://modelscope.cn/models/<owner>/<repo>/resolve/master/<file>` |

**不会直连 huggingface.co** —— 实测国内超时，代码里有断言禁止写回去。

'''

s = s.replace(anchor, block + anchor, 1)
io.open(r, 'w', encoding='utf-8', newline='\n').write(s)
print('README updated')
