# 燧心 · Hearthcore（`dsh-npu`）

> DeepSeek Harness 的本机推理插件。让 AMD NPU 与 GPU 上的本地模型**默认随 DSH 起退**：想用时点火，用完熄火，退出不留进程；面板、模型、框架、端口全部在一个插件里。也可以主动开启「开机自启动」——每次登录 Windows 按同一份配置文件启动推理后端和模型列表，生命周期不再依赖 DSH（默认关闭，需两次弹窗确认）。
>
> MITDS-1.0（MIT + Deep Seeking：仅需署名，含专利/商用/训练/蒸馏授权，排除不对称封锁与攻击开源主体） · 无云、无遥测、无第三方窗口、无链式启动器。当前版本 **0.1.0**（燧心 4.0 正式发布版：PRTS 工业化主题、五大页签统一工作台、全模态工坊 TTS/ASR/生图/生视频、资源租约调度器、ModelScope/hf-mirror 双镜像与断点续传、开机自启动与全面安全审查修复；完整记录见 [CHANGELOG.md](CHANGELOG.md)）。
>
> 🎬 产品介绍（5 分 14 秒，真实 `client.js` UI 渲染，全中文配音，v0.1.0）：[观看 / 下载带字幕 MP4](https://github.com/YarXVI/dsh-npu/releases/download/v0.1.0/dsh-npu-0.1.0-product-intro_16x9_subbed.mp4) · [v0.1.0 发布页](https://github.com/YarXVI/dsh-npu/releases/tag/v0.1.0) · [讲解脚本与分镜](https://github.com/YarXVI/dsh-npu/releases/download/v0.1.0/dsh-npu-0.1.0-product-intro-script.md)

## 发布包安装（0.1.0）

发布压缩包是**干净的运行包**：只包含插件运行文件和说明（`package.json`、`index.js`、`client.js`、`mcp-server.mjs`、`cordis.patch.yml`、`lib/`、`locale/`、`scripts/auto-tune*.mjs`、图标与文档），**不含** 测试、bench、docs 截图、开发脚本/工具、`*.bak` 备份、日志、配置或模型权重。

1. 解压 `dsh-npu-0.1.0.zip` 到固定目录（例如得到 `D:\DSHPlugins\dsh-npu`）。
2. 安装到 DSH（二选一）：
   - 打开 DSH → 侧栏「插件」→ 添加插件 / 本地安装，本地 spec 填 `link:D:\DSHPlugins\dsh-npu`（填解压后 `dsh-npu` 目录的绝对路径，按你实际路径替换）；
   - 或在该 DSH profile 的命令行执行：`dsh plugin add link:D:\DSHPlugins\dsh-npu`。
   - 若使用附带的标准 npm 发布包 `dsh-npu-0.1.0.tgz`，可直接把 `.tgz` 的绝对路径作为 spec 交给插件管理器或 `dsh plugin add`。
3. 按提示重启或刷新 DSH，在「插件」里确认「燧心 · 本地推理」已启用并打开面板。
4. 首次安装会生成默认配置/示例槽位（用户目录下 `.dsh/dsh-npu.json`）；模型、运行时、FLM/Strata/OGA 环境不随包分发，请按本机实际路径在面板配置或下载。
5. `koffi` 为可选依赖：DSH 安装自带的 `koffi` 会优先使用；缺失时其余功能可用，但 Job Object 进程回收不可用（面板自检会提示）。

**AMD OGA 混合（`amd-hybrid`）**：**真正的 AMD OGA / ONNX Runtime GenAI 混合**——同一个 hybrid ONNX 模型包，
NPU 做 prefill、iGPU 做 decode，插件只负责把配套环境（Python + AMD Ryzen AI SDK + OGA wheel）探测清楚并托管引擎；
旧版「把两个无关模型按 route / race / cascade / augment 拼起来」的**请求级分流已退役**（它既不是硬件混合，
也容易被当成"混合推理"卖点）。OGA 未配置时该框架显示「需要配置 OGA 环境」，不会假装可用。

| 引擎 | 平台 | 本机历史实测（2026-10-30 采集） |
|---|---|---|
| FLM（XDNA2 NPU） | AMD Ryzen AI | `qwen3.5:0.8b` **35.15 tok/s**，首 token ~450 ms |
| llama.cpp Vulkan | AMD / Intel / NVIDIA | `Qwen2.5-1.5B Q4` **127.7 tok/s**，首 token ~20 ms |
| llama.cpp ROCm | AMD 独显 | 本机核显会静默回退 CPU，面板用 `--list-devices` 校验后标红 |
| llama.cpp CUDA | NVIDIA | 运行时按需下载 |
| **AMD OGA 混合（`amd-hybrid`）** | NPU + iGPU（同一个 OGA 模型包） | 需 AMD Ryzen AI SDK；本机未装，**未实测**，面板显示未就绪 |

> 上表数字来自一次具体采集：FLM 1.0.11、llama.cpp b11871、24 核本机。换框架版本或换机器都会变，
> 请在目标机器上重跑 `node bench/bench.mjs` 得到自己的数据，不要把它当规格。
> `bench/bench-result.json` 里的 `route/race/cascade/augment` 是 1.4.0 之前请求级混合的历史数据，1.5.0 起不再复现。

## 为什么需要它

本地推理的痛点从来不是「模型加载不了」，而是**加载之后留下的残留**：

1. **进程孤儿**：启动器退出、模型进程还在，占着显存与端口；下次启动又起一份。
2. **多窗口**：LM Studio / Ollama / Lemonade 各有一个窗口，切换模型要去点别人的 UI。
3. **配置黑盒**：模型清单、上下文、embedding、翻译槽位散落在多个配置文件里，改一个地方不生效。
4. **ROCm 静默降级**：`/health` 200 看着正常，实际在 CPU 上跑。
5. **面板骗人**：点「加载模型」只改了一个字段，其余元数据还是旧的。
6. **NPU 与 GPU 只能二选一**：小模型 NPU 快但会翻车，大模型 GPU 强但耗电。

燧心的做法：**一个入口、一个配置 schema、一张路由表、五大页签（概览、工坊、模型、设置、诊断）**；推理引擎归 DSH 的 Job Object 管；面板上每一个数字都来自真实探测（拿不到就显示「未知」，不猜）。

## 安装

```bash
# 方式一：插件市场（需要索引已发布到 GitHub Pages —— 见下方说明）
#   DSH → 插件 → 发现 → 添加索引源：https://yarxvi.github.io/dsh-npu/market/index.json → 安装「燧心 · 本地推理」

# 方式二：git（锁定提交，可复现）
dsh plugin add git+https://github.com/YarXVI/dsh-npu.git#<commit>

# 方式三：本地开发（link）
dsh plugin add link:./plugins/dsh-npu
```

**关于方式一**：索引文件在本仓库的 [`market/index.json`](market/index.json)（format 1）。
它必须随 GitHub Pages 一起发布到 `https://yarxvi.github.io/dsh-npu/market/index.json` 才可用；
**每次发版前要把该文件里 `plugins[0].versions[].source.commit` 换成该版本的提交 SHA**，
否则市场装到的是旧提交。没有发布 Pages 时请用方式二或三。

依赖：

- **Node ≥ 20**（插件本身；模型进程由 FLM / llama.cpp 提供）。
- **AMD NPU** 需装 [FastFlowLM](https://github.com/ROCm/FastFlowLM/releases)（便携版即可）。
  1.9.0 起面板里 FLM 行也有 **「安装最新版 FastFlowLM」**，插件会取官方 Release 的 Windows 包装到
  `<数据根>/frameworks/flm-<ver>` 并回写 `flmExe`；已有的 `flm.exe` 可继续用「自动查找」。
- **GPU 引擎** 的 llama.cpp 运行时由插件自己下载到 `<dataRoot>/runtimes/`，不需要 Ollama。
- **`koffi`（可选依赖）**：用来创建 Windows Job Object。缺失时插件仍可用，但**进程零残留不成立**；
  面板「设置 → 更新与诊断 → 诊断信息 → Job Object」会显示「不可用」，健康自检该项为 `fail`。

### 安装就是装最新版（1.9.0）

点「安装最新版 / 重新安装最新版」时，插件**先解析官方 Release 的最新版再下载**，不是先装内置旧版：

| 情况 | 行为 | 返回 `source` |
|---|---|---|
| 能联网 + Release 给了 `sha256` | 装官方最新版 | `latest` |
| 本机已 ≥ 最新版 | 不重复下载 | `latest`（`already: true`） |
| 离线 / Release 没给校验和 / 下载失败 | **回退插件内置锁定版本**继续装，面板与日志写明原因 | `pinned`（带 `fallbackReason`） |
| FLM 离线且本机已有 `flm.exe` | 继续用已有那份，不假装装了内置版 | `existing` |
| 两条路都不通 | 报错 + 手动下载页地址 | — |

安全底线不变：下载一律过 `assertSafeRemoteUrl`（仅 https 公网），**上游没给 `sha256` 的最新版一律不用**
（宁可回退到登记过哈希的内置版本），解压前校验条目防 zip-slip。

## 安全

这个插件会在本机起 HTTP 服务、spawn 子进程、读写配置。1.1.0 起按「默认最小暴露」设计：

| 面向 | 默认 | 说明 |
|---|---|---|
| **网络访问** | **仅本机**（`lanAccess: false` → 绑 `127.0.0.1`） | 面板「设置 → 服务与接入 → 局域网访问」是唯一的开关；打开后**自动探测本机 IPv4** 作为绑定地址（不写死 IP），DHCP 换地址后重新保存即可 |
| **API token** | 空（仅本机时不需要） | 打开局域网访问后，局域网来源默认必须带 `Authorization: Bearer <token>`，没 token 直接 403 |
| **局域网免 token（仅推理）** | 关（`lanNoAuth: false`） | 打开后局域网设备**不带 token** 也能调 `/v1/*`；但控制面（配置/引擎/下载 `/npu/*`）仍要求 token 或本机来源。适合「只想让局域网里的其它软件调模型」的场景 |
| **token 强度** | ≥ 16 字符 | `null` / `undefined` / `true` / 空白等占位值一律视为"未设置"；过弱会写进配置告警、面板标红 |
| **面板路由** | 仅同源 | `/plugins/dsh-npu/panel/*` 校验 Host / Origin / Sec-Fetch-Site；写请求必须 `application/json` 且带 CSRF 头（`x-dsh-npu-csrf`，从 `GET state` 取）；config 保存另带 `x-dsh-npu-base-rev`，冲突返回 409 |
| **破坏性操作** | 二次确认 | 删模型、删运行时、迁移 FLM、全部熄火、重置启动参数、检查更新都必须 `body.confirm === true`（缺了 428） |
| **下载** | 只允许 https | 拒绝私网/回环/`localhost` 目标与 `..` 越界路径；校验 `sha256`，失败清理 `.part` |
| **运行时更新** | 必须带校验和 | 上游没给 `sha256` 的更新包**拒绝安装**；安装后校验实际 exe 版本，并对齐配置。1.9.71 起安装是**后台任务**（`POST update` 立即返回 `{started:true}`），进度与结果在面板就地显示，不需要退出重进 |
| **引擎** | Job Object | 建 kill-on-close 的 Job，引擎与它派生的子进程同属一个 Job；DSH 退出/被杀时内核连带终止 |

⚠️ **打开「局域网访问」就是把这个 NPU 交给整个局域网**：面板会显示安全告警条。两种用法：

- **要鉴权（推荐）**：设 ≥16 字符随机 token，局域网请求带 `Authorization: Bearer <token>`；没 token 403。
- **不要鉴权（图方便）**：打开「局域网免 token（仅推理）」——局域网设备可免 token 调模型，
  但**改配置/删模型/起停引擎**这些控制面仍然需要 token 或本机访问，且面板/health 会持续告警。

旧的 `bindHost: 0.0.0.0` 配置在 1.1.0 升级时会**自动收敛为关闭**，不会因为升级意外暴露。
只在本机用时请保持「局域网访问」关闭（默认）。

## 面板长什么样（清晰界面）

五个一级页签分别回答五个问题：**概览 / 模型 / 工坊 / 设置 / 诊断**。只把当前任务需要的东西放在眼前，其余收进原位展开；
没有底部命令栏，也没有顶栏那排英文指标缩写。

- **概览**先回答「现在能不能用、下一步点什么」：一张服务主卡给出唯一的主动作
  （「启动推理」/「停止服务」/「加载其余 N 个模型」）、**OpenAI 兼容 Base URL（一键复制）**、已保存框架与按需启动。
  模型清单直接用中文用途名（多模态识别、文本翻译、向量检索、文本整理、工具对话）和模型名，状态只认后端探测的
  `loadState`（未加载 / 模型加载中 / 已就绪）；「未加载」不代表出错——首次调用时会自动加载。「常驻」仍可逐行切换。
  「加载其余 N 个模型」会立即把这些模型都加载到当前引擎（大模型需要数十秒）。
  **运行框架与硬件**、**性能与遥测** 默认折叠：展开后才出现框架单选（选前确认）、GPU / NPU 与运行时清单、遥测曲线。
- **模型**按「已配置 / 模型库 / 运行时」分区，一次只露出一组：已配置就是**模型调用表**（各框架的槽位折叠在底部，
  不在当前框架的槽位不会占主表）；模型库按当前框架切换（FLM / GGUF / Strata / OGA），支持下载 GGUF、删除、启动参数；
  运行时负责安装 / 卸载与「安装其他版本」。**所有 llama.cpp、Strata、ONNX TTS、stable-diffusion.cpp 与扩展框架的更新入口统一收在「模型 → 推理引擎与更新」同一区域**：
  点「更新 / 安装更新」后，卡片内就地显示阶段文字与真实进度条（有百分比用确定进度，否则用不伪造数值的不确定滑片）。模型页的「插件怎么接」默认折叠。
- **工坊**整合本地 TTS / 原声克隆、ASR 语音转写、生图、生视频与自动化分镜工作流。
- **设置**按「服务接入 / 显卡与设备 / 运行环境 / 开机自启动」分区；切换分区不会丢未保存草稿，
  每个分区只保留对应的保存按钮。
- **诊断**顶部是自检与问题项（带就地修复/查看），原始诊断 JSON 与最近日志收进「运行详情」，默认折叠，展开时才读取。
- **外观与可达性**：颜色、字号、圆角全部来自宿主 `--dsw-*` token，没有自己的主题开关，浅色 / 深色随 DSH 切换；
  页签支持方向键 / Home / End，分区按钮用 `aria-pressed`，折叠用原生 `details`；
  宽屏内容版心 960px，≤700px 自动收窄边距与换行，不横向滚动；模型页与设置页的每个区块都铺满同一内容宽度（含「启动参数与诊断」）。
- **运行反馈与动效**：加载 / 切换 / 停止 / 进行中的操作会在主卡顶部显示活动进度线并在进行中提示里转圈；
  加载中的模型槽位点是旋转指示器；就绪状态点呼吸、确定的下载进度条平滑推进并带流光，未知总量用滑片；
  页签与分区切换有很短的淡入位移。动效只表达真实状态，不伪造百分比；`prefers-reduced-motion` 下全部停止。

## 上手（5 分钟）

1. 打开 **插件 → 燧心 · 本地推理**（侧栏入口）。
2. 「设置 → 运行环境」填 `flm.exe` 绝对路径，或点「自动查找」（有界扫盘，不扫全盘）。
3. 「模型 → 运行时」装 llama.cpp 或 Strata 运行时，或只用 NPU。
4. 回「概览」：点「启动推理」。已配置的槽位可以按需加载，也可以在弹层里一次加载其余模型。
5. 就绪后状态药丸变「推理已就绪」，接入地址可复制；在 DSH 里选 `npu-local` 的模型即可对话。

## AMD OGA 混合怎么配

**1.7.0 起先用「一键部署」**：选「AMD 混合 · ONNX Runtime GenAI」→ 提示卡里点**「一键部署 OGA 环境」**→ 确认。
它会按顺序做完能自动化的部分，并逐步显示状态（可取消）：

| 步骤 | 自动做什么 | 需要人工的部分 |
|---|---|---|
| Python 3.12 | 定位本机 3.12；没有则按需下载 python.org 官方安装器（校验 Authenticode）以 per-user 方式装进 `<数据根>\oga\python312`，**不动系统 Python** | 不允许自动安装时，自己装 3.12 |
| venv | 在 `<数据根>\oga\venv` 建隔离虚拟环境并复用 | — |
| AMD OGA wheel | 优先装 Ryzen AI SDK 里的本地 `whl`（或显式 `--index-url` 提供的源），校验 `onnxruntime-genai-directml-ryzenai` 版本 | wheel 只有 AMD 提供，仓库里不带 |
| AMD Ryzen AI SDK | 自动在 `RYZEN_AI_INSTALLATION_PATH`、`C:\Program Files\RyzenAI\*` 等位置找 SDK 根目录 | **必须人工安装**（AMD 账号 + 安装器） |
| hybrid 模型包 | 在数据根 `mods/oga`、`oga/models` 等位置扫描 `genai_config.json`，只认 `RyzenAI` provider 的 `hybrid_opt_*`（或旧 `onnx_custom_ops.dll`）配置 | **必须人工准备** AMD 1.8 hybrid ONNX 模型包 |
| 依赖自检 | 用 venv 的 Python 跑 `oga-server.py --check`（15 秒超时） | — |
| 回填配置 | 把 `oga.pythonExe / sdkRoot / modelDir` 写回配置，并立即登记自检结论 | — |

缺 SDK 或模型包时，进度面板会列出**「还差人工步骤」**并给官方下载页，不会把「装了一半」说成装好。

**手工路线（等价，适合已有环境）**：

1. 装 AMD Ryzen AI SDK（含 `RYZEN_AI_INSTALLATION_PATH` 指向的 deployment / LLM/lib）与配套 Python 3.12 +
   `onnxruntime-genai-directml-ryzenai` wheel；
2. 准备**同一个** hybrid ONNX 模型包（`genai_config.json` 里 decoder 的 `provider_options.RyzenAI`
   带 `hybrid_opt_*`，旧格式则是 `onnx_custom_ops.dll` + `shared_d3d_xrt` + `hybrid_opt_max_seq_length`）；
3. 「设置 → AMD OGA」填 Python 可执行文件、SDK 根目录、ONNX 模型包目录 → 保存；
4. 回「概览 → 运行框架与硬件」选「AMD 混合 · ONNX Runtime GenAI」→ 点「启动推理」。

没有界面时用同引擎的命令行脚本：

```powershell
node scripts/oga-deploy.mjs                 # 只检测，不写盘
node scripts/oga-deploy.mjs --apply         # 部署环境（不写配置，只打印补丁）
node scripts/oga-deploy.mjs --apply --write-config
node scripts/oga-deploy.mjs --apply --wheel "D:\RyzenAI\whl\onnxruntime_genai_directml_ryzenai-0.14.0-cp312-cp312-win_amd64.whl"
node scripts/oga-deploy.mjs --apply --sdk "C:\Program Files\RyzenAI\1.8.0" --model "D:\models\qwen2.5-7b-hybrid"
```

面板会在启动前做静态检查（路径、模型配置、上下文上限）和依赖探测（`--check`，15 秒超时），
未就绪就 fail-closed 并给出原因，不会假装能跑。纯 CPU / DirectML / NPU-only 模型会被拒绝
（它们不是「NPU prefill + iGPU decode」的混合模型）。

> 1.4.0 及以前的请求级 `route / race / cascade / augment` 已退役：那是把两个无关模型拼路由，
> 不是硬件混合。`bench/bench-result.json` 里那组数字只是历史记录，1.5.0 起不再复现。

## Strata（第六框架）

Strata 是**另一类引擎**：它不是 llama.cpp 的替代品，而是给**稀疏 MoE**（Qwen4-35B-A3B、
Qwen3.8-Flash-Next、Inkling-2-Mini、Hy4-Flash 等）准备的本地运行器——总参数远大于显存时，
它靠「GPU 热缓存 + CPU 冷专家 + SSD 查表 + 投机解码」把模型运行起来。

| 你要跑的东西 | 用哪个框架 |
|---|---|
| 翻译 / 识图 / 语音 / 小对话（Ling、LFM、Hy-MT2、Index-Translate…） | llama.cpp（Vulkan / ROCm / CUDA） |
| Qwen4-35B-A3B、Qwen3.8-Flash-Next、Qwen3.6、Inkling-2-Mini、Hy4-Flash | **Strata** |

### 先装 Strata 本身

**面板一键装（1.9.120 统一安装器，推荐）**：模型 → 推理运行时 → 找到 Strata 那行，点「安装运行时」。
首次安装会弹窗选择后端版本（CUDA / HIP / SYCL，按本机硬件显示可用项），插件执行官方
`install.ps1`，把它装进 `<dataRoot>\runtimes\Strata`（与 llama.cpp 并列）；
带 `STRATA_NO_PATH=1`，不会往你的 PATH 里塞东西。运行时行负责「安装其他版本 / 重新探测」；
Strata 的更新入口与 llama.cpp、ONNX TTS、stable-diffusion.cpp 一起收在「模型 → 推理引擎与更新」，确认有新版时才显示「安装更新」。
llama.cpp 的三个变体（Vulkan / ROCm / CUDA）也合并成一行，首次安装同样弹窗选版本；
已安装后「安装其他版本」可补齐其余变体，不会自动切换当前框架。

> 这里选的是 **后端变体**（CUDA / HIP / SYCL），不是 Terminal 版本号。Strata 没有 Vulkan 引擎；
> 同一份 Terminal 按选中后端下载/更新对应引擎组件，所选后端通过 `--backend` /
> `STRATA_ENGINE_BACKEND` 强制传入 launch 与 serve。

也可以手工装（插件会自动找 `%LOCALAPPDATA%\Strata\terminal\current`）：

```powershell
irm -TimeoutSec 120 https://github.com/Niko1221/Strata/releases/latest/download/install.ps1 | iex
```

装完开一个新终端，`strata --version` 有输出即可。插件会自动探测 `%LOCALAPPDATA%\Strata\terminal\current`，
探测结果显示在「设置 → 运行环境」；没探测到时，用「推理运行时」卡片里的「安装最新版」重装到插件数据根。

> 运行形态（1.9.81 起）：**与 llama.cpp 同一套前台托管**。插件直接 spawn
> `strata serve --config <run config> --output jsonl`（就是 `python -m serve.server`，
> OpenAI / Anthropic 兼容层），进程是插件的子进程、挂 DSH 的 Job Object，退出/被杀时内核连带结束整棵树。
> run config 只有 `strata launch` 会派生，所以**第一次**启动（或换模型 / 改上下文 / 换卡后）
> 会回退 launch 引导一次：它重新生成配置并把服务起起来，本次照常可用，之后每次都是前台 serve。

### 在插件里用

1. 在「概览 → 运行框架与硬件」里选 **GPU · Strata CUDA / HIP / SYCL**（旧配置里的自动 `strata` 会在加载配置时自动迁移到具体变体；对应硬件不可用或 Strata 未安装时不显示）。
2. 模型库选一个 Strata 支持的 GGUF（放在 `mods/` 里即可，插件用 `strata scan` 判断支不支持；
   不支持的会**在添加时**被拒绝，并告诉你原因）。
3. 点「启动推理」。**第一次会慢**：Strata 要先下载它匹配你显卡的引擎（本机实测 537MB）。
   进度每 15 秒写一行到插件日志；首次启动超时默认 14400 秒（4 小时），要改请写配置项 `strataStartTimeoutSec`。

> 模型文件的来源：插件走的是 `--model-path`，所以**模型必须已经在盘上**。
> 最省事的做法是先用 Strata 自己下一次（`strata launch --family qwen4-35b-a3b --model Compact --yes --no-tui`，
> 或用它的桌面版），文件会落在 `%LOCALAPPDATA%\Strata\Strata-data\models\<family>\`；
> 然后在插件里把那个 `.strata`（连同同目录的 PLE / MTP 文件）路径填进「模型」输入框即可。
> 国内直连 Hugging Face 慢或不通时，可以用 ModelScope 镜像手动放置同一批文件（文件名与 SHA-256 在
> `strata_control/qwen4_family.py` 的 FILES 表里，Strata 会自己校验）。

插件做的事：`strata launch --model-path <模型> --save-preset dsh-<槽位> --port <空闲端口>
--access local --no-api-key --yes --no-tui --output json`，解析它返回的真实端口；
停止时 `strata launch --stop --preset dsh-<槽位>`。

### 边界（与其它框架不一样的地方）

- **单模型**：一个引擎一个模型，没有 llama.cpp 那种 router。要多模型请用 llama.cpp 框架。
- **只认它自己的模型族**：strata 支持的架构随版本变化，以 `strata scan` 的结果为准。
- **引擎托管**：前台 serve 由插件 spawn 并挂在 DSH 的 Job Object 上（DSH 崩溃/被杀时内核连带结束）；
  只有「run config 引导」那一次例外——它走 launch 起后台引擎，但派生进程继承了同一个 job。
  插件启动时仍会 `strata launch --status` 查一遍残留，只清理本插件自己的 preset（`dsh-*`），
  不会动你用 `strata launch` 手动起的引擎。
- **设备绑定按物理卡序号**：Strata 的 `--gpu <n>` 要的是**物理卡序号**（不是 Vulkan0/CUDA0 这种后端设备号），
  所以面板里它是单独一行「GGUF · Strata 用哪张卡」，按 `0` / `1` 存；留空 = 交给 Strata 自己按显存挑。

## 多显卡（AMD + NVIDIA 同机）怎么用

面板不再把多张卡拼成一行，而是**每张卡一行**，「引擎与硬件」里同时标出它在各 llama.cpp 后端下的设备号：

| 卡 | Vulkan | ROCm | CUDA |
|---|---|---|---|
| AMD Radeon RX 9070 XT | `Vulkan0` | `ROCm0`（装了 HIP 才有） | — |
| NVIDIA Tesla T4 | `Vulkan1` | — | `CUDA0` |

1. **选卡**：「设置 → GPU 设备绑定」按后端分别指定设备号（留空 = 自动，行为与 1.7 一致）。
   Strata 那行存的是**物理卡序号**（`0` / `1`，对应 `strata launch --gpu <n>`），其余三行是后端设备号；
   序号只存在于绑定的值里，下拉文案与其它三行一样只显示卡名。
   四个下拉的文案同源（`AMD Radeon RX 9070 XT 16G` / `NVIDIA Tesla T10 16G · ECC OFF`），
   ECC 只出现在真正支持它的 NVIDIA 卡上。
   保存后已加载的引擎会被回收，下次启动按新设备拉起。
2. **落卡核验**：启动后槽位行显示「实际 CUDA0」，自检里新增「GPU 落点」项。
   绑定与实际不一致、或模型静默回退到 CPU（日志 `offloading 0 repeating layers`）都会标红。
3. **跨厂商限制**：一次推理只占用**一张**卡。多卡切分（`--split-mode` / `--tensor-split`）只在同厂商同后端下有意义，
   跨厂商不能把同一个模型切开用，插件不会假装两张卡在协同。
4. 显存从注册表 `HardwareInformation.qwMemorySize`（INT64）读取，不再被 `Win32_VideoController.AdapterRAM`
   的 uint32 截断（核显常被截成 512MB）。

对应的子进程环境变量：Vulkan → `GGML_VK_VISIBLE_DEVICES`、ROCm → `HIP_VISIBLE_DEVICES`（并写 `ROCR_VISIBLE_DEVICES`）、
CUDA → `CUDA_VISIBLE_DEVICES`。注意设了可见设备后后端内部会重新编号（`CUDA0` 指的是你指定的那张卡），
排查日志时以面板显示的「实际」为准。

## 配置（schema v2）

单文件：`~/.dsh/dsh-npu.json`（可用插件配置 `configFile` 或环境变量 `DSH_NPU_CONFIG` 改位置；数据根由 `dataRoot` 或 `DSH_NPU_DATA` 指定）。v1 → v2 自动迁移，
迁移前在同目录留 `dsh-npu.json.v1-<时间戳>.bak`；归一化会自愈重复槽位 id、去重同模型、
把缺失模型标 `stale`（**不静默改你的选择**），并把自愈动作写进 `configWarnings`。

```json
{
  "schema": 2,
  "provider": "npu-local",
  "displayName": "燧心 · 本地推理",
  "dataRoot": "",
  "mode": "auto",
  "hybrid": { "enabled": false, "mode": "oga" },
  "oga": { "pythonExe": "", "modelDir": "", "sdkRoot": "" },
  "deviceBinding": { "llamacpp-vulkan": "", "llamacpp-rocm": "", "llamacpp-cuda": "" },
  "frontPort": 47300,
  "lanAccess": false,
  "bindHost": "127.0.0.1",
  "apiToken": "",
  "strataExe": "",
  "strataStartTimeoutSec": 14400,
  "strataDataDir": "",
  "strataInstalledBackends": [],
  "slots": [
    { "id": "chat", "backend": "flm", "model": "qwen3.5:0.8b", "contextWindow": 8192, "embed": true, "alsoServes": ["embed-gemma:300m"] },
    { "id": "mt", "backend": "flm", "model": "hy-mt2-flash:1.8b", "contextWindow": 1024 },
    { "id": "gpu", "backend": "llamacpp-vulkan", "model": "Qwen2.5-1.5B-Instruct-Q4_K_M.gguf", "contextWindow": 4096 }
  ]
}
```

槽位字段：`backend`（`flm` / `llamacpp-vulkan` / `-rocm` / `-cuda` / `strata-cuda` / `strata-hip` / `strata-sycl` / `amd-hybrid`）、`model`、`name`、`contextWindow`、`think`、`embed`、`alsoServes`、`idleSec`、`keepLoaded`、`enabled`、`llm`、`args`、`stale`。

`strata-*` 槽位的 `model` 是**绝对路径**（Strata 下载目录里的 `.strata` 文件或分片目录，也可以指向 `mods/` 里的文件），`args` 恒为空（插件不为它 spawn 进程）；模型级启动参数用面板「启动参数」：上下文长度/并行请求数/思考模式分别传给 `--context` / `--parallel` / `--thinking`，高级命令行会过滤插件托管项后追加给 `strata launch`。旧配置里的自动 `strata` 槽位在加载时迁移到具体变体（优先沿用已安装/已在用变体，兜底 `strata-cuda`）。`strataExe` 留空 = 自动探测 `%LOCALAPPDATA%\Strata\terminal\current`；`strataStartTimeoutSec` 是首次启动（要下引擎）的上限，默认 14400 秒。

`think`：槽位**默认是否开启思考**。对 DSH（provider `npu-local`）而言，llama.cpp 家族槽位会在模型选择器里暴露「关闭思考 / 开启思考」两档（默认档跟随 `think`：`true` → 开启），adapter 把 DSH 的 `reasoningEffort` 映射为 `chat_template_kwargs.enable_thinking`；宿主生成会话标题时取最低档 `off`，题名不会去思考。`think: false` 时强制关闭且不暴露档位；`strata-*` 仍由 `--thinking` 预设决定（不暴露请求级档位）；FLM 不暴露档位。第三方 OpenAI 客户端不传 `enable_thinking` 时，代理仍按原规则对非 Strata 槽位默认关闭思考（避免小模型空回答）。

`keepLoaded: true` = 该槽位**常驻**（不随 `idleSec` 空闲回收），面板「运行状态」每行的「常驻 ON/OFF」按钮就是它。注意三点：① 只挡**空闲回收**这一条路径，手动「回收槽位」/停推理/删槽位/切框架照旧能停；② llama.cpp 走 router 模式时一个进程承载多个模型，只要有任一常驻槽位，**整个共享进程**都不回收（不是单独钉住某个模型）；③ `idleSec: 0` 不能替代它——router 取组内最大 `idleSec`，单槽位设 0 挡不住别的槽位把它拖走。
约束：`embed: true` 只能挂在非 LLM 槽位；`alsoServes` 里的模型需要该槽位 `embed: true`；
embedding 模型不应作为 `llm` 槽位；`backendPref` 只能是框架/变体之一（`auto` 时按槽位推断）；
切换框架必须走 `POST backend` 事务，直接改 `backendPref` 会被服务端 400 拒绝。

`apiToken` 保存后**立即生效**（不需要重启）；端口与「局域网访问」开关改动需要重启 DSH 才真正生效。
`bindHost` 是派生字段：开关关闭 = `127.0.0.1`，开关打开 = 自动探测到的本机 IPv4（DHCP 换地址后重新保存或重启即可）。
配置文件的并发修改用 revision 保护：两个窗口同时保存时，后保存的一方会收到 409 并被提示刷新。

## HTTP

**OpenAI 兼容**（一个端口，默认 `47300`，**默认只绑 loopback**）：

- `POST /v1/chat/completions`、`POST /v1/completions`、`POST /v1/embeddings`、`GET /v1/models`
- 支持流式（`stream:true`，SSE）；模型按槽位/框架选择，未加载时按需拉起（`runtimeEnabled`）。
- 打开面板「设置 → 服务与接入 → 局域网访问」后，服务会绑定**本机 IPv4**（例如 `192.168.1.6:47300`，
  面板会直接显示该地址），局域网请求必须带 `Authorization: Bearer <apiToken>`
  （本机来源仍免 token；没有强 token 时局域网请求一律 403）。

**面板 API**（挂在 DSH 同源 `/plugins/dsh-npu/panel`，旧 `/npu/*` 保留为兼容别名）：

`state` / `config` / `health` / `health/refresh` / `models` / `model/select` / `backends` / `backend` /
`runtime/stop` / `runtime/download` / `runtime/remove` / `model/download` / `model/delete` / `slot/warm` / `slot/evict` /
`hybrid/status` / `oga/setup` / `oga/setup/start` / `oga/setup/cancel` / `updates` / `updates/check` / `update` /
`startup-args(+reload/reset/open)` / `logs` / `logs/open` / `diagnostics` / `flm/detect` / `flm/migrate` / `mods*`

所有成功返回 `{ok:true,...}`，失败返回 `{ok:false,error:{message}}`；面板「自检」逐项对应 `health.items[]`。
浏览器写请求需带 `x-dsh-npu-csrf`（值来自 `GET .../panel/state` 的 `csrfToken`），config 保存另带
`x-dsh-npu-base-rev`（不一致返回 409）；本机脚本（无 Origin）不受此限。
`POST backend` 是唯一的框架切换事务（`{id, model?, load?:boolean}`）：
`load:false` 只保存选择，`load:true` 等模型真正就绪后才落盘。
`GET state` 里的模型清单走 30 秒 TTL + 事件失效，硬件探测走 10 分钟内存 + 24 小时落盘缓存
（过期后 stale-while-revalidate，后台重探），轮询不会每次 spawn `flm list` / PowerShell。

## 让 agent 自己用本机小模型（1.9.61 起）

除了「把某个槽位当成主模型聊天」，本插件还让**主模型（agent）主动把活派给本机小模型**。
三个工具 + 一段常驻系统提示：

| 工具 | 作用 | 典型用法 |
|---|---|---|
| `npu_roles` | 列出当前可用的 role、实际模型、上下文长度、**能做的任务（tasks）** 与就绪状态 | 调度前先看一眼（模型会变，不要记模型名） |
| `npu_run` | 把翻译/摘要/抽取/分类/改写交给**某个 task**（或 role） | 「把这段翻成英文」「压成 5 条要点」「抽成 JSON」 |
| `npu_vision` | 让带 `mmproj` 的多模态槽看本机图片 | 「这张截图里写了什么」「读出表格文字」 |

**契约是 role + task，不是模型名。** 模型随时会换体积、换能力、换框架，所以工具输出的
模型名、上下文长度、是否多模态**都是调用时从当前配置与运行态推导的**，换模型不用改代码，
也不用更新任何名单；代码里没有任何具体模型名（测试直接断言这一点）。

### 任务层（1.9.76 起）

一个模型能干的事，与它在面板上被贴的那**一个** role 标签不是一回事：
`Index-Translate-omni-2B` 同时会文本翻译、看图翻译、听音频转写。所以能力分成三层：

| 层 | 是什么 | 会不会变调用名 |
|---|---|---|
| `role` | 面板「用途」那一格（chat / translate / vision / organize / memory / stt） | **就是它**，调用名不变 |
| `tasks` | 这个模型**实际能做的任务**（translate、image-translate、transcribe…） | 不改，另走一条通道 |
| `modalities` | 吃 text / image / audio，吐 text / audio / vector | 由任务推导 |

推导顺序：**显式勾选** → 按 role 默认 → 有 `mmproj` 自动补「图像理解 + 图文问答」→
`embed:true` / `llm:false` 强制裁掉全部生成任务。

### 对程序 / 插件：`GET /v1/models` 直接给能力

不想读插件配置的程序，可以直接从模型清单拿能力再挑模型：

```json
{
  "id": "translate",
  "capabilities": ["chat", "completion", "vision"],
  "dsh_npu": {
    "role": "translate",
    "tasks": ["translate", "image-translate", "transcribe"],
    "endpoints": ["/v1/chat/completions"],
    "input_modalities": ["text", "image", "audio"],
    "output_modalities": ["text"]
  }
}
```

- `capabilities` 用 OpenAI 模型清单里那套词表（chat / completion / vision / embedding /
  audio-in / audio-out），通用客户端也认；
- `dsh_npu` 是本插件的命名空间，懂它的程序可以按 `tasks` 选模型；
- 顶层 `tasks` 是全部可用任务的并集。

**0.1.0 起已原生支持多模态端点**：除 `/v1/chat/completions`、`/v1/completions`、`/v1/embeddings` 外，还提供 `/v1/audio/speech`（ONNX TTS）、`/v1/audio/transcriptions`（SenseVoice ASR）、`/v1/images/generations` 与 `/v1/videos/generations`；聊天内音频输入也可继续使用 `{"type":"input_audio"}` 内容块。
早期面板曾写 `/v1/audio/transcriptions`，该路径不存在，调用只会返回 404。

### 冷启动不会卡住 agent

实测冷启动一次 chat 槽要 **74 秒**（含 router 拉起与模型加载）。工具对未就绪的槽位
**立刻返回** `warming` 并在后台点火，让 agent 20–30 秒后用同一个 role 再调一次；
只有已就绪的槽位才会真正等待响应（默认超时 90 秒，可用 `timeoutSec` 调至 240）。
这样无论宿主给单次工具调用多少超时，agent 都不会误判「工具坏了」。

```text
npu_run(role=translate) → 0.2s 返回译文
npu_run(role=memory)    → 拒绝并指路：向量检索槽走 /v1/embeddings
npu_vision(未就绪)      → 立刻返回 warming + 已开始后台加载
```

### 边界（写清楚边界，避免被当成万能）

- 适合：翻译、长文摘要/要点、结构化抽取（`json:true`）、批量分类打标、改写润色、术语对照、看图/OCR。
- 不适合：强推理、需要准确事实或最新信息、写长代码——这些交给主模型。
- 输入按 `contextWindow` 扣掉输出预算后**硬性限制字数**，超了直接拒绝并建议分段，
  不会让小模型答非所问。
- 只解析 `content`；如果模型把答案整段包在 ```json 围栏里，会原样返回，由调用方自己剥。
- `npu_vision` 只读本机普通文件（扩展名 + 文件头双校验，≤12 MB），不做压缩。
- 面板暂未提供这三个工具的开关与调用日志；需要整体关闭时在配置里写 `"agentTools": false`。

## 引擎归属（这是本插件的核心承诺）

- `NpuSupervisor` 用 `spawn` 起每个模型进程，创建即加入 **Windows Job Object（kill-on-close）**。默认（未启用开机自启动）时，DSH 退出或被杀 → 内核连带终止整棵子树；开启开机自启动后，这个 Job Object 由独立的 boot-daemon 持有，DSH 退出不影响它，boot-daemon 自己退出/被杀时仍由内核终止其引擎子树。
- 子进程再 spawn 的孙进程也在同一 Job 里。实证脚本：[`bench/job-proof.mjs`](bench/job-proof.mjs)
  （`npm run bench:job`，找不到 koffi 时打印 SKIP 并以 0 退出）。
- **这个承诺依赖 `koffi`**：它在 `optionalDependencies` 里，缺失时插件照常工作但 Job Object 关闭，
  health 的 `job` 项会 `fail`、面板显示「不可用」——请以面板/自检为准，而不是只看日志。
- 空闲回收：槽位 `idleSec` 到点自动熄火（`busy>0` 不回收）；`keepLoaded: true` 的槽位**跳过空闲回收**（面板「常驻 ON」，router 模式下等价于整个共享进程常驻）；面板「熄火」/「回收槽位」仍立即回收——常驻是「不因空闲被卸」，不是「杀不死」。
- 默认不存在「链式启动器」：不调用任何外部 exe 去拉模型、不注册系统服务、不写自启。
- **开机自启动（可选，默认关闭）**：在「设置 → 服务与接入 → 开机自启动」里开启；开启必须连续通过两个确认弹窗（后端还会校验 `boot/arm` 发出的一次性短时 token 与 `confirm: true`）。开启后写入当前用户 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\DshNpuBoot`（不写 HKLM、不建服务、不请求管理员权限），指向配置文件同目录的 `dsh-npu-boot.vbs`，由 `wscript.exe` 隐藏启动 `node.exe lib/boot-daemon.mjs --config <dsh-npu.json>`。
  - boot-daemon 读取同一份配置文件，要求 `bootAutostart: true` 且 `frontPort` 为固定端口（开启后也不能改成 0）；它运行完整的插件装配（supervisor / provider / 面板 API），自己持有 kill-on-close 的 Job Object，并按配置加载当前框架下所有已启用的模型槽位；日志在配置同目录的 `dsh-npu-boot.log`。
  - DSH 启动时若从 `http://127.0.0.1:<frontPort>/npu/boot/info` 检测到该服务，就不再启动本地 supervisor，而是把 DSH 面板同源请求代理到 boot 服务的 `/npu/panel/*`，provider 直接接该服务，agent 工具与同进程 `npu` 句柄读取它的状态并通过它点火。DSH 退出不会停止 boot 服务，也不会删除它的 runtime 端口文件。
  - 开启后如果当前 DSH 还在用本地 supervisor，本次会话继续由它处理；**DSH 退出时**会 detached 启动 boot-daemon（它等本地监听释放后接管，所以退出 DSH 服务也不会停）。之后每次登录 Windows 由 HKCU Run 启动同一份服务。启动探测会在配置开启时最多等 6 秒，避免 DSH 抢在 boot-daemon 前绑定端口、另起一份引擎。
  - 关闭会在一次确认后删除 Run 项、`dsh-npu-boot.vbs` 并把 `bootAutostart` 设为 `false`；已运行的 boot 进程继续服务到注销/重启，下次登录不再自动启动。若开机自启动已开启但 boot 服务未运行（例如启动任务失败），DSH 等待后回退到正常的本地模式。


## 模型目录（`mods/`）怎么放

**一个文件夹 = 一个模型**（1.9.75 起）。

```
<数据根>/mods/
  Index-Translate-2B-GGUF/          <- 文件夹名就是模型列表里显示的名字
    Index-Translate-2B.Q4_K_M.gguf  <- 主模型（文件夹里最大的非投影 gguf）
    Index-Translate-2B.mmproj-f16.gguf  <- 视觉投影，自动挂上，不会当成模型
    其他文件                          <- tokenizer / README / json 都会忽略
  Hy-MT2-1.8B-GGUF/
    Hy-MT2-1.8B-Q4_K_M.gguf         <- 纯文本，无投影
```

### 规则

| 项 | 怎么判 |
|---|---|
| 显示名 | **文件夹名**（换量化版本不用改配置） |
| 主模型 | 文件夹里**体积最大**的非投影 gguf；多量化并存时取最大，其余记在 `alternateMains` |
| 投影文件 | 文件名**任意位置**含 `mmproj`（`mmproj-xxx` / `xxx.mmproj-f16` / `xxx-mmproj` 都认），或 GGUF 架构是 `clip` |
| 投影归属 | 同文件夹内**不猜**——必然是它的；散装目录（不小心把 gguf 丢在 mods 根下）才按名字 + 多模态判断保守配对 |
| MTP 草稿 | 文件名含 `mtp` 的 gguf 不当主模型、不参与 mmproj 归属；同目录附带 `mtp-*.gguf` 时自动填槽位 `mtp`（优先与主模型同量化，多份时取最大） |
| 默认挂载 | **只要同目录附带 mmproj 或 MTP 就默认挂载**：`mmproj` / `mtp` 自动进槽位配置，embedding 槽位也适用；显式填的路径优先。`router-models.ini` 会写 `mmproj`、`model-draft`、`spec-type = draft-mtp`，单进程路径也自动追加对应参数 |
| 显存预算 | MoE 自动分层会把 `mmproj + mtp` 的文件大小计入附件预留（Qwen4 实测 2090MB 对应预算 12513→10423MB，n-cpu-moe 30→33） |

### 兼容

- `mods/` 根目录下的散装 `*.gguf` 仍然会扫（已有用户的模型无需搬家），显示名退回文件名。
- 根目录下的散装 `mmproj` **一个都不进列表**——没有主模型可配，收进来只会让用户点错。
- `mods/flm` 和 `mods/runtimes` 是保留目录，不当模型文件夹。

### 常见坑

**投影文件被当成模型**：旧版只认 `/^mmproj/i`（必须开头），于是官方的
`Index-Translate-2B.mmproj-f16.gguf`（mmproj 在中间）被当成 637 MB 的「模型」塞进列表。
1.9.75 放宽到任意位置都认，并且加了 GGUF 架构兜底。

**改了模型但 INI 没变**：改 `mmproj` / `ctx-size` / `n-gpu-layers` 这类**启动期参数**时，
必须重启 router 才生效。插件靠 `buildRouterSignature()` 比对 INI 内容来决定是否重启，
所以改完保存会自动回收该槽位，下次请求按新参数拉起。

## 模型怎么选

| 用途 | 模型 | 说明 |
|---|---|---|
| 通用对话 / 整理 | `qwen3.5:0.8b`（FLM） | 0.8B 中文稳，NPU 35 tok/s |
| 整段翻译 | `hy-mt2-flash:1.8b`（FLM） | 数字/日期/代码保真最好，1k 上下文 |
| 语义检索 | `embed-gemma:300m` | 挂在 chat 引擎上（`embed:true`），不单独起进程 |
| 代码 / 长文 / 混合主答 | `Qwen2.5-1.5B-Instruct-Q4_K_M.gguf` | GPU Vulkan，127 tok/s |

## 测试

```bash
node --test --test-isolation=none "test/*.test.mjs"   # 2026-12-22 采样 1570 项 node:test（6 项 skip）；完整源码仓库包含 test/ 与 bench/
```

> 为什么带 `--test-isolation=none`：本机沙箱下按进程隔离跑会 `spawn EPERM`（每个测试文件单独起进程被拒），
> 关掉隔离后在单进程内跑，语义不变。

面板测试不是截图对比：`test/client-harness.mjs` 用 `vm` + 极简 React/DOM 替身把 `client.js` **真实渲染**成树，
再断言交互状态机（CSRF / baseRev / 409 / 旧轮询不覆盖启动结果 / confirm 路由 / 卸载回收）。
其余套件在**临时目录**里建配置与数据根，不碰真实 `~/.dsh`；会真实 spawn 假模型进程、真实建 Job Object
（koffi 可用时）、真实探测已装 llama.cpp。若你只想验证 Job Object 一条：

```bash
npm run bench:job          # = node bench/job-proof.mjs
```

## 常见问题

- **面板提示「没找到 flm.exe」**：填绝对路径；FLM 便携版不在 PATH 是常态。
- **端口被占用**：插件会自动改用系统分配端口并在面板显示实际端口，不会崩。
- **ROCm 后端「能跑」但很慢**：大概率回退 CPU，看面板后端行里的 `--list-devices` 探测结果。
- **混合（AMD OGA）显示未就绪**：先点提示卡里的「一键部署 OGA 环境」（Python 3.12 / venv / wheel / 探测 / 回填全自动）；
  AMD Ryzen AI SDK 与 hybrid ONNX 模型包必须人工准备，进度面板会列「还差人工步骤」。也可以手工在
  「设置 → AMD OGA」填 Python / SDK 根目录 / 同一个 hybrid ONNX 模型包；
  面板会做静态检查与依赖探测，未通过时启动按钮保持禁用并给出原因。
- **局域网调用 401/403**：先在面板「设置 → 服务与接入 → 局域网访问」打开开关（会自动绑定本机 IPv4），
  再设 ≥16 字符的 `apiToken`，请求带 `Authorization: Bearer <token>`；Token 偏短时面板会就地提示。
- **局域网地址变了**：DHCP 换了 IPv4 后，重新打开一次「局域网访问」开关（或重启 DSH）即可重新探测。
- **面板提示局域网暴露风险**：「设置 → 服务与接入」里会说明当前暴露范围，按提示处理（设强 Token / 关闭局域网访问 / 补 koffi）。
- **换机器**：把 `dataRoot` 指到外置盘/旧目录即可，模型不搬家。

## 报告问题

- 一般 bug / 使用问题：GitHub Issues。
- 安全问题：请**不要**公开贴可利用细节，先通过仓库 Security 页面或私下联系维护者；本仓库接受「先修再披露」。

## 目录

```
index.js            入口（装配 + 生命周期，薄层）
client.js           面板（由 ui-src/* 经 npm run build:client 构建生成的单文件 React，五个页签）
lib/config.mjs      配置 schema v2 / 迁移 / 自愈 / 原子写 / revision
lib/cache.mjs       TTL + 单飞缓存（state 轮询不反复 spawn flm list / PowerShell）
lib/request-policy.mjs  Host/Origin/CSRF/confirm 校验
lib/panel-api.mjs   唯一路由表（面板 + 旧 /npu/* 别名）
lib/supervisor.mjs  引擎与代理（Job Object、空闲回收、鉴权）
lib/inference.mjs   六个框架的切换事务 / OGA 门控 / 运行配置快照
lib/backend-service.mjs  后端解析、硬件探测缓存、运行时/模型下载、删除到回收站
lib/oga.mjs         AMD OGA 环境与 hybrid 模型静态检查（无 SDK 时 fail-closed）
lib/oga-install.mjs AMD OGA 一键部署引擎（Python 3.12 / venv / wheel / SDK / 模型探测 / 回填，全部可注入测试）
lib/devices.mjs     多显卡设备映射（物理卡 ↔ Vulkan0/CUDA0 序号）、绑定环境变量、落卡日志解析（纯函数零依赖）
lib/oga-server.py   OGA worker（同一模型包 NPU prefill + iGPU decode，由 supervisor 托管）
lib/hybrid.mjs      旧请求级混合（1.5.0 起退役，仅保留给历史测试，2.0 移除）
lib/probe.mjs       健康自检（含 security / job / panel 三项）
lib/provider.mjs    DSH provider 注册 / 热重建
lib/framework-update.mjs  运行时更新检查与安装（强制校验和；含 Release 解析，供安装路径复用）
lib/latest-install.mjs    「安装即最新版」：先解析最新 Release，失败回退内置锁定版本（回退原因回传面板）
lib/startup-args.mjs      启动参数文件（可视化编辑，已接入 spawn）
scripts/deploy.mjs  部署器（dry-run / SHA256 比对 / 备份 / 自证 0 偏差）
scripts/oga-deploy.mjs  OGA 一键部署命令行（与面板同一引擎；--apply / --write-config / --json）
test/               当前 1570 项 node:test（含面板 vm 渲染工装 client-harness.mjs；数量随用例增长）
bench/bench.mjs     引擎基准；bench/bench-result.json 原始数据（含 1.4.0 前请求级混合的历史数据）
bench/job-proof.mjs Job Object kill-on-close 实证脚本
market/index.json   插件市场索引（format 1，需发布 Pages）
CHANGELOG.md        变更记录
```

## 许可

MITDS-1.0（MIT + Deep Seeking，`LicenseRef-MITDS-1.0`，作者 YarXVI；对合规用户比 MIT 更宽松，仅需保留署名并授予专利、商用、训练与蒸馏权限，按行为排除从事不良行为的主体，详见 [LICENSE](LICENSE) 与 [YarXVI/mitds](https://github.com/YarXVI/mitds)）。不含任何模型权重；模型由用户自行下载/授权。本插件不做联网推理，
除非用户显式配置云端 provider（与本插件无关）。
