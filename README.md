<div align="center">

<img src="icon.svg" alt="燧心 · Hearthcore" width="84" />

# 燧心 · Hearthcore（`dsh-npu`）

**DeepSeek Harness 的全模态本机推理插件**

将 AMD NPU、多厂商 GPU（CUDA / Vulkan / ROCm / SYCL）、稀疏 MoE 引擎与全模态工坊收拢进一个插件、一个面板、一个 OpenAI 兼容端口。<br />
默认随 DSH 按需点火、用完熄火、**退出零残留进程**；无云、无遥测、无第三方窗口、无链式启动器。

[![Version](https://img.shields.io/badge/version-0.1.0-0ea5e9?style=flat-square)](https://github.com/YarXVI/dsh-npu/releases/tag/v0.1.0)
[![License](https://img.shields.io/badge/license-MITDS--1.0-10b981?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Node%20%E2%89%A5%2020-334155?style=flat-square)](#环境要求)
[![OpenAI Compatible](https://img.shields.io/badge/API-OpenAI%20Compatible-6366f1?style=flat-square)](#http-接口与-agent-工具)
[![Demo Video](https://img.shields.io/badge/video-5%20min%20UI%20Intro-f59e0b?style=flat-square)](https://github.com/YarXVI/dsh-npu/releases/download/v0.1.0/dsh-npu-0.1.0-product-intro_16x9_subbed.mp4)

[快速安装](#快速安装) · [支持引擎](#支持引擎与多模态矩阵) · [架构总览](#架构总览) · [核心特性](#核心特性) · [安全设计](#安全设计) · [进阶指南](#进阶指南) · [变更记录](CHANGELOG.md)

</div>

> 🎬 **5 分钟产品介绍（v0.1.0，真实 `client.js` UI 渲染 · 全中文配音）**：[观看 / 下载带字幕 MP4](https://github.com/YarXVI/dsh-npu/releases/download/v0.1.0/dsh-npu-0.1.0-product-intro_16x9_subbed.mp4) · [发布页与校验和](https://github.com/YarXVI/dsh-npu/releases/tag/v0.1.0) · [讲解脚本与分镜](https://github.com/YarXVI/dsh-npu/releases/download/v0.1.0/dsh-npu-0.1.0-product-intro-script.md)

---

## 为什么做「燧心」

| 本地推理常见痛点 | 燧心的做法 |
| :--- | :--- |
| **进程孤儿**：启动器退出后推理进程仍占满显存与端口 | 全引擎挂入 **Windows Job Object（kill-on-close）**，退出或崩溃由内核连带终止整棵子树 |
| **多窗口割裂**：NPU / GPU / 生图 / 语音各开一套 UI 和端口 | **单插件五大页签**（概览 / 模型 / 工坊 / 设置 / 诊断），统一对外 `:47300` OpenAI 兼容入口 |
| **显存/内存爆满互踩**：大模型占满后仍强拉其他模型导致 OOM 死机 | 框架无关的 **显存/内存饱和启动拦截**（`lib/resource-guard.mjs`），触顶直接拒绝拉起（HTTP 507） |
| **手调参数玄学**：`n-cpu-moe`、`batch`、KV 量化、内存预算难对齐 | **原生自举荐 + 去重实测调优**：llama.cpp 接入 `llama-fit-params` 与 `--moe-cache-fit`，Strata 接入 `--tune` 与家族冲突过滤 |
| **黑盒配置与安全隐患**：任意路径下载、默认 `0.0.0.0` 暴露 | **默认仅本机回环**、CSRF + `base-rev` 乐观锁、破坏性操作二次确认、SSRF/UNC/SHA-256 强制校验 |

---

## 支持引擎与多模态矩阵

| 引擎 / 运行时 | 目标硬件 | 典型用途 | 核心能力 |
| :--- | :--- | :--- | :--- |
| **FastFlowLM (FLM)** | AMD XDNA2 NPU | 超低功耗常驻小对话、翻译、Embedding | 一键安装官方最新版，便携运行，零 GPU 显存占用 |
| **llama.cpp（Vulkan / ROCm / CUDA）** | AMD / Intel / NVIDIA | 通用对话、视觉 OCR、翻译、向量检索 | Router 单进程多模型承载、自动挂载 `mmproj`/MTP、原生 `llama-fit-params` 与 `--moe-cache-fit` |
| **Strata（CUDA / HIP / SYCL）** | NVIDIA / AMD / Intel | 稀疏 MoE 大模型（如 Qwen4-35B-A3B、Ling、Hy4 等） | 专家热缓存 + 冷专家 offload + 投机解码，家族参数自动过滤，Control/Engine 分离版本探测 |
| **AMD OGA 混合（`amd-hybrid`）** | Ryzen AI NPU + iGPU | 同一个 hybrid ONNX 模型包硬件协同 | NPU prefill + iGPU decode；提供一键部署脚本（SDK 与模型包需按指引准备） |
| **stable-diffusion.cpp** | GPU / CPU | 文生图 / 图生图 / 视频生成 | 实时步数进度，统一受资源租约与饱和守卫调度 |
| **ONNX TTS / SenseVoice ASR** | DirectML / CUDA / CPU | 语音合成、声音克隆、语音转写 | `/v1/audio/speech`、`/v1/audio/transcriptions`，非 WAV 自动经 `ffmpeg` 转码（22 MB 上限保护） |

> 注：插件本身**不包含**模型权重与第三方运行时；均可在面板「模型 → 模型库与下载 / 推理引擎与更新」中按需下载或指定本地路径。

---

## 架构总览

```mermaid
flowchart LR
  subgraph Client["调用端"]
    DSH["DeepSeek Harness\n(npu-local provider & Agent Tools)"]
    API["OpenAI 兼容客户端\n(:47300 /v1/*)"]
    MCP["MCP 客户端\n(mcp-server.mjs)"]
    UI["同源管理面板\n(/plugins/dsh-npu/panel)"]
  end

  subgraph Core["dsh-npu 控制面与调度层"]
    Proxy["统一代理与鉴权\n(request-policy / CSRF / Bearer)"]
    Guard["资源饱和启动守卫\n(lib/resource-guard.mjs)"]
    Lease["分层租约调度池\n(lib/resource-lease.mjs)"]
    Sup["NpuSupervisor\n(Windows Job Object)"]
  end

  subgraph Engines["托管引擎子树（kill-on-close）"]
    FLM["FLM\n(AMD NPU)"]
    LL["llama.cpp\n(Vulkan / ROCm / CUDA)"]
    ST["Strata\n(CUDA / HIP / SYCL)"]
    OGA["AMD OGA\n(NPU + iGPU)"]
    MM["sd-cpp / ONNX TTS / ASR"]
  end

  DSH --> Proxy
  API --> Proxy
  MCP --> Proxy
  UI --> Proxy
  Proxy --> Guard --> Lease --> Sup
  Sup --> FLM
  Sup --> LL
  Sup --> ST
  Sup --> OGA
  Sup --> MM
```

---

## 核心特性

### 1. 通用显存 / 内存饱和拦截与分层运行池
- **框架无关保护**：无论当前占满资源的是 Strata、llama.cpp 还是外部程序，`lib/resource-guard.mjs` 都会在启动任何新框架/新模型前实时采样显存与系统内存；触顶即返回 HTTP `507`，防止双引擎互踩导致 OOM 或桌面卡死。
- **统一分层运行池**：按当前计算基底（CUDA / Vulkan / ROCm / SYCL / NPU）与已选显卡自动过滤；支持按槽位设置「常驻 ON/OFF」与空闲自动回收（`idleSec`）。

### 2. 双框架原生自动调优与冲突参数隐藏
- **llama.cpp（GGUF）**：
  - 优先调用原生 **`llama-fit-params`** 毫秒级规划起点并输出逐设备显存估算（含 `mmproj`/MTP GPU 预留扣减）。
  - 支持新版 **`--moe-cache-fit`** 与 **`--moe-cache-host-mib`** 全链路配置与调优。
  - 压测阶段显式传 `--fit off` 避免暗改参数；采用**相对归一化评分**（修正小模型下 prefill 反向主导的问题）、**候选签名去重缓存**与**纯 GPU 稠密模型跳过 CPU `threads` 噪声扫描**；拦截 `embed` 槽位并清理写回时残留的孤立 MTP/MoE 键。
- **Strata（稀疏 MoE）**：
  - 接入原生 `--tune` 预校准，支持 Qwen4 真实内存控制参数（`ram-keep-gib`、`conversation-cache-mib`、`kv-mode`、`vram-reserve-mib`、`prefill-batch`、`ple-io`、`prefill-cpu-share`、`kv-quant: q4_0/fp8`、`effort: off/xhigh`、`draft-vocab`）并兼容换算遗留 `ram-budget-gib`。
  - **模型家族冲突参数自动隐藏**：Qwen4 / Ling / Hy4 与 llama.cpp 稠密/嵌入槽位自动隐藏不适用的参数；回填寻优结果后**绿色高亮变更项**、显示摘要跳转条、字段原值徽标与内存/显存影响标签。
- **更新与寻优互斥**：Strata 更新期间拒绝并发启动 Strata 自动寻优（反之亦然，HTTP 409），避免触发退出码 `7` 半更新；`probeStrata` 同时检测 Control 与 Engine 组件版本，若 Engine 落后则直接显示「更新引擎到 X」并在失败时提供「重试更新」。

### 3. PRTS 工业化五大页签工作台
- **01 概览**：单一主动作按钮、OpenAI Base URL 一键复制、中文用途槽位状态与实时 prefill / decode `tok/s` 遥测。
- **02 模型**：已配置模型调用表、ModelScope（魔搭）+ hf-mirror 双镜像检索下载（自动补全量化关键词、`master → main` 回退、多线程暂停与跨重启断点续传、Strata `tokenizer/` 与 ONNX `.onnx.data` 配套保留）、以及统一运行时更新中心。
- **03 工坊**：串联剧本分镜、文生图 / 生视频、ONNX TTS 配音克隆、SenseVoice ASR 转写与 FFmpeg 成片合成，支持项目磁盘统计与一键清理。
- **04 设置**：服务接入、多显卡设备绑定、运行环境与开机自启动分区，支持脏键增量保存。
- **05 诊断**：逐项健康自检（Job Object / 端口 / 安全 / GPU 落点 / 运行时）、bootLog 折叠查看与故障诊断建议。
- **原生主题融合**：100% 派生自宿主 `--dsw-*` CSS token 与 `color-mix()`，零裸色，随 DSH 深浅色自动切换。

### 4. 全模态 API、Agent 工具与可选开机自启动
- **OpenAI 兼容端点**：`/v1/chat/completions`、`/v1/completions`、`/v1/embeddings`、`/v1/models`（含能力与任务元数据）、`/v1/audio/speech`、`/v1/audio/transcriptions`、`/v1/images/generations`、`/v1/videos/generations`。
- **内置 Agent 工具**（`role + task` 契约，冷启动返回 `warming` 不阻塞）：`npu_roles`、`npu_run`、`npu_vision` 等，并附带 `mcp-server.mjs`。
- **可选开机自启动（默认关闭）**：需连续两次确认并校验一次性 `boot/arm` token，仅写入当前用户 `HKCU\...\Run\DshNpuBoot`（无需管理员权限），由 `lib/boot-daemon.mjs` 独立持有 Job Object 托管服务；DSH 退出不中断，关闭后下次登录失效。

---

## 环境要求

- **操作系统**：Windows 10 / 11（Job Object 零残留特性依赖 Windows 内核与可选依赖 `koffi`）。
- **Node.js**：`>= 20`。
- **硬件与运行时**（按需）：
  - AMD NPU：FastFlowLM（面板支持一键安装最新版）。
  - GPU：llama.cpp（Vulkan / ROCm / CUDA，面板按需下载）或 Strata（CUDA / HIP / SYCL）。
  - 可选：`koffi`（DSH 自带时优先复用；缺失时其余功能正常但面板会标注 Job Object 不可用）。

---

## 快速安装

发布包为**干净运行包**，不含测试、开发脚本、截图、日志、个人配置或模型权重。

| 方式 | 操作 |
| :--- | :--- |
| **发布包 `.zip`（推荐）** | 下载 [`dsh-npu-0.1.0.zip`](https://github.com/YarXVI/dsh-npu/releases/tag/v0.1.0) 解压至固定目录，在 DSH 插件页本地安装或执行 `dsh plugin add link:<解压目录>` |
| **npm 包 `.tgz`** | 下载 [`dsh-npu-0.1.0.tgz`](https://github.com/YarXVI/dsh-npu/releases/tag/v0.1.0)，执行 `dsh plugin add <tgz 绝对路径>` |
| **插件市场索引** | 在 DSH 插件发现中添加索引源：`https://yarxvi.github.io/dsh-npu/market/index.json` |
| **Git 源码（锁定提交）** | `dsh plugin add git+https://github.com/YarXVI/dsh-npu.git#<commit>` |

### 5 步快速上手

1. 安装并启用 **「燧心 · 本地推理」**，在 DSH 侧栏打开面板。
2. 前往 **「设置 → 运行环境」** 配置数据目录 `dataRoot`（模型、运行时与缓存统一存放于此）。
3. 前往 **「模型 → 推理引擎与更新」** 按本机硬件安装 FLM / llama.cpp / Strata / SD / TTS 运行时。
4. 前往 **「模型 → 模型库与下载」** 搜索并下载模型（或将已有模型放入 `<dataRoot>/mods/`）。
5. 回到 **「概览」** 点击 **「启动推理」**，复制 OpenAI Base URL 或直接在 DSH 中选择 `npu-local` 模型对话。

---

## 安全设计

| 安全面向 | 默认策略 | 说明 |
| :--- | :--- | :--- |
| **网络监听** | 仅本机（`127.0.0.1`） | 仅在面板显式开启「局域网访问」时绑定自动探测的本机 IPv4 |
| **API 鉴权** | 局域网默认强制 `Bearer Token` | Token 强度要求 ≥ 16 字符；可选「局域网免 Token（仅推理）」放行 `/v1/*`，但控制面仍严格受保护 |
| **面板写操作** | 同源 + CSRF + `base-rev` | 校验 `Host` / `Origin` / `Sec-Fetch-Site` 与 `x-dsh-npu-csrf`；配置保存带 `x-dsh-npu-base-rev`，冲突返回 `409` |
| **高危操作** | 二次确认 | 删除模型/运行时、迁移 FLM、全部熄火、重置参数、检查更新等缺少 `confirm: true` 返回 `428` |
| **下载与解压** | 仅 `https` 公网 + SHA-256 | 拦截私网/回环/UNC 路径与 zip-slip；上游未提供 `sha256` 的运行时更新包拒绝安装 |
| **进程回收** | Windows Job Object | 子进程及孙进程随宿主（或 boot-daemon）关闭由内核连带清理 |

> 安全漏洞请勿在公开 Issue 中贴出可利用细节，请通过仓库 Security 页面私下联系维护者。

---

## 进阶指南

<details>
<summary><b>1. 模型目录（<code>mods/</code>）组织规则</b></summary>

采用 **「一个文件夹 = 一个模型」** 的布局：

```text
<dataRoot>/mods/
  Your-Model-GGUF/
    Your-Model.Q4_K_M.gguf         # 主模型（体积最大的非投影 GGUF）
    Your-Model.mmproj-f16.gguf     # 视觉投影（任意位置含 mmproj，自动挂载）
    mtp-Your-Model.gguf            # MTP 草稿模型（自动挂载并计入显存预算）
  Your-Strata-Model/               # Strata 套件（保留 tokenizer/ 与附属表文件）
```

- 散装放在 `mods/` 根目录的 `*.gguf` 仍兼容扫描，但散装 `mmproj` 不会误入模型列表。
- 修改启动期参数（如 `mmproj`、`ctx-size`、`n-gpu-layers`）后保存会自动比对签名并按需重启 Router 槽位。

</details>

<details>
<summary><b>2. 多显卡（AMD + NVIDIA 同机）绑定与核验</b></summary>

- 在 **「设置 → 显卡与设备」** 中可按后端分别绑定显卡：
  - `llamacpp-vulkan` / `llamacpp-rocm` / `llamacpp-cuda` 使用后端设备号（如 `Vulkan0`、`CUDA0`），对应环境变量 `GGML_VK_VISIBLE_DEVICES` / `HIP_VISIBLE_DEVICES` / `CUDA_VISIBLE_DEVICES`。
  - `strata-*` 使用物理卡序号（如 `0`、`1`），对应 `--gpu <n>`。
- 启动后槽位卡片会显示实际落卡设备号；若发生绑定不一致或静默回退 CPU，诊断页会直接标红提示。
- 单次推理仅占用一张卡（跨厂商无法切分同一个模型）。

</details>

<details>
<summary><b>3. AMD OGA 混合（NPU prefill + iGPU decode）部署</b></summary>

在面板选择 **「AMD 混合 · ONNX Runtime GenAI」** 后可点 **「一键部署 OGA 环境」**，或运行同引擎命令行脚本：

```powershell
node scripts/oga-deploy.mjs                 # 仅检测，不写盘
node scripts/oga-deploy.mjs --apply --write-config
node scripts/oga-deploy.mjs --apply --wheel "<oga_wheel.whl>" --sdk "<RyzenAI_SDK>" --model "<hybrid_model_dir>"
```

- 自动完成：定位/按需安装 Python 3.12（校验 Authenticode）、创建隔离 `venv`、安装 AMD OGA wheel、依赖自检（`--check`）与配置回填。
- **AMD Ryzen AI SDK** 与 **hybrid ONNX 模型包** 需按提示手工准备，进度面板会明确列出缺失步骤。

</details>

<details>
<summary><b>4. Strata 引擎与自动寻优说明</b></summary>

- 面板可一键安装 Strata 到 `<dataRoot>/runtimes/Strata`（带 `STRATA_NO_PATH=1`，不污染系统 `PATH`），支持 `strata-cuda` / `strata-hip` / `strata-sycl` 变体。
- 自动寻优脚本支持独立 CLI 运行：
  ```powershell
  node scripts/auto-tune.mjs --slot <slotId> --profile speed --dry-run
  node scripts/auto-tune.mjs --slot <slotId> --profile balanced --apply
  node scripts/auto-tune-strata.mjs --slot <slotId> --profile speed --dry-run
  ```
- GGUF 寻优默认压测传 `--fit off`（可用 `--keep-fit` 保留原生 `--fit on`）。

</details>

<details>
<summary><b>5. HTTP 接口与配置文件（schema v2）速查</b></summary>

- **OpenAI 兼容服务**（默认 `http://127.0.0.1:47300`）：
  - `GET /v1/models`（含 `capabilities` 与 `dsh_npu.tasks` 元数据）
  - `POST /v1/chat/completions` / `POST /v1/completions` / `POST /v1/embeddings`
  - `POST /v1/audio/speech` / `POST /v1/audio/transcriptions`
  - `POST /v1/images/generations` / `POST /v1/videos/generations`
- **面板 API**：挂载在 DSH 同源 `/plugins/dsh-npu/panel/*`（`state`、`config`、`health`、`models`、`backends`、`backend`、`slot/auto-tune/*`、`strata/update`、`updates/*`、`workflow/*`、`diagnostics`、`logs` 等）。
- **配置文件**：默认 `~/.dsh/dsh-npu.json`（可通过 `DSH_NPU_CONFIG` / `DSH_NPU_DATA` 覆盖），支持 v1 → v2 自动迁移与备份。

</details>

<details>
<summary><b>6. 常见问题（FAQ）</b></summary>

- **提示「显存或内存已饱和，拒绝拉起」**：这是通用保护机制（HTTP 507），请先停止当前占满资源的模型或等待空闲回收。
- **Strata 更新报错退出码 `7`**：说明切换引擎时有 Strata 模型或自动寻优正在运行；已下载的更新包会保留在本地，停止模型/等寻优完成后点击 **「更新引擎到 X」** 或 **「重试更新」** 即可完成切换。
- **ROCm 后端「能跑」但极慢**：可能静默回退到了 CPU，请检查面板「诊断」与后端设备的 `--list-devices` 探测结果。
- **局域网调用返回 401/403**：确认已开启「局域网访问」并配置 ≥ 16 字符的 `apiToken`，请求头携带 `Authorization: Bearer <token>`。

</details>

---

## 开发、构建与测试

```bash
# 从 ui-src/ 构建单文件前端 client.js
npm run build:client

# 语法检查
node --check index.js && node --check client.js

# 运行 Hearthcore 4.0 核心回归套件
npm run test:v4

# 验证 Windows Job Object kill-on-close（无 koffi 时自动跳过）
npm run bench:job
```

### 目录结构

```text
index.js                      # 插件入口（装配、生命周期、路由与互斥保护）
client.js                     # 构建产物：单文件 React 面板（由 ui-src/* 生成）
mcp-server.mjs                # MCP 服务入口
cordis.patch.yml              # DSH / Cordis 清单配置
ui-src/                       # 面板源码（constants / utils / views / modals / studio / styles）
lib/
  resource-guard.mjs          # 框架无关的显存 / 内存饱和启动守卫
  resource-lease.mjs          # 统一分层运行池与租约调度器
  supervisor.mjs              # 引擎生命周期托管（Job Object、空闲回收、代理）
  router-agent.mjs            # llama.cpp Router INI 构建与状态解析
  slot-params.mjs             # llama.cpp / Strata 参数 schema、校验与 CLI 转换
  strata.mjs                  # Strata CLI、组件级版本探测（Control/Engine）与 scan
  strata-service.mjs          # Strata 家族识别、启动参数构建与配置持久化
  strata-install.mjs          # Strata 安装 / 流式更新 / 退出码归因
  inference.mjs               # 多框架切换事务与运行时配置快照
  backend-service.mjs         # 硬件探测缓存、下载器与断点续传
  model-hub.mjs / mirrors.mjs # ModelScope / hf-mirror 双镜像检索与文件树解析
  oga.mjs / oga-install.mjs   # AMD OGA 环境检查与一键部署
  tts-service.mjs             # ONNX TTS / SenseVoice ASR 服务
  image-service.mjs / video-service.mjs / workflow-engine.mjs  # 创作工坊
  config.mjs / request-policy.mjs / panel-api.mjs / boot-daemon.mjs
scripts/
  build-client.mjs            # 前端构建脚本
  auto-tune.mjs               # llama.cpp 原生自举荐 + 去重实测自动调优
  auto-tune-strata.mjs        # Strata 原生 --tune + 内存预算感知自动调优
  oga-deploy.mjs              # AMD OGA 部署 CLI
market/index.json             # 插件市场索引（format 1）
test/                         # node:test 单元、回归与 UI vm harness 测试
CHANGELOG.md                  # 完整变更记录
```

---

## 变更记录与许可

- **变更记录**：详见 [CHANGELOG.md](CHANGELOG.md)。
- **许可协议**：**[MITDS-1.0（MIT + Deep Seeking，`LicenseRef-MITDS-1.0`）](LICENSE)**，作者 YarXVI。对合规用户比 MIT 更宽松（仅需保留署名，显式授予专利、商用、训练与蒸馏权限）；按行为排除攻击开源与不对称封锁的主体，停止 30 天后自动恢复（详见 [YarXVI/mitds](https://github.com/YarXVI/mitds)）。
- **免责声明**：本插件不含任何模型权重，也不执行联网推理（除非用户自行配置云端 provider）。
