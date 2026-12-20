import io

p = 'D:/工作区/dsh-npu/docs/backend-expansion.md'
s = io.open(p, encoding='utf-8').read()

old = s[s.index('## 四、三档难度'):s.index('## 六、来源')]

new = '''## 四、方案调整：不依赖外部安装，全部由插件自己拉

原方案里 "P0 接外部 Ollama" 这条路放弃 —— 改成**插件自带运行时**。
前提条件我逐条验证过了：

### 已验证的三个前提

**1. Job Object 能连带杀死孙子进程**（`test/jobtree.test.mjs`）

Intel NPU 要用 `cmd /c "setupvars.bat && ovms.exe ..."` 启动，job 里先进去的是 cmd，
真正长跑的是它的子进程。实测：

```
✔ Job Object 连带杀死孙子进程（cmd → ping 场景，等价于 cmd → ovms）  (3.3s)
```

DSH 一退出，整棵进程树连根拔掉，**不会留孤儿**。这条是"所有进程都在 DSH 下面"的技术保证。

**2. 后端二进制能自动下载**（HTTP 200）

| 来源 | 可达 |
|---|---|
| `api.github.com` llama.cpp releases | ✔ 200 |
| `storage.openvinotoolkit.org` OVMS 包 | ✔ 200 |

**3. 接管外部服务的能力已经在**（`test/attach.test.mjs`，虽然不再是主路线，但保留作为调试手段）

### 真正的"同进程"不可行

llama.cpp / OVMS / FLM 都是独立二进制，没有 Node 绑定能把它们塞进 DSH 主线程。
唯一"同进程"的路子是 onnxruntime-node，但拿不到 Intel NPU 的 EP（Foundry Local 的
Intel OpenVINO EP 是 GPU only），而且性能更差。

**子进程 + Job Object 是等价方案**：进程树挂在 DSH 下面，DSH 退出即全清。
差别只是 `tasklist` 里能多看到一个进程名——用 `--quiet` 和 `windowsHide` 已经尽量低调。

---

## 五、修正后的路线

### P1 · 运行时管理器 + 后端描述符（2~3 天）

插件自己下载、校验、解压、管理各后端的二进制：

```
%LOCALAPPDATA%\\dsh-npu\\runtimes\\        ← 安装根目录（可在面板里改到别的盘）
├─ llamacpp-b7xxx-vulkan\\  llama-server.exe + DLL
├─ ovms-2026.4.1\\         ovms.exe + setupvars.bat
└─ manifest.json           版本 / sha256 / 解压布局 / 就绪探测
```

配套的后端描述符（现在散在各处的硬编码收进来）：

```js
{
  id, label,
  download: { url, sha256, sizeMB, layout },
  exe: 'llama-server.exe',
  buildArgs(slot),        // FLM: serve {model} --port {port}
                          // llama.cpp: -m {model} --port {port} -c {ctx} -ngl all
  embedArgs(slot),        // FLM: --embed 1 / llama.cpp: 需要独立进程
  env(cfg),               // OVMS: PATH 指向自带 DLL
  readyPath,              // llama.cpp 用 /health 最准
  listModels(cfg)         // FLM: flm list -j；其它: 问上游 /v1/models
}
```

### P2 · llama.cpp profile（2 天）

- Windows 官方预编译：Vulkan x64 约 32 MB，CUDA 版另需 cudart 约 373 MB
- 按显卡厂商选构建：NVIDIA→CUDA、AMD/Intel→Vulkan
- 模型：`-hf user/model` 由子进程自己下载；也可让用户放 gguf 路径
- 嵌入模型要**第二个进程**（`--embeddings` 是"只做嵌入"模式），`alsoServes` 语义要改

### P3 · OVMS profile / Intel NPU（3~5 天 + 真机联调）

- 下载 `ovms_windows_2026.4.1_python_on.zip`（约 133 MB，必须 python_on 版，
  C++ 版会丢弃 system prompt）
- 启动用 `cmd /c "setupvars.bat && ovms.exe --rest_port {port} --config_path {cfg}"`，
  Job Object 已验证能连带清理
- 模型：`ovms.exe --pull --source_model OpenVINO/Qwen3-8B-int4-cw-ov`
  直接从 HF 拉已转好的 INT4 IR，**不需要本地 optimum-cli**
- 要处理：`/v3/chat/completions` 路径、1024+128 的默认窗口、无 prefix caching、
  流式不返回 usage、NPU 上并发是串行的

---

## 六、现实约束（先摆出来）

| 项 | 现状 |
|---|---|
| 磁盘 | C: 剩 **14.4 GB**，D: 剩 21 GB。模型缓存已占 7.8 GB |
| 后端包体积 | llama.cpp Vulkan ~32 MB；CUDA +373 MB；OVMS ~133 MB |
| 模型体积 | GGUF 1~2 GB / 3B；OVMS INT4 8B 约 4.5~5.5 GB；FLM 已装 3 个 |
| 网络 | GitHub 与 OpenVINO 存储都可达，但下载 100MB+ 需要时间，要支持断点/失败重试 |

→ 安装根目录**必须可配置**，默认别放 C:。

---

## 七、建议路线

| 阶段 | 内容 | 覆盖 | 风险 |
|---|---|---|---|
| **P1** | 运行时管理器 + 后端描述符 | 基础设施 | 中（下载/校验/解压要写扎实） |
| **P2** | llama.cpp profile | NVIDIA / AMD / Intel 的 GPU | 中 |
| **P3** | OVMS profile | Intel NPU | 高（要真机） |

外部端点（`reusePort`）保留，但只作为**调试和应急**入口，不是产品路线。

'''

s = s.replace(old, new)
s = s.replace('## 六、来源', '## 八、来源')
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('doc updated')
