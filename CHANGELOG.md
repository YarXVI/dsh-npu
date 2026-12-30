# 变更记录（CHANGELOG）

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 的结构，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。


## 未发布（2026-12-30）— 显存/内存饱和拦截、双框架自动调优重构与 Strata 更新修复

- **通用显存 / 内存饱和启动拦截（`2c2bb97`）**：
  - 新增框架无关的 `lib/resource-guard.mjs` 饱和启动守卫，在 `NpuSupervisor`（`beforeEnsure` / `beforeModelLoad`）、`ResourceLeaseManager`（`planPlacement` / `pump` / `acquire`，含零显存后端）与 `index.js` 生效；显存或内存触顶时直接拒绝拉起其他框架/模型（HTTP 507）。
  - 修复过期 GPU 缓存误锁、Router 槽位自拦截与 `lastError` 残留、`isZeroGpu` 异步探测、`minFreeVramMB` 对齐及 `sd-cpp` CUDA `gpuId` 等问题。
- **Strata / ONNX 模型库配套与 PTC 桥接加固（`f923512`）**：
  - 保留 Strata `tokenizer/`、Loop/DFlash/MTP 附属件、Engram 表及 ONNX `.onnx.data` 外部权重与子目录结构。
  - 支持跨框架固定槽位（`backendPinned`）、Strata 目录体积与显存/内存溢出估算、PTC 工具调用桥接修复（URL 注释保护、流式非 JS 代码块防卡死）与 Strata 冷启动 `applyStrataServeOverrides` 持久化。
- **Strata 自动调优与参数 UI 增强**：
  - 补齐 Qwen4 / Strata 真实内存与推理控制参数（`ram-keep-gib`、`conversation-cache-mib`、`kv-mode`、`vram-reserve-mib`、`prefill-batch`、`ple-io`、`prefill-cpu-share`、`kv-quant: q4_0/fp8`、`effort: off/xhigh`、`draft-vocab`），兼容换算遗留 `ram-budget-gib`。
  - 新增按模型家族自动隐藏冲突参数（Qwen4 / Ling / Hy4 / llama.cpp 稠密与嵌入槽位）；回填自动调优结果后高亮变更项、显示变更摘要跳转条、字段原值徽标与显存/内存占用标签。
- **llama.cpp 自动调优重构与原生适配接入**：
  - 接入原生 `llama-fit-params` 起点规划与逐设备显存估算；全链路支持 `--moe-cache-fit` 与 `--moe-cache-host-mib`（`lib/slot-params.mjs`、`lib/router-agent.mjs`、`lib/supervisor.mjs` 与 UI）。
  - 修复 `scripts/auto-tune.mjs` 评分公式在小模型上被 Prefill 反向主导的问题（改为相对归一化评分）、增加候选去重缓存、纯 GPU 稠密模型跳过 CPU `threads` 噪声扫描、压测显式传 `--fit off` 避免暗改参数、补全 `--mmproj` / `--no-mmproj-offload` / `parallel` / 部分 `-ngl` 透传、拦截 `embed` 槽位并清理孤立 MTP/MoE 写回键。
- **Strata 运行时更新退出码 7 与版本分裂修复**：
  - 修复 `strataUpdateFailureReason` 识别退出码 `7` 及 Strata 0.1.98 的 `NOT changed: a running Strata server...` 提示并保留真实错误行；在 `index.js` 中为 Strata 更新与 Strata 自动寻优增加双向并发互斥（HTTP 409）。
  - 修复 `probeStrata`（`detectStrataComponentVersions`）同时探测 Control 与 Engine 组件版本：当 Control 已更新但 Engine 仍停在旧版时不再误报「已是最新」，前端展示「更新引擎到 X」并在更新失败时提供「重试更新」按钮。
- **深度代码审计修复（9 项，1 P0 / 6 P1 / 2 P2）**：
  - **[P0]** 修复 `_forward()` 先自增 `slot.busy` 导致未加载 Router 槽位的 HTTP 推理请求 100% 绕过 `beforeModelLoad` 饱和拦截守卫（`lib/supervisor.mjs`）。
  - **[P1]** 修复 `checkSlotLaunchAdmission()` 将正在启动的目标槽位自身计入 `active.length > 0` 导致的误报 507（`index.js`）。
  - **[P1]** 修复 `startAutoTune` 取消后迅速重启的竞态覆写问题，以及启动寻优前未 `await strataSvc.stopAll()` 的问题（`index.js`）。
  - **[P1]** 修复 `setSlotArgs` / `renameSlot` 在 `saveConfig()` 之后调用 `sup._kill()` 导致返回 `killed: false, shared: []`（`index.js`）。
  - **[P1]** 修复 Strata 首次冷启动后仍使用旧 `configPath` 导致跳过 `applyStrataServeOverrides` 回写（`lib/strata-service.mjs`）。
  - **[P1]** 修复 `scripts/auto-tune-strata.mjs` 运行配置搜索优先级倒置、未使用 `strataPresetFor` 与未同步 `.slotargs.json` / `contextWindow`（同步修复 `scripts/auto-tune.mjs` 的 `contextWindow` 写回）。
  - **[P2]** 修复 `lib/router-agent.mjs` `buildPresetIni()` 覆盖可重复键（如多条 `--override-tensor`）与数组预设值的问题。
  - **[P2]** 修复 `lib/resource-lease.mjs` 零显存引擎异步 `sampleGpuLoad` 期间 `AbortSignal` 取消导致的租约泄漏。
- **文档重写**：
  - 完全重写 [README.md](README.md) 为 Hearthcore 4.0（`dsh-npu v0.1.0`）新版 GitHub 首页介绍（含 Mermaid 架构图、引擎矩阵、双框架调优、安全总表与折叠式进阶指南）。

## 0.1.0（2026-12-29）— 燧心 4.0 正式发布版（全面安全审查、全模态工坊与双镜像增强）

- **核心稳定性与安全加固**：
  - 下载器修复 `closing` 未定义崩溃，补全 `Content-Range` 校验与异常流回收；`flmHome()` 缓存按 `this.root` 隔离（`lib/backend-service.mjs`）。
  - SSRF/出网校验加固：`mirrorUrls` 分段编码不再误转 `/`，`isPrivateIPv6` 覆盖组播/NAT64/展开映射地址，`model-hub.mjs` 与 `framework-update.mjs` 统一经安全出网闸门与手动重定向校验（`lib/mirrors.mjs`、`lib/model-hub.mjs`、`lib/framework-update.mjs`、`lib/oga-install.mjs`）。
  - Router 槽位生命周期修复：`_ensureRouter` / `_clearRouterSlots(key, excludeSlotId)` 避免自取消并清理 `routerKey`，销毁前增加同组 `busy` 排空等待（`lib/supervisor.mjs`）。
  - Strata 原子安装与进程清理：增加 `.part` 原子写入、SHA-256 校验与安装互斥锁，`stopStrataServe` 改为 `execFileSync('taskkill', ...)` 清理进程树，修复 `cleanupOwned` TOCTOU（`lib/strata*.mjs`）。
  - 修复 `boot-daemon.mjs` 按 `bindHost` 推导 `probeHost`（解决 LAN IP / `::1` 启动探测失败），修复 `resource-lease.mjs` `evictAll` 串行化与 `hardExternalBlock` 快速 507，修复 `mcp-server.mjs` stdin EOF 退出与定时器泄漏。
  - 修复 `workflow-engine.mjs` `dataDir` 与 `ui-src/modals.js` `setError/setNotice` 引用错误；移除 `nvidia-smi` / `vulkaninfo` 的 `cmd /c` 包装并并行探测设备信息。
- **下载与 Strata 套件体验**：
  - 暂停下载后保留进度卡片（`dnp-download-progress`），支持「继续下载 / 取消并清理 `.part` & `.meta`」，通过 `.cache/paused-download.json` 跨重启持久化，并实时展示 MB/s、线程数与 ETA。
  - 新增 Strata / GGUF 套件选择面板（`dnp-hub-bundle-opts`）：可自由选择 NG/PLE 精度（Q8 / Q4），默认勾选 MTP 模块，可选 Vision 视觉模块。
- **工坊与多模态增强**：
  - ASR 支持非 WAV 音频自动经 `ffmpeg` 转码（`lib/tts-service.mjs`）；`sd-cli` 输出实时生图/生视频步数进度（`lib/image-service.mjs`、`lib/video-service.mjs`、`ui-src/studio.js`）。
  - 项目资产库新增单项目与总磁盘占用统计、媒体预览缓存破坏参数 `&v=<updatedAt>`，以及两段确认的「清理已结束」一键清理入口（`workflow/prune`）。
  - 诊断页新增 `bootLog` 折叠日志，概览槽位卡片新增 `diagnoseSlotError` 故障诊断与一键操作，参数弹窗增加行内错误横幅，轮询瞬断改用轻量 `dnp-reconnecting` 提示，设置页改为脏键增量保存并持久化 60 点遥测曲线与 `selectedGpuId`。
- **测试回归保障**：
  - 新增并扩展 `npm run test:v4` 回归套件，覆盖多轮审查修复（`audit-fixes-20261225-r3`、`audit-fixes-20261226-r4`、`audit-fixes-20261228-r6..r17`）、下载安全与断点续传、ModelScope 双镜像、mmproj/MTP 参数、Router 存活与空闲回收、MCP 服务、Strata、OGA 与开机自启动等核心用例。
- **2026-12-28～2026-12-29 发布前全面审查与 0.1.0 定稿**：
  - 版本号规范化为合法 SemVer `0.1.0`（同步 `package.json`、`ui-src/constants.js`、`client.js`、`README.md` 与 `CHANGELOG.md`）。
  - R6–R17 安全与稳定性加固：补全全服务 Windows UNC `statSync` 拦截（含 `index.js` 与 `lib/tts-service.mjs`），加固 SSRF/重定向链路校验，统一 `CONFIRM_ROUTES` 确认路由列表。
  - 新增 ModelScope（阿里魔搭）双镜像搜索与文件树解析，补充 `Success: false` 业务错误直抛、`303` 重定向 `PUT -> GET` 切换与非 JSON 响应快速失败；补全断点续传与限速配置。
  - 启动参数弹窗支持模型真实上下文上限与条件化 mmproj / MTP 挂载；清除 UI 占位符中的本机硬编码路径。
  - ASR 自动转码增加 22 MB 体积上限保护（避免解压后触发上游 413）。
  - 完成发布前多轮深度代码审查（Batch 1–6）：补齐 `load-mode` 参数转译与 `cpu-moe` 前后端同步、`slotBackendModal` 自动跟随解绑、Windows 启动日志同步轮转、TTS/ASR 微任务提交与中止保护，以及全模块动态导入与路由完整性校验。
  - 前端 UI 升级为明日方舟 / PRTS / 终末地工业化视觉主题（100% 派生自宿主 `--dsw-*` token 与 `color-mix()`，零裸色、原生跟随深浅色切换；新增 PRTS 遥测条、切角指挥舱、斜向警示条纹、编号 `01`–`05` 分段页签与分段 LED 进度条）。
  - 统一分层运行池按当前计算基底与已选硬件严格过滤显示，未选中或无对应环境硬件自动隐藏。
  - 修复魔搭（ModelScope）搜索模型后文件列表为空的 bug：按筛选类型自动补全量化关键词、`filter='all'` 并行补查 GGUF 并优先排序、`master` 分支 404 自动回退 `main`，并增加纯原始权重仓库说明与「搜索同名 GGUF 量化仓库」一键引导（`lib/model-hub.mjs`、`lib/mirrors.mjs`、`ui-src/*`）。
  - 许可协议切换为 **MITDS-1.0（MIT + Deep Seeking，`LicenseRef-MITDS-1.0`）**：对合规用户比 MIT 更宽松（仅需保留署名，显式授予专利、商用、训练与蒸馏权限），按行为排除攻击开源与不对称封锁的主体并支持 30 天自动恢复（详见 `LICENSE` 与 `https://github.com/YarXVI/mitds`）。

## 1.9.135（2026-12-23）— 侧边栏区分 prefill（预填充）与 decode（生成）阶段

- **后端阶段跟踪**（`lib/supervisor.mjs`）：每个转发请求在 `slot.activity` 中记录阶段。
  流式请求（`stream:true`）在收到第一个**内容/思考/tool 增量**前算 `prefill`（注意到首个 SSE 块可能是
  role-only，不算 decode），之后算 `decode`、累计 token 数并按窗口算 `tps`；非流式请求标 `working`
  （逐 token 阶段不可观测，不编造）；请求结束/中断即清除。`status()` 每个槽位新增
  `phase / phaseMs / tps / tokens`。
- **`/load` 透出**（`index.js`）：槽位视图与 `currentModel` 均带上述四个字段；侧边栏每 2 秒拿到最新阶段。
- **侧边栏呈现**（`client.js`）：
  - 展开态 pill：预填充 = 琥珀色「预填充 3.2s」+ 走动底条；decode = 绿色「42 tok/s」+ 按速度伸缩的底条，
    hover 显示已生成 token 数；模型加载 = 紫色「装填中」；非流式 = 蓝/heat 色「推理中」。
  - 左侧圆环：预填充 = 琥珀 32% 弧旋转；decode = 按 tps 变色的脉冲环 + 弧长随速度变化；
  - 收起态状态点同样按 `data-phase` 区分琥珀（prefill）与绿色（decode），`prefers-reduced-motion` 下动画关闭。
- 测试：新增 `test/phase-prefill-decode-1233.test.mjs`（4 项，含假流式引擎端到端：
  prefill → decode+tps → 清除；非流式 working），完整套件 1594 项 1568 pass / 20 既有环境失败 / 6 skip。

## 1.9.134（2026-12-23）— 修复侧边栏「当前模型」尾随状态不显示

- **根因**：`sidebar.panellist.trailing` 由 sidebar 的 `sidebar.panel.trailing` 工厂声明，而该工厂在
  `sidebar.panel.icon`（声明 `sidebar.panellist`）**之后**才注册。客户端原先在 `sidebar.panellist`
  的 `inject` 回调里直接 `register` trailing，此刻该槽位尚未声明，`SlotCore.register` 抛
  `slot "sidebar.panellist.trailing" is not declared`，又被 `catch { stopTrail = null }` 静默吞掉，
  因此重启后右侧仍只有图标和「NPU」文字。
- **修复**：`sidebar.panellist.trailing` 改为单独的 `ctx.slots.inject('sidebar.panellist.trailing', ...)`，
  等该插槽声明后再注册，并与主面板/图标注册合并到同一个 `ctx.effect` 清理链。
- 补充 `test/sidebar-model-loader-1233.test.mjs` 的注册方式断言；`test/client.test.mjs` 卸载断言仍要求
  trailing → panellist → main 的回收顺序。

## 未发布（2026-12-22）— 开机自启动（默认关闭，两次确认）

- **默认关闭的开机自启动**：「设置 → 服务与接入」新增入口。开启必须连续通过两次确认弹窗：
  第 1 次确认调用 `boot/arm`，只发一个 2 分钟有效的一次性 token；第 2 次确认才用该 token 调 `boot/enable`，
  后端同时要求 `confirm: true`。任一步取消零写入；缺 token、过期、未带 confirm 都会被拒绝。
- **独立于 DSH 生命周期**：开启后写当前用户 `HKCU\...\Run\DshNpuBoot`（不写 HKLM、不建服务、不请求管理员权限），
  指向配置文件同目录的 `dsh-npu-boot.vbs`，由 `wscript.exe` 隐藏启动 `node.exe lib/boot-daemon.mjs --config <dsh-npu.json>`。
  boot-daemon 读取同一份配置，要求 `bootAutostart: true` 与固定 `frontPort`，运行完整插件装配，
  创建自己的 kill-on-close Job Object，并按配置加载当前框架下所有已启用模型槽位；日志在配置同目录 `dsh-npu-boot.log`。
- **DSH 打开时不再重复起服务**：`/npu/boot/info` 提供身份/端口探测；检测到 boot 服务后 DSH 不启动本地 supervisor，
  provider 接该服务、DSH 面板同源请求经代理转到 `/npu/panel/*`，agent 工具与同进程 `npu` 句柄读取缓存状态并通过它点火。
  DSH 退出不调用 boot 服务的 dispose/stop，也不清掉它的 runtime 端口文件。
- **开启后本次退出即常驻**：DSH 在本地模式退出时若 `bootAutostart` 已开启，会 detached 启动 boot-daemon（最多等本地端口释放 10 秒后接管），所以关闭 DSH 后服务仍可用；DSH 下次启动会轮询 6 秒等待 boot 服务再决定代理还是本地启动，避免抢端口另起一份。
- **关闭与回退**：关闭需一次确认；删除 Run 项与 `dsh-npu-boot.vbs`，并把 `bootAutostart` 设为 `false`。
  当前 boot 进程继续服务到注销/重启，下次登录不再自动启动。若配置已开启但 boot 服务未运行，DSH 按正常本地模式启动。
- **审查修复（同日）**：
  - bootExternal 下经面板改配置后，DSH 本地 store / provider / 代理端口不同步（尤其改 `frontPort` 后旧端口关闭、代理永久失联）：
    现在轮询 state 的 rev 变化时重载 store、更新 sup 的端口/主机 opts 并 `applyRuntimeConfig()`；若旧端口已关闭则读磁盘配置发现新端口。
  - bootHost 的面板 API 监听与 `rebind` 同一端口：改端口时 `closeAllConnections()` 会把 saveConfig 响应掐断（socket hang up）；bootHost 的 rebind 延迟 300ms 先写响应。
  - 两个 boot-daemon 竞争时，后启动的实例可能把前者 `/npu/boot/info` 当成自己“就绪”：启动前探测已有实例，就绪校验要求 pid === 自己；DSH 也校验 configFile 匹配。
  - boot-daemon 用 node.exe 启动时 `process.resourcesPath` 不可用，Job Object 原本会关闭：新增 `resolveBootKoffiPath()` 按 DSH 安装目录定位内置 koffi，enable 与 DSH 退出交接都显式传 `--koffi`（实测 jobObject=true）。
  - `removeBootEntry()` 原本把 `reg delete` 的任何失败都当已移除：现在先确认 Run 项，删除失败返回 ok:false，不把配置置为关闭而留下残留启动项。
  - 开启开机自启动后把 `frontPort` 改成 0 会让 boot-daemon 下次登录直接失败：`saveConfig` 在 `bootAutostart=true` 时拒绝 0/非法端口并提示先关闭自启动。
  - 两次确认弹窗的 `boot/arm`、`enable`、`disable` 请求失败时关闭弹窗，避免业务错误提示只显示在遮罩后的页面顶部而用户看不到。
  - 关闭自启动后 boot-daemon 仍会运行到注销/重启；此前重开 DSH 只看 `bootAutostart` 开关，会忽略它并另起本地 supervisor 抢端口。现在无论开关真假都探测 `/npu/boot/info`：开启时最多等 6 秒，未开启时只试一次（不会拖慢正常启动）；端口上有非 boot 响应也立即回退本地。
  - **全功能实测修复（同日）**：真实 UI 两次确认启用→HKCU Run/VBS 写入，经 DSH 插件卸载触发 stopAll 交接后 boot-daemon 接管 47300。实测发现 `ensure(warm:true)` 首次调用时 `s.starting` 尚未清空，`_warmRouterModel` 因 `status().starting===true` 静默返回 false；且 `slot/warm` handler 与 bootHost 加载循环未传 warm，结果只起 router、5 个槽位全部 unloaded（agent `npu_run` 的“已开始后台加载”也是空转）。
    已修：`ensure` 等在 starting 完成（finally 清空 `s.starting`）后再触发 warm；`slot/warm` 与 bootHost 循环都传 `warm:true`。实测 5 个槽位全部真正触发加载；16GB T4 按 router 内存策略驻留 3 个（translate/organize/chat），其余首次请求按需加载。
    同次实测还验证：真实 UI 关闭自启动→删除 Run/VBS、配置回 false（boot-daemon 继续到注销）；bootExternal 下 Provider 刷新、`npu_roles` 读真实状态、boot 面板 `/v1` 真实 chat 请求成功（translate 返回“你好，世界”）。
- **测试**：新增 `boot-autostart-20261222.test.mjs`（8 项：配置默认关闭/归一化、node.exe 查找、Windows quoting、koffi 定位、VBS/注册表安装移除及删除失败用注入假 reg 不写真实注册表）
  与 `boot-autostart-ui-20261222.test.mjs`（3 项：首弹窗不写盘/取消零请求、arm → 第二弹窗 → enable 带 token+confirm、关闭确认）以及 `boot-warm-first-ensure-20261222.test.mjs`（2 项：首次 warm 的 starting 时序回归、slot/warm + bootHost warm 接线）。
  完整套件 **1562 项：1556 pass / 0 fail / 6 skipped**（后续 12-23 新增附件测试后为 1567 项，见下节）。另用临时配置端到端验证：独立 boot-daemon 的 `/v1/models` 与 `/npu/panel/*`、
  DSH bootExternal 面板代理/Provider 注册/退出不杀 boot 服务、DSH 退出后自动交接 boot-daemon 且 `/v1/models` 可用、以及真实 HKCU Run 的 arm→enable→disable 清理流程（测试后已移除注册表项）；wscript 隐藏启动 VBS 实跑成功。

## 未发布（2026-12-23）— 附带的 mmproj / MTP 默认挂载

- **默认挂载模型附件**：同一模型目录发现附带 `mmproj` 就自动填槽位的 `mmproj`；发现 `mtp-*.gguf` 就自动填新字段 `mtp`。用户显式写的路径优先。之前「embedding 槽位不自动挂 mmproj」的特例按用户要求取消，并且自动识别为 embedding 的槽位不再清空 mmproj / `--mmproj`；`publicSlot` 投影 `mtp`，配置事务会把归一化后的附件字段落盘。
- **修 mmproj 被 MTP 顶掉**：`findSiblingMmproj()` 过去把同目录的 `mtp-…gguf` 当成另一份主模型，`main+mmproj+mtp` 被误判成散装多主模型 → 名称启发式又因 Qwen4 不含多模态词而返回空。现在 `mainNames` 排除 MTP，`scanMods` 同时返回 `mtp` 路径，按同量化优先/最大文件兜底选择。
- **MTP 默认生效**：`routerSlotProjection` 白名单加 `mtp`；`buildPresetIni` 为有 MTP 的段写 `model-draft = <mtp路径>` + `spec-type = draft-mtp`（本机 llama-server b13097 实测接受）；单进程 supervisor 自动追加 `--model-draft … --spec-type draft-mtp`，`mtp` 进入 `launchFields` 启动签名（切换后自动重启加载）。
- **全功能重测又修：附件显存要进 MoE 预算**：自动挂上 Qwen4 的 mmproj(861MB)+MTP(1229MB) 后，`planMoeOffload` 仍只按主模型大小算 → bootHost 5 个模型同时 warm 时 chat 报 HTTP 500（failed to load，…显存不足）。新增 `extraMB` 输入并扣掉 `slot.mmproj`+`slot.mtp` 大小（本机 2090MB），n-cpu-moe 从 30 → 33；重测 5 个槽位预热不再 500，chat/organize 驻留。
- **真机验证（2026-12-23）**：真实配置经重载后 5 个活跃槽位的 mmproj 全部自动配上（memory、chat 也补上），chat 自动带上 mtp；真实 boot-daemon 交接 + 5 槽位预热后 chat 无 lastError，向其发 `/v1/chat/completions` 返回 200「OK」且 `timings.draft_n=3`（MTP 确实参与投机解码）；mmproj 全部被 llama-server 接受。测试后恢复为本地模式并落盘附件字段。
- **测试**：新增 `model-attachments-default-20261223.test.mjs`（5 项：扫描 main+mmproj+mtp、normalize embed/chat 默认挂载、router INI 的 model-draft/spec-type、单进程启动接线、MoE extraMB 预算），并按新默认更新旧「embed 不挂 mmproj」断言。完整套件 **1567 项：1561 pass / 0 fail / 6 skipped**（后续修 pinned 422 的两项回归后为 1570 项，见下一节）。


### 修复（2026-12-23）— 明明没有 Ling 槽位，点「启动推理」却报 422 Ling-3.0

- **现象**：调用表 5 个槽位（vision / translate / memory / organize / chat）都在，点「启动推理」却提示「未找到已安装的 GGUF 模型：…Ling-3.0-tiny-abliterated-APEX-I-Compact.gguf」。
- **根因（旧 pinned 残留）**：`config.pinned.llamacpp-cuda` / `llamacpp-vulkan` 还留着单模型时代的 Ling-3.0 路径，文件早已删除且没有 Ling 槽位。`selectionFrom()` 把 `pinned` 放在 picks 首位，`startSelected()` 把它当 `model` 发给 `/backend`；`switchBackend()`/`candidate()` 又把显式 model 当成用户要切过去的新模型，`service.find` 找不到 → 422。并不是调用表里的 5 个槽位有 Ling。
- **修复**：
  - `client.js`：llama.cpp 同族已有启用槽位时，「启动推理」/「切换框架」不再带单个 `model`（由槽位列表决定），避免把旧 pinned 当显式选择发走。
  - `lib/inference.mjs`：llama.cpp 的 pinned 先验（能对上既有槽位或文件还在才用）；失效则走 `fallbackModelFor` 用现有槽位。旧页面仍回传 `model === 旧 pinned` 时也按无显式 model 的槽位 fallback 处理（新选的模型不会误吞）。
  - 真机重载后执行 `POST /npu/panel/backend {id:"llamacpp-cuda", load:true}`（不带 model）返回 200，`pinned.llamacpp-cuda` 被更新为实际槽位模型（LFM3 vision），4 个 LLM 槽位和 1 个 embed 槽位一个没丢。
- **测试**：新增 `stale-pinned-start-20261223.test.mjs`（前端多槽位启动不带 stale model）与 `inference-manager.test.mjs` 两条（无 model 回退；旧页面回传 stale pinned）。完整套件 **1570 项：1564 pass / 0 fail / 6 skipped**。

### 方案 A（2026-12-23）— DSH 思考强度：adapter 声明 reasoning efforts 并映射 enable_thinking

- **现象**：Qwen4 在 DSH 会话窗口不显示思维链。
- **根因**：`_forward` 在调用方未表态时对所有非 Strata 槽位默认注入 `chat_template_kwargs.enable_thinking:false`（1.9.38 防小模型空回答）；DSH 的 adapter 在槽位 `think:true` 时不发任何 thinking 字段、不声明 reasoning 元数据、也不转发 `GenerateOptions.reasoningEffort`，于是 Qwen4 的思考被代理默认关掉，响应只有 `content` 没有 `reasoning_content`。1.9.129 只豁免了 Strata。
- **修复（DSH 契约层，不改代理默认）**：
  - `lib/provider.mjs`：新增 `supportsRequestReasoning` / `reasoningMetaFor`。llama.cpp 家族对话槽位在 `think !== false` 时声明 `reasoning: { efforts: [off, on], defaultEffort: 'on' }`（efforts 从最省到最强排序）；`think:false`、Strata（仍由 `--thinking` 预设决定，保持 1.9.129 原样放行）、FLM 不声明。槽位 `think` 的语义显式化为「默认是否开启思考」。
  - `lib/adapter.mjs`：`resolveModel` 返回 reasoning 元数据（拷贝，不让宿主拿到内部引用）；`stream` 把 `options.reasoningEffort`（缺省用 `defaultEffort`）映射为 `chat_template_kwargs.enable_thinking`（off→false / on→true），放在 `extraBody` 之后合并、保留其它模板参数。请求带上显式开关后，代理走「尊重调用方」分支，不再被压成 false。Strata/FLM 等无元数据的模型不发该字段，行为不变。
  - 宿主标题生成等一次性调用取 `efforts[0]='off'`，不会去思考；第三方 OpenAI 客户端不传 `enable_thinking` 时，代理默认规则照旧（非 Strata 默认关）。
- **测试**：新增 `test/reasoning-effort-1223.test.mjs` 9 项（元数据形状与默认档、llama.cpp 全变体、think:false/Strata/FLM 不声明、`enableThinkingFor` 档位解析、resolveModel 拷贝、请求体默认 true / off false / on true、extraBody 合并、无元数据不发开关、adapter→代理→上游端到端：静默请求上游收到 true 且 reasoning 块到达宿主、显式 off 不被代理覆盖）。
- **验证**：新测试 9/9 pass；完整套件 1579 项：1553 pass / 20 fail / 6 skipped。20 项失败全部在 archive-slip / download-safety / runtimes / round* 的 tar/zip 安装用例，报错为 Windows 本机 `tar: Cannot connect to C: resolve failed`（GNU tar 把 `C:\...` 当远端主机），与本改动无关的既有环境问题。
- **启用**：DSH 插件运行在宿主进程内，需重启 DSH（或重载插件）才能加载新 adapter 代码；模型选择器里「本机 NPU」下的 Qwen4 将出现思考档位（默认「开启思考」），新会话即显示思维链。

### 修复（2026-12-23）— 启动参数弹窗回显当前生效值 + 新增 MTP / ngram 查找表等参数

- **现象**：模型「启动参数」弹窗里下拉/输入项大多显示「无」，没读出当前生效参数；缺少 MTP 草稿数、ngram 查找表位置等重要新参数。
- **回显修复**：
  - `lib/slot-params.mjs` 新增 `parseCliParams()` / `effectiveParamsOf()`：按真实生成优先级（全局启动模板 + KV 默认值 < 槽位 args 模板 < contextWindow < preset < extraArgs）算出每槽位当前生效参数（识别长短选项、`-x=v`、负数值，只认参数表白名单键）。
  - `lib/config.mjs` 的 `publicConfig` 支持 `effectiveForSlot` 钩子，把 `effective` 挂到 llama.cpp 槽位（`index.js` state 注入；读不到启动参数文件时退回原形状）。
  - `client.js` 弹窗加载时解析命令行 `extraArgs` 作为预览覆盖（extraArgs > preset > effective），未单独设置的项以灰字显示当前生效值（悬浮提示来源：「来自命令行参数」/「全局/自动值」）；仅显示不回写。
  - 保存时只对**用户改动的键**清理命令行里同名旧 flag（命令行为空不丢；未改动的其它 flag 原样保留），避免「extraArgs 优先级更高导致表单改了不生效」。
- **新增参数**（前后端参数表同步）：
  - 新增高级分组「投机解码与查找表」：`spec-type`、`spec-draft-n-max`（MTP 草稿 token 数）、`spec-draft-n-min`、`spec-draft-p-min`、`spec-draft-sampling`、`lookup-cache-static` / `lookup-cache-dynamic`（ngram 静态/动态查找表 SSD 路径）。
  - 进阶性能补充：`threads-batch`、`moe-cache-mib`、`moe-cache-cpu-share`、`ctx-checkpoints`（整数/范围校验同步到后端 `normalizePreset`）。
- **测试**：新增 `test/args-echo-effective-1231.test.mjs` 6 项（新键白名单与范围校验、命令行解析、effective 优先级、publicConfig 钩子、INI 生成、UI 真实渲染回显 + 改动清理旧 CLI flag）。完整套件 1585 项：1559 pass / 20 fail / 6 skipped（20 fail 仍是既有的 Windows GNU tar/解压环境问题，涉及 archive-slip/download-safety/runtimes/round*，与本次无关）。
- **生效**：面板 UI/后端由 DSH 宿主与 boot 服务（startup 自启守护）分别加载；需重启 DSH（及其 boot 服务）后新弹窗代码与 `effective` 字段才生效。

### 功能（2026-12-23）— 侧边栏 NPU 状态重设计：当前模型装填 + 负载/状态融合动画

- **右侧新增「当前模型」尾随状态**（`sidebar.panellist.trailing`，绑定 `PANEL_ID`）：
  - 展开态：`[状态点] 模型短名 [填充条] [标签]`。模型名取 GGUF 文件名前 3 段并截断（如 `Qwen4-35B-A3B`）；加载中显示走动的装填条 +「装填中」；推理中显示按负载强度填充的强度条 + 百分比（无利用率数据时显示「推理中」）；就绪只留绿点+模型名；未加载显示灰态「未加载」。悬浮 title 给出完整模型名与状态。
  - 收起态（`wide=false`）：只渲染 6px 状态点，按状态着色（装填=品牌色快闪、推理=蓝色呼吸、就绪=绿、空闲=灰），不占文字空间。
- **左侧圆环重设计**（保留 `LoadRing` / `loadTone` 契约与 7 档宿主 token 配色）：
  - 状态机 `glyphStateOf`：`idle / loading / busy / ready / unknown`，来自 `/load` 的 `currentModel.state` + `running/busy/util`。
  - 空闲：灰底环 + 空心点；**装填中**：30% 弧高速旋转 + 中心点（无假百分比）；**就绪**：外圈呼吸环 + 实心点；**推理中**：弧长按 util（无 util 时 30% 旋转）+ 外圈呼吸环，呼吸周期随负载强度加快（负载越高越快）；热/高/中/低档沿用原语义色。
  - 新增 CSS 动画 `dnp-ring-pulse` / `dnp-side-fill` / `dnp-side-blink`，全部用宿主 `--dsw-alias-*` token，且 `prefers-reduced-motion` 下关闭；无 `!important`。
- **后端 `/load` 扩字段**（`index.js`）：`slots[]` 增加 `model/name/role/alias/loadState/starting/loadMs/state`；顶层新增 `currentModel`（按 busy > loading > ready > idle、chat 角色优先选出，含 `name/state/busy/loadState/loadMs`）。前端有 `currentModel` 时直接用，缺失时按 `slots` 兜底。
- **测试**：新增 `test/sidebar-model-loader-1233.test.mjs` 5 项；同步更新 `client.test.mjs` 的注册/卸载清单（新增 trailing 槽位）。完整套件 1590 项：1564 pass / 20 fail / 6 skipped（20 fail 仍是既有的 Windows GNU tar/解压环境问题）。
- **生效**：需重启 DSH 重新加载 `client.js` 与宿主插件（`/load` 新字段由 DSH 宿主本地 supervisor 提供）。

## 1.9.132（2026-12-20）— 「清晰界面」前端重设计

- **发布包**：版本 1.9.132；npm `files` 白名单收敛为运行时、文档与语言包（不再把 test / bench / scripts / market 带进 npm 包），与干净发布包 zip 的口径一致。


- **概览重排为任务流**：服务主卡 → 模型清单 → 可展开的「运行框架与硬件 / 性能与遥测」。首屏不再并排塞入
  全部框架单选、引擎与硬件、五格遥测；顶部英文指标（FRAME / PORT / SLOTS / HEALTH）与底部命令栏一并移除。
- **模型 / 设置分区**：模型页改为「已配置 / 模型库 / 运行时」，设置页改为「服务接入 / 性能与设备 /
  运行环境 / 更新与诊断」；一次只看一组，切区不丢未保存草稿。模型库不再暴露失真的总数。
- **诊断去重叠**：单列排版；运行详情默认收起，展开时才读取诊断 JSON 与日志；自检和问题项保持在最上面。
- **复核补充**：就绪时的大标题由「本地模型已就绪」改为「已有 N 个模型可用」（1/5 就绪不会看起来像全部就绪）；
  「停止推理」按钮改叫「停止服务」，它停的是整个推理服务而不是当前生成。
- **文案与状态**：槽位用途显示中文用途名；已保存框架、按需启动与模型就绪数改为简洁的信息行；
  「加载其余 N 个模型」现在如实说明这是 switchBackend(load:true) 的真正预热（会加载全部槽位），不再写成「登记但首次请求才加载」；
  主卡写明「未加载的模型会在首次调用时自动加载」；
  启动回执只列用途名（最多 3 个）而不是把 6 条完整模型路径塞成遮屏文本墙；模型未加载时仍按 `loadState` 显示
  「未加载 / 模型加载中 / 已就绪」，不显示假绿灯。
- **视觉与可访问性**：新增 `V2_CSS` 覆盖层（只用宿主 `--dsw-*` token，不写 `!important`、不接管深浅色），
  系统字体、统一字号/间距与圆角；native `details` 折叠、`aria-pressed` 分区按钮、960px 版心与 700px 响应式断点。
- **测试**：重写 1.9.117 三栏布局测试为 2.0 单列/分区布局契约，新增 `ui-redesign-20261219.test.mjs`
  （启动回执、设置草稿保留、插件指引折叠、模型数量一致），并同步更新过时的页签文案 / 根节点选择器断言。


### 第二轮反馈（同日）— 更新入口、宽度对齐与状态动效

- **运行时更新收拢在一张卡**：llama.cpp 与 Strata 的更新入口现在都在「设置 → 更新与诊断 → 运行时更新」。
  Strata 行显示当前版本、已安装 / 更新中 / 更新失败 / 已更新标签；运行中显示真实阶段与百分比进度条，失败就地给原因与「更新」重试按钮。
  「模型 → 运行时」的 Strata 行只保留「安装其他版本 / 重新探测」，不再在另一页重复放更新按钮；相关的更新进度 testid 与交互不变。
- **宽度对齐**：旧的 `[data-layout="settings"]` 还残留 `align-items:start`，比 V2 的 `align-items:stretch` 优先级高，
  导致设置页各卡「按内容收缩」——「启动参数与诊断」比前面的「运行时更新」窄一截。现在 `.nui-page.dnp-v2 .nui-cols[data-layout]`
  以更高优先级强制 stretch + width:100%，直接子区块和卡片铺满同一内容宽度。
- **运行状态与进度动效**：主卡在加载 / 切换 / 停止 / 任意 pending 操作期间显示顶部活动进度线；pending 提示带旋转指示器；
  `data-busy` 的模型槽位换成转动环；就绪状态点做呼吸扩散；真实百分比的进度条平滑推进并带流光，未知总量继续用滑片；
  页签与子分区切换有 180ms 淡入。全部新增 `dnp2-*` keyframes，并在 `prefers-reduced-motion` 下关闭。
- **测试**：新增 [ui-progress-20261219.test.mjs](test/ui-progress-20261219.test.mjs)（5 项：同一更新卡、唯一 Strata 更新入口、
  真实百分比进度与禁用态、忙/闲主卡与槽位动效标记、CSS 动效与 reduced-motion / 宽度对齐规则）。
  完整套件 **1530 项：1524 pass / 0 fail / 6 skipped**。


### Strata 更新假卡住排查（2026-12-19 晚）

- **现象**：点了 Strata 更新后，卡片长期停在「更新中：读取签名更新源…」，百分比不涨。
- **根因一（显示）**：新版 Strata 下载行是 `downloading the engine for inkling2 0.1.83: 60%`，
  而 `strataUpdateProgress` 的旧正则只认 `downloading engine ...`。未知行走 `line` 兜底，
  `phaseLabel` / `percent` 一直保留「读取签名更新源」/ null → UI 看起来卡死（实际文件仍在增长）。
  修：正则接受可选 `the` 与 `for <target>`，并去掉 `for` 显示；客户端新增 `strataUpdateDisplay()`
  对最新 `line` 兜底解析，旧状态对象也能立刻显示正确百分比。
- **根因二（超时）**：该网络经 gh-proxy 下载只有约 20–45 KB/s；15 分钟硬上限第一轮在 50% 时杀进程，
  第二轮从 50% 断点续传，22:43 到 70%、22:44 到约 73%。
  `updateStrata` 的默认总上限从 15 分钟放宽到 45 分钟（显式传 `timeoutMs` 的调用/测试不变）；partial 文件继续用于续传。
- **测试**：新增两条回归（真实新版日志行→ phase download、percent 60；phaseLabel 陈旧的 state 也能按 line 显示 60%）。
- **最终结果**：重载插件应用新解析器/时限后重试，于 23:47:25 完成：Strata 升至 **0.2.35**（Control 0.1.75→0.1.85、inkling2 引擎 0.1.81→0.1.83、Qwen4-35B-A3B 引擎 0.1.79→0.1.85）。从 23:19:32 起耗时约 28 分钟；期间也从 51.3MB 的旧分片续传到完成并测试了层加载。

### 2026-12-20 — 发布前最终复查与收尾

- **更新提示只在确认有新版时出现**：运行时更新卡统一按钮文案为「安装更新」；后端新增 Strata 最新版检查
  （`fetchStrataLatest` + `updates.strata`）；未检查、检查失败或已是最新都不显示可点的更新按钮，避免把「未知」当「有更新」。
  Strata 已是最新时显示「已是最新」，更新完成后先保留 10 分钟回执再回到最低噪音状态。
- **下载与检查默认国内镜像，失败自动回退备用镜像**：llama.cpp / FLM 的版本检查和下载、Strata 版本检查/安装/更新、
  `installLatestLlama` 的内置回退地址，默认按 `settings.updateMirror`（留空=国内镜像）→ 备用 `hk.gh-proxy`；
  只有显式 `off` 才直连 GitHub，自定义镜像优先。`STRATA_FEED / STRATA_UPDATE_FEED` 同步指向同一下载镜像。
- **启动参数与诊断补上 Strata**：启用的 Strata 槽位会由模型参数与全局设置生成一行只读摘要（含 `--model-path`、`--context`、
  `--thinking`、`--backend`、`--gpu` 等），与 llama.cpp 文件模板并列显示；无 Strata 槽位时不伪造。
- **Strata 跨厂商切换 GPU**：切 Strata 后端时按目标厂商迁移物理卡绑定（如 NVIDIA 的 `--gpu 1` → AMD 自动改为 `gpu0` / 清空为自动），
  不再把另一家厂商的卡序号照搬；Cuda/HIP/SYCL 之间来回切换后诊断摘要保持一致。
- **文档与素材**：README 的页签/入口/测试数量等过期说明已同步；新增 4 组测试文件
  （`update-button-availability-20261220`、`all-domestic-mirror-20261220`、`startup-strata-summary-20261220`、`strata-switch-gpu-20261220`）。
  当前完整套件 **1549 项：1543 pass / 0 fail / 6 skipped**；所有 JS/MJS 语法检查通过。

## 1.9.131 — 自检去重：安全提示与真正的自动修正分开

- `normalizeConfig()` 新增独立的 `securityNotices` 派生字段：局域网公开但无 Token（包括「局域网免 Token（仅推理）」）、
  apiToken 过弱等安全/暴露面提示只进入 `securityNotices`，不再写入 `configWarnings`；
  端口非法回退、失效路径清理、占位 token 清理、旧 bindHost 迁移等真正的自动修正仍留在 `configWarnings`。
- 自检「访问控制」项优先读取 `securityNotices`：同一局域网免 Token 暴露只在「访问控制」显示一条 `warn`，
  「配置文件」项恢复 `ok`（不再把同一事实显示成「1 条自动修正」并重复计入「需注意」）。
- `ConfigStore`、`saveConfig` 响应、`publicConfig` 与启动/保存日志分别透出 `securityNotices` 与 `configWarnings`；
  `securityNotices` 与 `configWarnings` 一样不参与配置指纹（`configRevision`）与 profile 漂移比较。
- 新增测试：归一化分类、混合场景、自检两项互不重复、真正自动修正仍归配置文件、弱 token 回环归访问控制、派生字段不影响 revision。


## 1.9.130 — Strata 主动兼容 DSH PTC：原生 Qwen tool_call 桥接为 run_code

- DSH PTC 只声明 `run_code`；本地 Qwen4 可能直接输出 Qwen 原生 `<tool_call><function=web_search>…`，
  Strata 对未声明函数不解析为 tool_calls，只作为正文返回，DSH 只能显示文字。现在 adapter 主动兼容：
  - 仅在 PTC 请求（`options.tools` 含 `run_code`）且能从 `tools:sdk` 系统段提取到 `interface ToolArgsMap` 工具白名单时启用；
  - 流式拦截正文里的 `<tool_call>`（支持标签跨 chunk，不阻塞普通正文流式输出；reasoning 流不受影响）；
  - 解析 XML / JSON 形式的原生调用，校验函数名在白名单内；生成一段 PTC 程序：
    `return await tools["web_search"](args);`（多次调用按序执行并返回结果数组），包装成标准 `run_code` tool-call 块，
    finish 改为 `tool-calls`，DSH PTC 运行时直接执行；
  - 白名单外/格式不完整的调用按原文输出兜底，不吞答案；`run_code` 自身原生调用也支持直通。
- 测试：真实 SDK 文本白名单抽取、标签跨 chunk 的 SSE 桥接、正文前缀+工具调用、未声明工具/畸形格式兜底。


## 1.9.129 — 修复 Strata 思考被代理默认注入关闭（DSH 会话看不到思考）

- 根因：`_forward` 对所有非 `think:false` 槽位在调用方没表态时默认注入 `chat_template_kwargs.enable_thinking:false`。
  DSH 的 adapter 在槽位 `think:true` 时不发任何 thinking 字段，于是插件代理把 Strata 的 `--thinking on` / `--effort high`
  默认配置直接覆盖成关闭；Strata 直连会流式返回 `reasoning_content`，经代理后只剩 `content`。
- 修复：Strata 槽位在调用方未显式指定 `enable_thinking` 时不再默认补 false，交给 Strata 自身 run config
  （`preset.thinking` / `--effort`）决定；`slot.think:false` 仍强制关闭，调用方显式 true/false 仍优先。非 Strata 后端保持原默认。
- 新增代理级回归测试：Strata 静默不注入 false、非 Strata 默认仍 false、显式顶层/kwargs 与 `think:false` 优先级。
- 诊断附注（非本版代码改动）：DSH PTC 会话只声明 `run_code`，本地 Qwen4 输出的 `<tool_call><function=web_search>`
  属于未声明的直接工具调用，Strata 按设计保留为文本并计 `tool_calls_unread:1`；改用 `standard` 等直接声明工具的 preset 后
  Strata 会把声明过的工具调用解析为标准 `tool_calls`。


## 1.9.128 — 修复宽屏开始页「推理运行时」卡片描述被压成竖排文字的显示 bug

- 根因：宽屏 `data-layout="start"` 下左栏只有 260–300px；运行时行用横向 grid `minmax(0,1fr) auto`，
  llama.cpp/Strata 行的 5+ 个操作按钮把 `auto` 列撑到远超卡片宽度，`1fr` 被挤成 1 个字符宽，
  「已安装：vulkan … / ROCm … / CUDA …」变成一列竖排字符，卡片被撑得很高；窄屏单列时宽度足够所以不复现。
- 修复：`runtimeFamilyRows()` 的 FLM / llama.cpp / Strata 三个 Row 全部改为 `stack: true`，
  描述/备注占满整行，操作按钮在下方换行；并给运行时卡片内的 `.nui-row-ctl` 加左对齐规则。
- 回归测试：运行时行 className 含 `is-stack`；源码三个 Row 均带 `stack: true`；控件区左对齐 CSS。


## 1.9.127 — 空闲 CD 按分钟自定义 + 显存压力回收排在 CD 之后

- 调用表每行「上下文 / 空闲CD」列新增可点击 CD 胶囊（显示「空闲CD N分」），点开「空闲 CD 时间」设置窗口：
  输入分钟数并 POST `slot/idle` 保存；`/slots` 透出 `idleSec`，前端按分钟换算显示/编辑，范围 0–10080 的整数分钟。
- 新槽位默认空闲 CD 不再写死 180 秒：`backend-service` / `inference` / `oga` 统一用 `SLOT_DEFAULTS.idleSec`
  （300 秒 = 5 分钟）；旧配置里已保存的 `idleSec` 保持不动，可在调用表里手动改。
- 显存压力回收优先级排在调用 CD 之后：任一就绪槽位最近调用/启动距今不足自己的空闲 CD（`_effectiveIdle`）时，
  即使显存见底也不做压力回收（与 1.9.126 的「有调用在途一律不回收」叠加）；最后一个调用的 CD 也走完后，
  下一轮 sweep 才恢复按 LRU 的显存压力回收。
- 测试：调用表 CD 胶囊显示/弹窗/校验/保存；压力回收在 CD 内让路、CD 后恢复；`POST slot/idle` 分钟→秒落盘与
  `/slots` 回读；默认值不再写死 180 秒。


## 1.9.126 — 调用完成优先：CD 未到前显存/空闲回收一律不插手

- 用户要求：显存回收的优先级必须排在调用完成（CD）之后；只要最后一次调用的 CD 还没到，
  哪怕显存已见底/将 OOM，也不得由显存回收介入。
- `NpuSupervisor._hasCallInFlight()` 统一判断：`busyGlobal > 0`、任一槽位 `busy > 0`、
  `starting` 或 `externalStarting`（Strata 外部启动中）都算在途。
- `_sweepIdle()` 与 `_reapForVram()` 都在任何回收动作（含采样、挑 victim）之前检查该条件；
  不是只跳过忙的槽位，而是只要还有调用未完成，连其它空闲/常驻/router 槽位的回收都全部让路。
  等最后一个调用结束（busy 归零）后，下一轮才恢复按 LRU 的显存压力回收。
- 新增流式 HTTP 集成测试：上游 SSE 还没结束时槽位 `busy` 保持 1、`_sweepIdle/_reapForVram`
  不回收任何槽位；响应真正结束后 busy 才归零并恢复回收。


## 1.9.125 — 模型库操作统一（Strata 也有启动参数/删除）+ Strata 启动参数落地

- Strata 模型库行不再有特例的「加入调用表」按钮：与 llama.cpp 模型行一样提供
  「启动参数」和「删除」。点「启动参数」：未在调用表先确认并 `slot/add`，已在调用表直接打开
  参数弹窗；加入成功后打开参数弹窗。
- Strata 参数弹窗：常用参数只列真实支持的 `ctx-size`（传给 `--context`）、`parallel`（`--parallel 1–64`）
  与 `thinking`（`--thinking on|off`），高级页直接填 `strata launch` 命令行；不再显示 llama.cpp 专属参数。
- 后端 `setSlotArgs` 对 Strata 槽位额外允许 `thinking` 预设键；`strata-service` 把 preset/extraArgs
  翻译成 launch 参数并过滤插件托管的路径/端口/后端/引擎/安全项。
- 参数变更不再被前台 serve 复用旧 run config 吞掉：新增 `slotargs` 签名 sidecar，
  参数变化/清空时自动回退 launch 重新生成配置。
- Strata 模型支持删除：`model/delete` 只允许删除数据根内由模型扫描确认的 Strata 模型，移到回收站不直接删；
  数据根外的旧数据目录给出明确提示，不执行删除。


## 1.9.124 — 修复 Strata 模型「加入调用表」409（别名查重串家族）

- 新增 `slotFamilyOfBackend()` 作为槽位列表/别名查重的唯一家族判据：
  llama.cpp 四档共享 `gguf` 槽位空间、Strata 三变体共享 `strata` 空间，两者虽然模型文件都是 GGUF，
  但槽位和别名必须互相隔离。
- 修复切到 Strata 后在模型库点「加入调用表」报 409「当前框架下已经有槽位在用 chat」：
  `addSlot` / `renameSlot` 的别名查重改用 `slotFamilyOfBackend`，不再因为已有的 llama.cpp `chat` 槽位拦住 Strata。
- 修复 Strata 槽位落盘被改写成 `llamacpp`：`addSlot` 对 Strata 保留具体变体（`strata-cuda` / `strata-hip` / `strata-sycl`），
  只有 llama.cpp 系才存共享族名 `llamacpp`。
- `removeSlot` 删除主槽位清理 `pinned` 时同样按槽位家族隔离，不再把 Strata 与 llama.cpp 的 pinned 互删。


## 1.9.123 — 模型库随推理框架切换（新增 Strata 模型库）

- 模型页的「模型库」改为按当前推理框架只显示对应分组：
  FLM → FLM 模型；llama.cpp 系 → GGUF 模型；Strata 变体 → 新的「Strata 模型」分组；AMD OGA → ONNX 模型包。
  切换框架后（含启动/停止/切换完成后的状态刷新）模型库同步切换，不再在 Strata 下继续显示 llama.cpp 模型库。
- 「下载 GGUF 模型」卡片只在 llama.cpp 系框架下显示，避免 Strata/FLM/OGA 页继续出现 GGUF 下载入口。
- 后端 `modelsSnapshot` / `GET models` / `state.models` 增加 Strata 本地模型清单：
  扫描 `Mods/Strata/models/<模型族>`（含 `.strata` / `.gguf`）、旧 `runtimes/Strata/Strata-data/models`、
  `strataDataDir` 与 `%LOCALAPPDATA%\Strata\Strata-data\models`，只列含模型文件的目录/文件。
- Strata 模型行显示格式/体积/来源与路径，提供「加入调用表」按钮（按当前 Strata 变体 `slot/add`）；
  已在该变体调用表中的模型显示「已在调用表」。
- 修正模型库里 Strata 模型不显示、被归入 GGUF 分组的问题；前台模型库分组与框架族判断共用 `frameworkFamilyOf()`。


## 1.9.122 — 删除旧 Strata 自动模式

- 从推理框架列表、`INFERENCE_BACKENDS`、`BACKEND_PREFS`、能力/选型表里删除旧 `strata`（GPU · Strata（自动））选项；
  Strata 只保留 CUDA / HIP / SYCL 三个明确后端变体。
- 旧配置加载时自动迁移：`backendPref: "strata"`、`slots[].backend: "strata"`、`pinned.strata`
  改为具体变体（优先已安装/在用变体，其次 pinned 中的具体变体，最后兜底 `strata-cuda`）。
- 内部 `isStrataBackend` / `strata-service.handles` 仍识别旧 `strata` 别名，仅用于兼容迁移与旧测试夹具；
  面板不再提供、也不再渲染自动模式。
- 顺带修正 1.9.120 后调用表里 Strata 变体未走自由模型输入 / 家族判定的遗留判断（改为匹配整个 Strata 家族）。


## 1.9.121 — 模型搜索/下载改为弹窗选择

- 模型页「下载 GGUF 模型」卡片输入关键词按回车后，直接弹出「选择模型仓库」弹窗：
  搜索中/失败/无结果都在弹窗内展示；选仓库后在同一弹窗内列量化/分片文件，点「下载」发起下载。
- 仓库结果与文件列表不再内联渲染在下载卡片下方，不再撑高模型页；下载进度与暂停/取消/继续
  仍保留在卡片里（刷新或重进面板仍在）。
- 失败错误统一显示在弹窗内；关闭按钮/点遮罩关闭弹窗，搜索词保留可再次回车重搜。


## 1.9.120 — 统一运行时版本安装弹窗 + Strata 后端变体

### 统一安装交互（llama.cpp / Strata）

- 「推理运行时」卡片按框架合并：llama.cpp 的 Vulkan / ROCm / CUDA 三行合成一行，
  Strata 单行；每行显示已安装变体与版本号。
- 首次安装点「安装运行时」先弹出「选择版本」弹窗：llama.cpp 列 Vulkan / ROCm / CUDA，
  Strata 列 CUDA / HIP / SYCL（只列当前硬件适用项），确认后才发安装请求；
  Strata 首次安装仍执行官方 install.ps1 并保持二次确认（`confirm: true`）。
- 已安装后增加「安装其他版本」按钮：打开同一个版本选择弹窗，已安装标「已安装」，
  可继续安装其它变体；不自动切换当前框架。llama.cpp 仍写回对应 `runtimePaths[id]`。
- 保留 llama.cpp 各已安装变体的卸载入口（并入同一行，确认后走 `runtime/remove`）。

### Strata 后端变体

- 新增后端 id：`strata-cuda` / `strata-hip` / `strata-sycl`（旧 `strata` 保留为自动兼容模式）。
  对应启动时传 `--backend nvidia|amd|intel`，serve 配置写 `backend: cuda|hip|sycl` 并注入
  `STRATA_ENGINE_BACKEND`，不再只能依赖 Strata 自动挑卡。
- 配置新增 `strataInstalledBackends` 记录已安装的变体；状态 `backends.strata.variants`
  返回每个变体的 `installed/active`，同时扫描 components 目录识别已落盘引擎（兼容老安装）。
- 新增面板 API：`POST strata/install-variant {confirm:true, variant}` → 调用官方
  `strata update --yes --no-control --backend <cuda|hip|sycl>`；首次安装的
  `POST strata/install` 支持 body `{variant, activate}`，首次安装会把所选变体设为 backendPref。
- 槽位/能力规则：所有 Strata 变体共享同一模型族与单模型槽位约束；切换 CUDA/HIP/SYCL
  保留同一套槽位，不迁移到 llama.cpp。


## 1.9.119 — 发布前清理：版本号单一来源、共享默认常量

发布前把「不必写死却各写了一份」的硬编码收掉；业务上必须固定的规则（内置模型/硬件
启发式表、锁定的运行时/OGA 版本、GitHub 与镜像地址、Windows 路径假设）保持原样，
并在下方单列。

### 修掉的硬编码

- **版本单一来源**：新增 lib/plugin-version.mjs，从 package.json 读取 PLUGIN_VERSION。
  - lib/framework-update.mjs 的 User-Agent 原写死 dsh-npu/1.9.0 → 改用 PLUGIN_VERSION；
  - lib/oga-install.mjs 的 User-Agent 原写死 dsh-npu/1.7 → 改用 PLUGIN_VERSION；
  - mcp-server.mjs 的 SERVER_VERSION 原写死 1.0.0 → 改用 PLUGIN_VERSION；
  - index.js 删除本地 pluginVersion() 重复读 package.json 的实现，diagnostics 改用同一常量。
- **router 默认值去重**：lib/router-agent.mjs 导出 DEFAULT_MODELS_MAX = 4 与
  DEFAULT_ROUTER_MEMORY_MARGIN_MB = 1536；supervisor 的 --models-max 兜底参数与
  index.js 的默认显存余量不再各写一份字面量。
- **OGA Python 安装器版本去重**：lib/oga-install.mjs 只保留一个
  PYTHON_INSTALLER_VERSION = '3.12.10'，OGA_PYTHON 与安装包名/URL 由它派生。
- **cordis.patch.yml 模板瘦身**：只保留 schema 与出厂示例槽位；删除与
  lib/config.mjs DEFAULTS 重复的 provider / displayName / exePath / dataRoot / mode /
  frontPort / lanAccess / bindHost / readyTimeoutSec / apiToken / updateCheck，以及
  配置归一化本来就会丢弃的 hybrid.draftModel / verifyModel。
- **scripts/oga-deploy.mjs**：默认配置路径改用 config.mjs 的 DEFAULT_CONFIG_FILE
  （现在会尊重 DSH_NPU_CONFIG），不再自己拼 ~/.dsh/dsh-npu.json；顺手去掉注释里的旧版本号 1.7.0。

### 端口安全：默认 52630 → 47300，回退端口可被外部发现

核查 52630 后的结论：它**不是**某个固定软件的著名端口，但落在 Windows 默认动态端口
范围 49152–65535 内——DSH 宿主 listen(0)、任意本机出站连接或 Hyper-V/WSL 的保留段
都可能先占走它；本机当前动态范围虽被改为 1024–15000、52630 暂时空闲，但发布到默认
配置的机器上风险依旧。被占/被保留后 supervisor 会回退随机端口，独立进程必须能跟进。

- **默认端口** config.mjs DEFAULT_PORT 52630 → **47300**（动态范围外，与现行部署和
  companion-memory 的默认值一致）；client.js 缺失值兜底同步改 47300。已有配置里的
  frontPort 保持原值，不迁移。
- **EACCES 回退**：supervisor 原来只在 EADDRINUSE 回退，Windows 保留端口段会报 EACCES；
  start/rebind 现在两者都回退到系统分配端口并记录原因。
- **运行态端口文件**：启动/重绑成功写 <config 同目录>/dsh-npu.runtime.json（实际 port /
  front / loopback / lan），插件停止时清理；mcp-server 解析地址时优先读它，再退回配置
  frontPort（DSH_NPU_BASE_URL 仍最高优先）。否则配置端口冲突回退或 frontPort=0 时，
  MCP 会连到旧端口（可能正是占用它的软件）。
- **配套调用方核对**：面板/复制地址读 state 实际端口；DSH provider adapter 与 agent 工具
  走 sup.frontURL / frontURLs（自动跟随）；companion-memory 走 /panel/state 的
  status.front（实际地址），正常。仍按静态配置端口的外部脚本/Edge 调试扩展需手动改地址。

### 有意保留（业务必要）

- 默认端口 47300（config.mjs DEFAULT_PORT；client.js 仍有前端缺失时的兜底值，两处保持一致）。
- 锁定的运行时版本/哈希（LLAMACPP_BUILD b11871 等）、OGA wheel 0.14.0 / Ryzen AI 1.8 / Python 3.12。
- GitHub 仓库、镜像域名、Python/AMD 文档 URL。
- 模型族列表、embedding 文件名启发式、翻译模型正则、核显型号 / NVIDIA PCI 型号表、
  GGUF 架构最低 build 表（lfm3: 11960）。
- Windows 平台假设（PowerShell/CIM/注册表/nvidia-smi/Job Object）与默认路径约定。
- cordis.patch.yml 的出厂示例槽位模型（qwen3.5:0.8b / hy-mt2-flash:1.8b / Qwen2.5-1.5B）。

### 测试

- 新增 test/release-cleanup-1119.test.mjs：锁 PLUGIN_VERSION 与 package.json 一致、
  两个 UA 与 MCP 版本不再写死、router 默认值共享单一常量、OGA Python 版本只写一处、
  cordis.patch.yml 不再重复 DEFAULTS 字段。
- 新增 test/port-safety-1119.test.mjs：锁默认端口在动态范围外、EACCES 同样回退、
  MCP 优先使用运行态端口文件；plugin-boot 增加 runtime 文件实际端口断言。
- 全量回归（含新文件）通过。


## 1.9.118 — 模型槽位不再挤成一条

用户截图：五张槽位卡并排时，每张只剩约 200px。模型名被压成「WeM…」「LFM…」，
「translate」那张连模型名都看不见；常驻按钮却直接压在名字格上。

根因不是字号，而是 1.9.105 的单行布局：名字格有 56% 宽度上限，
而常驻按钮又是绝对定位钉右，卡片只剩 10px 右内边距，
三项信息（用途 / 模型名 / 状态）和四个标签只能共享同一行。

### 修法

- 槽位网格最小列宽 **244 → 340**，间距 **8 → 10**；窄屏也用同一档，不再退回 228。
- 槽位卡改成两行：
  - 第一行：状态点 + 用途标签 + 模型名 + 状态；
  - 第二行：端口 / pid / 共享 / 处理中 / 实际落卡 / 框架 + 常驻按钮。
- 名字格撤掉 56% 宽度上限，吃满第一行；长名字只在自己的格子里省略。
- 常驻按钮退出绝对定位，跟随第二行贴右，不再占用名字的横向空间。
- 撤掉 1.9.105 的 760px 容器查询：端口 / pid 不再因为卡片略窄就整块消失。

DOM、data-testid、事件与后台契约一律未动。

### 测试

- test/model-tasks-1976.test.mjs 的样式契约同步到两行布局（名字占满第一行、
  常驻不再绝对定位）。
- test/panel-live-state-1104.test.mjs 的断言文案同步。
- 槽位与布局相关的 47 条测试、UI 回归 103 条全部通过。


## 1.9.115 — 控制台外观：以 hearthcore-console 为基准重做面板

用户要求「以 `C:/Users/123/WorkBuddy/2026-12-10-21-25-44/hearthcore-console-demo/index.html` 为基准，
给 NPU 前端换这个 UI」。行为与数据源不变，只换外壳与视觉。

### 一、外壳

- **顶栏**：品牌（图标 + 名称 + 版本）、四项读数（框架 / 端口 / 槽位 / 自检）、运行状态药丸、刷新。
- **模块导航**：概览 / 模型 / 设置 / **诊断**（自检与运行详情从启动页拆出来），键盘可达（←/→/Home/End）。
- **底部命令栏**：`help` / `status` / `start` / `stop` / `load` / `refresh` / `goto <模块>`，
  全部映射到既有的后台事务，不造演示命令；未知命令进错误提示，不回显假结果。
- **三栏概览**：左「推理框架 + 引擎与硬件」，中「运行状态 + 模型槽位」，右「实时遥测」。

### 二、视觉

- 终端优先：等宽字体（`--ds-font-family-code`）、大写面板头、10px 圆角、发丝描边、紧凑行距。
- 英雄区加 **负载圆环**（GPU 利用率，取不到就显示「—」，不画假的 0）；启动阶段条沿用灯带语义。
- 槽位改成卡片矩阵（`模型槽位 N / M 在服务`），推理中的槽位顶部有流光。
- 遥测瓦片 / 曲线 / 数据流拓扑沿用 1.9.114 的数据，只换皮。

### 三、纪律（未破坏既有约束）

- 颜色仍全部来自宿主 `--dsw-*` token（新增别名仅做映射，兜底值是字面量且写在 `var()` 里）。
- 不写 `!important`、不接管深浅色、不新增主题状态。
- 旧的 860px 版心在控制台外壳下放开（三栏需要宽度），但保留弹窗遮罩的豁免规则。

### 四、测试

- 页签断言更新为四个模块（概览 / 模型 / 设置 / 诊断），灯带断言放宽到英雄行子树。
- 新增/更新 `tools/render-panel.mjs`：支持 `full` / `settings` / `diag` 导出与预览截图，
  并修正预览里 `hidden` 属性被写成 `hidden="false"` 导致视图全叠在一起的问题。
- 全量回归见下方结果。

> 面板代码（client.js）变了：**完全退出 DSH 再启动**后生效。

## 1.9.112 — 文案全量审核：叙述、术语、失效引用

用户要求「对 NPU 插件所有文案进行检查审核，不符合产品叙述或者功能描述规范的全部改掉」。
范围按 `docs/glossary.md`：面板 UI、日志、错误信息、工具返回，加上 README 与插件元信息。
不改行为，只改字。

### 一、产品叙述与实现对齐（README）

| 位置 | 原文 | 问题 | 现文 |
|---|---|---|---|
| 版本行 | 当前版本 **1.6.0** | 落后 4 个小版本 | **1.9.112** |
| 面板章节 | 「面板长什么样（v1.6.0 起）」 | 版本标注过时 | 「面板长什么样」 |
| 启动页 | 「五模式单选：NPU·FLM / Vulkan / ROCm / CUDA / OGA」 | 漏掉第六框架 Strata | 「六个框架单选」并把 Strata 补进列表 |
| 上手 4 | 「选模式 → 选模型 → 点『用此模式启动』」 | 该按钮 1.9.16 已删 | 「确认框架与槽位 → 点『启动推理』」 |
| 测试 | `node --test --test-isolation=none test/`、424 条 | Node 24 下目录导入直接报 `ERR_UNSUPPORTED_DIR_IMPORT`；实际 1325 条 | `"test/*.test.mjs"`、1325 条 |
| 目录 | client.js「由 npu-ui-v2/dnp-harness/src/client.template.js 构建」 | 该路径不存在；client.js 是唯一源码 | 「单文件 React，无构建步骤，直接编辑」 |
| Strata 安装 | 「装在别处就在『设置 → 运行环境 → Strata 安装路径』里填」 | 该手填项 1.9.79 已删 | 「探测结果显示在设置 → 运行环境；没探测到用『安装最新版』」 |
| Strata 超时 | 「默认 14400 秒，可在设置里改」 | 面板已无该输入框 | 「要改请写配置项 `strataStartTimeoutSec`」 |
| 一键装在哪个页签 | 「设置 → 推理运行时」 | 推理运行时卡片在「模型」页 | 「模型 → 推理运行时」 |
| 局域网问题 | 「设置 → 服务 → 局域网访问」 | 分区名是「服务与接入」 | 改全 |
| 目录 | `lib/inference.mjs`「五个推理框架」 | 六个 | 六个 |
| 投影归属 | 「不下心把 gguf 丢在 mods 根下」 | 错别字 | 「不小心」 |

### 二、术语（沿用 1.9.110 的六个概念）

- **进程 → 引擎**（用户可见处）：槽位状态「进程运行中」→「引擎运行中」；「没有可停止的推理进程」→「推理引擎」；
  「会立即杀掉推理进程」→「会立即停止推理引擎」；「服务保活 / 整进程回收」→「引擎保活 / 回收整个引擎」；
  自检项「进程托管（Job Object）」→「引擎托管（Job Object）」；「已停止推理进程」→「已停止推理引擎」；
  「模型进程启动失败」→「模型引擎启动失败」；「外部推理服务」→「外部推理引擎」。
- **后端 → 服务端**（指插件自己的 server，不是 llama.cpp 编译变体）：无效 JSON、面板/服务端版本不一致、等模型就绪。
- **模式 → 框架**：已无残留（1.9.110 已清）；本次清掉配置模板与 locale 描述里的「第五 / 第六框架」内部编号。

### 三、失效引用（点了不存在的按钮 / 找不到的路径）

- 面板无 NPU 提示里的「点『保存并切换』或『启动推理』」→「点『确认切换』或『启动推理』」（该按钮 1.9.45 已删）。
- 「未找到 Strata：可在『设置 → Strata』里指定路径」→「可用『推理运行时』卡片里的『安装最新版』」。
- 后端 reason「未找到 Strata：…在『设置 → 运行环境』里填写安装路径」→ 同上。
- 启动参数说明里的「回收所有模型进程」→ 面板实际按钮名「强制回收槽位」。

### 四、配置模板与元信息

- `cordis.patch.yml`：`hybrid.mode: auto` → `oga`（`mode` 非 `oga` 会被判定为旧请求级混合，
  新装用户一进来就看到「旧的请求级混合框架已退役」告警）；注释同步（不再是「NPU 与 GPU 两个引擎协同」）。
- `locale/zh.json`、`locale/en.json`：插件名统一为「燧心 · 本地推理 / Hearthcore · Local Inference」
  （原名「本机 NPU 运行时」与插件实际覆盖 GPU 的能力不符，也与 cordis.patch.yml 的 displayName 不一致）；
  描述去掉编号框架与不存在的「外部托管服务」。
- `package.json` description 重写：去掉版本演进与「外部托管服务」错误表述，补上 AMD OGA 与 Strata 的准确说法。
- `mcp-server.mjs` 的失败回执「调用失败」→「调用未成功」，与插件内工具层一致。

### 五、测试

同步 6 处断言（已刷新状态、局域网免 Token、旧的请求级混合框架、bindHost 开关接管）。
全量 `node --test --test-isolation=none "test/*.test.mjs"`：1325 条，1319 通过，6 跳过，0 失败。

> 改动集中在文案，但 `client.js` / `index.js` / `lib/*.mjs` 都变了：**完全退出 DSH 再启动**后生效。

## 1.9.111 — 说明文字规范化（句式，不是术语）

用户指出：上一版规范的是专有名词，他要的是**这些说明句子** —— 截图里三行提示：

- 模型选择已移到上方「模型调用表」——在那里给每个模型起调用名、看加载状态。
- 运行时：运行时已验证，模型加载后才报告运行中
- 点上面的框架会立刻问你要不要切过去。切换只写配置、不加载模型；要真正跑起来点上方的「启动推理」。

三个毛病：

1. **说历史而不是说现状** —— 「已移到」是版本演进的话术，新用户不知道从哪来、移去哪；
2. **重复** —— 「运行时：」前缀 + 正文「运行时已验证」，同一句里两个「运行时」；
3. **口语化** —— 「问你要不要切过去」「要真正跑起来」，与面板其余说明的字面风格不一致。

### 改写

| 改前 | 改后 |
|---|---|
| 模型选择已移到上方「模型调用表」——在那里给每个模型起调用名、看加载状态。 | 模型统一在「模型调用表」里管理：为每个模型设置调用名、查看加载状态。 |
| 运行时：运行时已验证，模型加载后才报告运行中 | 运行时：已验证；模型加载完成后才会报告运行中 |
| 点上面的框架会立刻问你要不要切过去。切换只写配置、不加载模型；要真正跑起来点上方的「启动推理」。 | 点击上方框架会先确认再切换。切换只写配置、不加载模型；要真正加载，请点上方的「启动推理」。 |
| 先在上面选一个推理框架，会弹窗确认后再切换。 | 请先在上方选择一个推理框架，确认后切换。 |

后端的 `reason` 文案同步改（「尚未配置或安装该运行时」→「尚未安装」、「切换时校验设备和模型」→
「切换时会校验设备与模型」），避免与前端前缀拼出重复句。

### 规范补充（docs/glossary.md）

- 说**现状**，不说版本演进（「已移到」「以前」只在 CHANGELOG 里出现）；
- 一句一个意思，不做「前缀 + 正文重复同一个词」；
- 面板文字用书面语：不用「要不要」「跑起来」这类口语；
- 需要动作的句子写成「点击 X 会 Y；要 Z 请点 W」。

顺带修了一条并发下会超时的测试：`proxy-hardening` 的「busyGlobal>0 时空闲回收暂停」
用固定 `sleep(1400)` 假设 ensure 很快返回，四个文件并行时假引擎启动排队会让它漂到 20 秒超时。
改成轮询等待「该槽位确实空闲超过 idleSec」+ 独立 90 秒超时，语义不变。

全量回归；另用 fixture 渲染核对三条文案的实际显示。

> 前后端文案都有改动：**完全退出 DSH 再启动**后生效。
## 1.9.110 — 用语规范：术语、标点、大小写统一

用户要求「规范所有插件用语」。这一版只动**用户可见的文字**（面板、日志、错误信息、工具返回），
不改行为。规范写进了 `docs/glossary.md`，后续改动照它执行。

### 一、术语：四个词各归各位

| 概念 | 唯一用词 | 说明 |
|---|---|---|
| 用户选的那一档 | **框架** | NPU · FastFlowLM / GPU · Vulkan / ROCm / CUDA / Strata / AMD 混合 |
| 技术实现 | **后端** | llama.cpp 的 cuda/vulkan/rocm 变体、设备绑定语境 |
| 安装的二进制包 | **运行时** | llama-server.exe、flm.exe、Strata 终端 |
| 运行中的进程 | **引擎** | 「引擎已启动」「引擎未启动」 |

改动（UI + 日志）：

- 「框架更新」→「运行时更新」（卡片标题、按钮、进度提示、aria-label、日志）——
  它与「推理运行时」卡片指的是同一件东西，以前两张卡两个叫法；
- 「正在切换引擎」→「正在切换框架」（切换的是框架配置，不是进程）；
- 「正在准备推理框架」→「正在准备运行时」（准备的是二进制）；
- 「推理模式 / 已保存模式 / 该模式」→「推理框架 / 已保存框架 / 该框架」；
- `旧 llamacpp 槽位` → `旧 llama.cpp 槽位`。

### 二、标点

- 弯引号 “” → 直角引号「」（46 处）—— 此前「」65 处、“”22 处混用；
- 数字范围统一 en dash：`0-65535` → `0–65535`；
- 省略号统一 `…`（原来的 `...` 只出现在代码示例里，未动）。

### 三、大小写与空格（核查结论）

- 专名写法已统一：llama.cpp / GGUF / Vulkan / CUDA / ROCm / FLM / OGA / Strata / NPU / GPU / CPU / MoE / KV；
- 命令、路径、内部 id 保持原样小写（flm.exe / npu-local / strata launch / .gguf）；
- 中英文之间的空格：扫描 0 处粘连，无需改动。

### 验证

全量 1325 条测试；另用真实配置渲染面板核对：界面里已无「框架更新 / 切换引擎 / 推理模式」字样，
「运行时更新」「推理框架」「已保存框架」各就各位。

> 后端与前端都有改动：**完全退出 DSH 再启动**后生效。
## 1.9.109 — 框架更新完成回执与列表自相矛盾

用户截图：点「安装更新」后出现绿卡「框架更新完成 · 已安装到最新版本，下方已刷新为『已是最新』」，
但同一张卡下面的列表仍然写着「llama.cpp 可更新 当前 b13097 → 最新 b13098」。

### 真相：不是没装上，是官方又发了一版

真机日志（2026-12-09）：

```
09:53:28  开始安装框架更新：llama.cpp b13024 → b13097
09:59:18  llama.cpp 已更新到 b13097（llamacpp-cuda）· .version = b13097
09:59:19  框架更新可用：llama.cpp b13097→b13098   ← 官方在这 6 分钟里又发了一个 build
```

所以列表显示「可更新」是**对的**，错的是那张绿卡：文案写死了「已刷新为『已是最新』」。
llama.cpp 的 build 一天几十个，装完立刻再检查很可能又有新的 —— 写死的「已是最新」迟早会骗人。

### 修法

完成回执按**刷新后的真实状态**说话：

| 刷新后 | 回执文案 |
|---|---|
| 还有可更新项 | 「已安装完成，但检查发现官方又发布了新版本：llama.cpp b13097 → b13098。可再点『安装更新』继续升级」 |
| 确实最新 | 「已安装到最新版本，下方已刷新为『已是最新』」 |

回归测试：`update-ui-1971` 新增 2 条（又有新版时点名 current → latest、确实最新时仍说「已是最新」）。

> 纯前端改动，刷新页面即可。
## 1.9.108 — 多卡绑定：双卡均衡（跨厂商 Vulkan 双卡）

用户提出的场景：Tesla T10 现在装的是数据中心驱动，所以 Vulkan 枚举不到它（`nvoglv64.dll` 不存在，
实测 `llama-server --list-devices` 只列出 AMD 一张卡）。如果换成带 Vulkan 的驱动，
Vulkan 后端就能同时看到 AMD + NVIDIA 两张卡 —— 那时「绑哪张」不该只有二选一。

### 改动

1. **配置接受多设备**：`deviceBinding['llamacpp-vulkan'] = 'Vulkan0,Vulkan1'`。
   逐段校验：任一段前缀不对（`Vulkan0,CUDA1`）整体拒绝并告警；单设备格式完全不变。
2. **环境变量**：`bindingEnv` 生成逗号列表 —— `GGML_VK_VISIBLE_DEVICES=0,1`
   （ggml 的 `*_VISIBLE_DEVICES` 本来就是逗号列表语义，CUDA/HIP 同理）。
3. **落卡核验**：多设备绑定时，日志里的实际设备**落在列表里**就算一致（llama.cpp 多卡日志通常只写一个
   `using device`，不能要求它把两张都写出来）。
4. **面板**：该后端枚举到 **≥2 张卡**时，下拉里多一项「双卡均衡（AMD… + NVIDIA…）」，
   值是逗号串；只枚举到一张卡时不会出现（不制造不存在的选项）。

### 机制说明

llama.cpp 的 Vulkan 后端支持多设备，默认 `--split-mode layer` 按各设备显存比例切层，
不需要额外参数 —— 只要两张卡都可见，它自己会分。

### 已知限制（如实记下）

MoE 自动分层的显存采样来自 `nvidia-smi`（只报 NVIDIA 卡）。双卡走 Vulkan 时，
AMD 那 16GB 不会被算进预算，分层方案会**偏保守**（少用一点显存），但不会 OOM。
等驱动到位、双卡真跑起来之后，再把 AMD 的显存采样接进来（dxdiag / 注册表）会更准。

回归测试：新增 `test/dual-gpu-binding-1108.test.mjs`（9 条：校验/环境变量/文案/落卡核验）
与 `test/dual-gpu-ui-1108.test.mjs`（3 条：下拉出现、单卡不出现、保存值）。

> 后端 + 前端都有改动：**完全退出 DSH 再启动**后生效。
## 1.9.107 — 运行状态卡片去掉重复文案，灯带并进英雄行

用户截图：卡片右上角 Tag 写着「推理已就绪」，紧挨着下面的灯带右边又写了一遍「推理已就绪」——
同一句话在一块卡里出现两次，还多占一整行。

改动：

- `StageLamp` **不再自带文字**，只保留三段进度灯带（框架 / 模型 / 就绪）；
  状态文案统一由右上角 Tag（`view.text`）负责，异常原因也在那里，不再重复一份；
- 灯带**移进英雄行**，与「代理已就绪，可直接调用」同一行、在最左；
  原来它自己占一行，把真正的主文案挤到了第二行；
- CSS：英雄行内的灯带 `margin:0`、轨道固定 `96px`（三段进度，窄了看不出分段、宽了抢主文案位置）。

卡片顶部现在只有一行：`[▬▬▬] 代理已就绪，可直接调用 · 已保存模式：GPU · CUDA · 按需启动：允许 · 端口 …`

回归测试：`panel-live-state-1104` 新增 1 条（「推理已就绪」只出现一次、灯带在英雄行内、不再有灯带文字节点）。

> 纯前端改动，刷新页面即可。
## 1.9.106 — 模型选择器只留 chat 槽位，名字用模型名

用户截图：DSH 的模型菜单里「本机 NPU」分组列出 vision / translate / organize / chat 四项。

问题：后三个是插件内部的**工具角色**（`npu_vision` / `npu_run` 按用途调度用），
挂到聊天模型选择器里，用户选中 translate 只会拿到一个翻译模型的「对话」结果，
选中 organize（OCR 模型）更奇怪。

改动（`lib/provider.mjs`）：

- `providerModels()` 只保留 `role === 'chat'` 的槽位（role 缺省按 chat 处理，老配置不受影响）；
- 显示名改为**模型名称**：`Qwen4-35B-A3B-Uncensored-Q4_K_M`，而不是槽位用途名「chat」；
  FLM 的模型标签（`qwen3.5:0.8b`）原样保留，不做路径处理；
- **模型 id 不变**（仍是 model 值），所以 DSH 里已经选好的模型不会失效。

范围说明：这只影响**注册给 DSH 的模型清单**。`/v1/models` 与第三方面板依旧暴露 vision / translate /
organize / memory / chat 五个 —— 那是 API 契约，插件与外部工具仍要按用途调用它们。

回归测试：新增 `test/provider-chat-only-1106.test.mjs`（5 条：只留 chat、名字映射、FLM 标签、
无 chat 时为空、老配置 role 缺省）。

> 后端改动需要**完全退出 DSH 再启动**才生效。
## 1.9.105 — 窄宽度下槽位行«常驻»按钮掉行错位

用户截图（面板宽约 746px）：translate 那一行同时显示「已就绪 · :4361 · pid 38224 · 共享 · 处理中 1 · 实际 CUDA0 · CUDA」，
宽度不够时 flex 把行尾的「常驻 OFF」挤到了**下一行**——那一行看起来少了个按钮，下一行又凭空多出一个。

### 修法

- `.dnp-slot` 改成 `position: relative` 并留出右侧固定空位（`padding-right: 104px`），
  「常驻」按钮改 `position: absolute; right: 0` —— **不再参与换行**，无论这行堆多少标签都钉在行右侧，「处理中」也不会再把它挤走；
- 端口 / pid / 实际落卡归为次要信息（`.dnp-slot-secondary`），用容器查询（`@container (max-width: 760px)`）
  在放不下时先隐藏它们，保住「用途+模型名 · 状态 | 框架 | 常驻」这条主信息；
- 次要信息隐藏后不能丢：槽位行 title 汇总「模型名 · 状态 · 端口 · pid · 实际落卡」，鼠标悬停即可看到。

为什么用容器查询而不是媒体查询：面板宽度由宿主决定（可能是侧边栏、也可能是整页），
viewport 宽度和面板宽度不是一回事 —— 媒体查询会在宽窗口 + 窄面板时失灵。容器查询随面板自己的宽度变。
老宿主不支持 `@container` 时会忽略这两条规则，退化成换行，但「常驻」按钮仍然钉在右侧（绝对定位不依赖容器查询）。

回归测试：`panel-live-state-1104` 新增 1 条（端口/pid/落卡都标了 dnp-slot-secondary、常驻按钮仍在行内），
`model-tasks-1976` 的样式断言同步到新的绝对定位规则。

> 纯前端改动，刷新页面即可。
## 1.9.104 — 运行状态改成「问 llama.cpp 要真相」

用户原话：

> 重点优化前端，尤其是框架运行状态实时显示，别点击运行实际没运行，或者已经掉了但还显示运行中，
> 实际没有模型加载但前端还显示模型加载绿灯

### 根因：界面读的是**插件缓存**，不是引擎的真实状态

`s.ready` 只是「ensure 成功过」的标记。而 router 是懒加载的：

- 引擎起来了 ≠ 模型加载了（首次请求才读权重）；所以点「启动推理」后界面直接变绿，其实一个模型都没加载；
- 模型被 llama.cpp 的 `--cache-idle-slots` 清理或 LRU 驱逐卸掉，插件完全不知道；
- router 进程被外部杀掉时若 exit 回调没跑到，界面会一直停在旧的绿灯上。

### 后端：每 2 秒问一次 router 自己（`/v1/models`）

- 新增 `_probeRouters()`：本地回环毫秒级，解析每个模型的 `status.value`
  → `loaded / loading / unloaded`，挂在 router 状态上（`probedAt` / `probeFailures` 一并带出）；
- `status()` 的 `ready/running` 改为**以探测结果为准**：
  `loaded` → 就绪；`loading` → 不是就绪；`unloaded` → 不是就绪；`unknown`（刚启动还没探到）→ 退回缓存，避免闪灰；
- 槽位新增 `loadState` / `loaded` / `probedAt` 三个字段；
- router 概要（`routers[].models[].state`）也带真实状态，诊断与自检可直接看；
- **连续 3 次探测失败**判定 router 已失效 → 清进程与槽位状态（不再出现「进程早没了界面还绿着」）。

### 前端：四档状态，绿灯只给真的 loaded

| loadState | 槽位文字 | 灯 |
|---|---|---|
| `loading` | 模型加载中 | 黄 |
| `loaded` | 已就绪 | 绿（闪） |
| `unloaded` | 未加载 | 灰 |
| `unknown` | 沿用 ready 缓存 | 按 ready |

运行状态标题也随之分档：

- 有模型真加载 → 「推理已就绪」（绿）；
- 引擎在跑、没模型加载 → 「引擎已启动 · 模型未加载」（黄），副标题「引擎已启动，模型将在首次请求时加载」；
- 模型正在加载 → 「模型加载中」（黄）；
- 进程都没了 → 「未运行」（灰）。

顺带修掉的关联问题：

- 模型调用表的「加载中」原来判 `x.running`（router 活着就为真），没加载的模型会一直转圈 —— 改成按 loadState；
- 「停止推理」的可用性判据补上「引擎在跑」（懒加载下所有槽位 running=false，原来会误判成没东西可停）；
- 「启动推理」的回执不再说「已启动：xxx」，而是「引擎已启动；模型会在首次请求时加载」；
- 「加载剩余 N 个」的悬浮说明写清楚它只挂槽位、权重在首次请求时读。

### 回归测试

新增 `test/router-live-state-1104.test.mjs`（4 条：loaded/unloaded、loading、连不上判死、router 概要带状态）、
`test/panel-live-state-1104.test.mjs`（6 条：四档文案、停止按钮可用性）。

> 后端改动需要**完全退出 DSH 再启动**才生效；前端刷新页面即可。
## 1.9.103 — MoE 预算漂移把正在用的模型踢下线 / 面板假文案

这一轮从**重启后的真机日志**入手（1.9.102 已生效，15:54 启动）。

### 1. 每用一个别的模型，正在聊天的 33GB 模型就被卸载一次

真机日志（2026-12-08）：

```
15:56 chat 首次加载 → 「MoE 自动分层：预算 13867MB → 前 29/40 层专家留 CPU」
16:00 一次 memory embedding → INI 重新生成，此时 chat 已占 11.9GB，free 只剩 2.3GB
      → 「预算 2355MB → 全部专家留 CPU」（--cpu-moe）
      → 「router 模型清单变化，重启以生效」→ **刚加载的 chat 被卸载**
```

根因：`_applyMoeAuto` 用「当前剩余显存」算分层，而 `routerPresetFor` 每次生成 INI 都会重算。
router 里一旦有模型占着显存，后算出来的方案必然更保守 → INI 的 `n-cpu-moe` 变了 →
signature 变了 → router 重启 → 在场模型全被丢掉，下次请求又要重读几十秒。

修：router 模式改用**稳定预算**（显存总量 − 固定预留），与当前占用无关；多模型同时驻留的
显存竞争交给 llama.cpp 的 `--models-memory-margin` + LRU。单进程模式仍用实时剩余显存。

### 2. 面板「引擎与硬件」永远写着「尚未完成硬件选路」

实测（15:58，DSH 刚重启、还没切过框架）：`inference.selected = llamacpp-cuda`、`verified = true`、
health 里 GPU 两项都是 ok，但 `backends.chosen = null`。

根因：chosen 只在 `activate()`（POST resolve / 切框架）里赋值，启动流程不调用 resolve ——
用户不动框架就永远看不到选路结论。修：state 组装时用「已保存的框架」兜底（只补 id/label，
不伪造设备清单），并把 `backendStates()` 合并成一次调用（它要扫模型目录，state 每 3 秒轮询）。

### 3. 空 messages 让模型自由发挥

实测：`POST /v1/chat/completions {"model":"chat","messages":[]}` → 200，模型自行编了一篇
英文长文（15.6 秒、几百 token）。空对话没有语义，llama-server 不报错，只会从 BOS 之后续写。

修：代理层按 OpenAI 规范返回 **400**，并且校验放在 `ensure()` **之前** —— 放在之后等于没用，
一个错误请求会先把 33GB 模型叫起来再 400（同一处代码里原来是无条件 `catch {}`，会吞掉校验错误，
一并改成只吞「非 JSON 解析失败」）。

### 4. 「安装最新版 Strata」点了没反应

后端把 `strata/install` 放进了 requireConfirm（要下载并执行官方 install.ps1），前端却传空 body ——
用户只会拿到 428「该操作需要显式确认」，界面上表现为点击无效。

修：改成二次确认（与卸载运行时一致），确认后带 `confirm: true`；`strata/update` 不在确认名单里，
保持一步到位。

### 回归测试

新增 `test/moe-stable-1103.test.mjs`（4 条，含真机 GGUF 用例）、`test/proxy-validation-1103.test.mjs`（3 条）、
`test/strata-install-confirm-1103.test.mjs`（2 条）；顺带修好 `client.js` 的 VERSION 与 package.json 不一致
（1.9.102 时漏改，全量里那条契约测试会红），以及三个用空 messages 做探活的既有测试。

> 后端改动需要**完全退出 DSH 再启动**才生效。
## 1.9.102 — router 五槽位状态谎报 / 混合推理连接失败

这一轮从**运行中的真机状态**入手：插件 1.9.101 已生效（15:35 重启），
但 `/npu/status` 与面板「运行状态」给出的信息与实际不符。

### 1. 没加载的模型显示成「进程运行中 / 加载中」

实测（2026-12-07 20:47）：router 里只有 `chat` 加载了（子进程 pid 29560、端口 9174），
而 `/npu/status` 把 `translate` / `memory` / `organize` / `vision` 四个**未加载**的槽位
也报成 `running: true`，面板因此显示「进程运行中 · 共享 · 实际 CUDA0」。

根因：`status()` 对 router 槽位的 `running` 只看「router 进程活着」。
router 是同一族所有模型共用的**一个**进程，它活着只说明「可以按需加载」。

后果不止是显示难看：`lib/agent-tools.mjs` 选 role 时给 `running` 加 8 分，
会优先挑中一个没加载的模型去冷启动（用户等几分钟，还以为卡住了）。

修：router 槽位的 `running` 与 `ready` 同源（`s.ready` = 本槽位已通过 ensure 加载过），
加载中由 `starting` 单独表达。

### 2. 未加载的槽位拿到别的模型的落卡证据

同一时刻，四个未加载的槽位都带着 `offloaded 41/41 · CUDA0 · Tesla T10` —— 那是 chat 的成绩单。

根因：`_evidenceForSlot` 在「同组只有一个子进程」时判定归属明确，但那个子进程未必是**本槽位**的。

修：`_deviceOf` 对没 ready 的槽位直接返回 `null`（证据只在模型加载那一刻产生）。
自检由此显示「证据不足」，而不是拿别人的成绩单冒充自己的。

### 3. router 的全局命令行带着别的模型的 `--mmproj`

实测命令行：

```
llama-server --models-preset router-models.ini ... --models-max 5 --models-memory-margin 1536 \
             --mmproj <dataRoot>\Mods\GGUF\LFM3-Omni-2B-GGUF\mmproj-LFM3-Omni-2B-F16.gguf
```

router 的全局参数取自 `list[0]`（第一个槽位）的启动参数，本机第一个是 vision（带 LFM3 投影），
于是 router 命令行出现了别的模型的投影文件。投影是**按模型**的（INI 段里各写各的），
塞进 router 全局要么被忽略、要么被下发给所有子进程（把 LFM3 的投影套到 Qwen4 上必然加载失败）。

修：`routerArgsFor` 的排除正则补上 `--mmproj` / `--mmproj-url`。

### 4. 混合推理的连接级失败只剩一句 `fetch failed`，并发时偶发红

跑全量时 `hybrid-cascade` 偶发失败（单跑三次全过），错误是：

```
Error [HybridError]: 引擎 gpu 请求失败：fetch failed
```

undici 把真正原因放在 `err.cause` 上，被丢掉了 —— 既分不清「连接被拒」还是「代理/DNS」，
也没法据此决定要不要重试。

修：错误信息带 cause code（如 `（ECONNREFUSED）`）；对 **ECONNREFUSED** 自动重试一次
（TCP 连接没建立 = 请求必然没送达，不会重复推理）；`ECONNRESET` / 超时**不重试**（请求可能已送达）。

### 5. 流式请求的 AbortController 泄漏

`openStream` 建立连接时 `inflight.add(ctrl)`，但流正常结束时只删了 `abortStream` ——
`ctrl` 一直挂在集合里直到 dispose。插件常驻时每来一次流式请求就多留一个 AbortController，集合无界增长。

修：`release()` 同时摘掉 `ctrl`。

### 回归测试

新增 `test/router-slot-state-1102.test.mjs`（4 条）、`test/hybrid-retry-1102.test.mjs`（4 条）；
`device-evidence-attrib-1973` 的槽位补了 `ready` 标记（证据只对已加载的槽位成立）。
全量 **1281 → 1289 条，0 失败**。

> 后端改动需要**完全退出 DSH 再启动**才生效。
## 1.9.101 — router 模式的 MoE 自动分层（修 33GB 模型加载失败）

用户：Qwen4 默认设置加载失败。

诊断（真机）：

- 模型 `Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf` = **33.53 GB**，显卡 **16 GB**；
- 槽位上下文被设成 **128440**（KV cache 在 16GB 卡上放不下）；
- 错误 `model name=chat failed to load`，架构 `qwen4exp` —— **不是**运行时版本问题
  （本机 build 13024 从 2026-09 起就支持 qwen4exp）；
- 根因：`_applyMoeAuto`（MoE 专家层放 CPU，`--n-cpu-moe`）只在 supervisor 的
  **单进程 `_spawn` 路径**调用；router 模式的加载参数来自 INI，**完全没注入** →
  33.5 GB 按模板的 `-ngl all` 加载必然 OOM。

实测：

| 参数 | 结果 |
|---|---|
| `-ngl 99 -ncmoe 28 -c 32768` | 加载成功，显存 9.3 GB |
| `-ngl 99 -ncmoe 30 -c 4096` | 加载成功，显存 7.6 GB |

修复：

- `routerPresetFor` 对每个槽位调用 `_applyMoeAuto`，把 `--n-cpu-moe N` 写进 INI 段；
  INI 内容变化会进入 signature → router 自动重启加载新参数；
- 用户的 chat 槽位上下文 128440 → 32768（`slot/args` 同步 `contextWindow`）。

提示：想要更大上下文，把「启动参数 → MoE 层放 CPU 的数量」调大（如 32~36）再试 64K。

回归测试：契约测试断言 `routerPresetFor` 调用 MoE 分层。
## 1.9.100 — 修复切模型报「imageRequestPricing is not a function」

用户报错（DSH 宿主）：

```
本运行失败：Cannot switch to npu-local/...Qwen4-...-Q4_K_M.gguf:
context compaction failed: this.adapters.get(...).adapter.imageRequestPricing is not a function.
ERROR CODE: MODEL_SWITCH_COMPACTION
```

**不是 GGUF / 模型加载的问题**，模型本身是好的。根因是宿主 `LlmAdapter` 契约
（`@deepseek-ai/dsh-llm`）新增了两个同步方法，插件的 adapter 没实现：

```ts
imageRequestPricing(provider: string, model: string): LlmImageRequestPricing | undefined
imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef): ImageRequestTarget
```

DSH 在切换模型时做上下文压缩，同步调用 `imageRequestPricing` 为历史里的图片计价，
方法不存在直接 TypeError → 整个切换失败。

修复：

- `imageRequestPricing`：本插件接的模型全部是纯文本（`inputModalities: ['text']`），
  按契约返回 `undefined`（不声明图片计费）；
- `imageRequestTarget`：原样返回宿主给的宽高，`maxBytes: 0`（不设预算）。

回归测试：契约测试断言两个方法存在、`undefined` 与尺寸形状。
## 1.9.99 — 槽位列表按模型族共享（llama.cpp 各框架同一份）

用户澄清的架构（并据此重做）：

> llama 无论是 CUDA 还是 ROCm 甚至 Vulkan 都是 llama，所以 llama 模型列表是共享的；
> 除非换了框架（比如 llama 换成 FLM），那才是独立的另一个模型列表；
> Strata 是另一个特殊模型格式，所以 Strata 是一个独立的模型列表。

之前是按**具体框架**存槽位（chat-llamacpp-cuda / chat-llamacpp-vulkan），切换框架时
`migrateSlotsBetween` 为目标框架**复制一份** —— 于是同一模型两份槽位，删掉当前框架那份，
切回去另一份又出现（用户反复遇到的「删了又回来」）。

现在的规则：

| 模型族 | 共享范围 |
|---|---|
| GGUF | llamacpp-cuda / llamacpp-vulkan / llamacpp-rocm 共用一份槽位列表 |
| FLM | 独立（单模型框架，仍是「换掉」语义） |
| ONNX（OGA / amd-hybrid） | 独立 |
| Strata | 独立（特殊格式，不参与 GGUF 共享） |

改动：

- `activeSlots()` 按 `modelFamilyOfBackend` 匹配（strata 除外）；
- `project()` 把共享槽位的 backend 换成当前框架送进 supervisor（router/INI 仍按框架起进程）；
- `switchBackend()` **不再迁移/复制槽位**，只切运行时；同族已有槽位则复用、不新增；
- 新加槽位（面板 / 自愈）存族名 `llamacpp`，不绑具体框架；
- `addSlot` 别名查重、`removeSlot` 清 pinned 都按族处理；
- 调用表的 `onCurrentBackend` 按族判定（同族的槽位不再显示「不同框架」）。

回归测试：切换不复制（4 条）、族内 0 槽位才自愈、单模型框架仍「换掉」、契约测试更新；全量 1275 tests / 1269 pass。
## 1.9.98 — 槽位落到当前框架 + 上下文长度同步

用户反馈两件事：
1. 调用表里 chat 行状态「不同框架」——因为上一版「启动参数」自动加槽位时用了模型清单的**泛化 backend `llamacpp`**，
   而当前框架是 `llamacpp-cuda`，槽位 id 变成 `chat-llamacpp`，在当前框架下不可见；
2. 参数弹窗里设了 32256 上下文，调用表仍显示 4K——`ctx-size` 只写进 `preset`，没同步槽位的 `contextWindow`。

修复：

| # | 改动 | 说明 |
|---|---|---|
| 1 | 自动加槽位用当前框架 id | `llamacpp-cuda` / `llamacpp-vulkan` / `llamacpp-rocm`，不再用泛化 `llamacpp` |
| 2 | 清理旧槽位 + 迁移参数 | 同模型的泛化 `llamacpp` 旧槽位先移除，`preset`/`extraArgs` 迁到新槽位 |
| 3 | 无槽位先确认 | 点「启动参数」时先弹确认（说明会替换 chat 槽位），确认后才改配置 |
| 4 | 上下文同步 | `setSlotArgs` 把 `preset['ctx-size']` 同步到 `hit.contextWindow`，列表/路由 INI/单进程覆盖看同一个值 |

注意：GGUF 当然能被 llama.cpp 加载；「不同框架」只是槽位挂在了错误的后端 id 上。

回归测试：UI 用例更新为「先确认 → 用具体框架 id 加槽位」。全量 1274 tests / 1268 pass / 6 skip / 0 fail。
## 1.9.97 — 未加入调用表的模型也能直接配置「启动参数」

用户问：为什么 Qwen4 不能设置启动参数（按钮是灰的）。

原因：按钮在「模型还没加入模型调用表（槽位）」时被禁用——按模型参数挂在槽位上，
没进调用表的模型没有槽位可挂。

现在改成点击即可用：

| 情况 | 点击「启动参数」后 |
|---|---|
| 已有对应槽位 | 直接打开参数弹窗 |
| 没有槽位、chat 空闲 | 自动 `slot/add`（role=chat）→ 打开弹窗 |
| chat 槽位已被别的模型占用 | 先弹确认「会把 chat 槽位换成它」，确认后替换并打开 |

按钮只在「模型未安装 / 下载中 / 配置冲突」时禁用。

回归测试：UI 1 条（未入表不禁用 + 自动 `slot/add`）。
## 1.9.96 — 下载完成后的清单刷新与完成提示

用户反馈：下载完成没有刷新、也没有「下载已完成」的提示。

三个原因：
1. `invalidateRuntimeCache()` 只是标脏 + 后台重算，面板拿到 POST 响应后立刻刷新时可能仍是旧清单；
2. `noticeOf` 没有「下载模型」分支，只会回一句「下载模型成功。」；
3. 完成状态只有进度条，没有「已加入模型清单」的说明。

修复：

- 下载 handler 在成功返回前 `await refreshSlowStateInBackground()`，保证下一次 state 就是新模型清单（代价 1~2 秒）；
- `noticeOf('下载模型')` → 「下载完成：<绝对路径>（模型清单已刷新，可在「模型调用表」里启用）」；
- 进度区 done 状态追加「已加入模型清单（可在「模型调用表」里启用）」。

回归测试：done 状态 UI 断言文本含「下载完成」与「已加入模型清单」。
## 1.9.95 — 下载支持暂停 / 取消（可续传）

用户要求：下载缺少取消和暂停，取消时一并清除已下载的部分。

| 操作 | 行为 |
|---|---|
| **暂停** | abort 当前下载，保留 `.part`；状态 `paused`；「继续」时从断点续传 |
| **取消** | abort 并**删除 `.part` 与 `.part.meta`**（用户要求清除已下载部分）；状态 `cancelled` |
| **继续** | 单线程按 `.part` 大小发 `Range: bytes=N-`；多线程按 `.part.meta` 里已完成的 chunk 只补未完成块 |

- `downloadModel` 引入 `AbortController`：单流与多线程 worker 都联动中断；批量分片下载整批生效。
- 新端点 `POST model/download/cancel { pause }`；暂停/取消后 handler 不会把状态覆盖成 error。
- 面板进度区：下载中显示「暂停 / 取消下载」，暂停后显示「继续 / 取消下载」；
  状态文案 `已暂停 · 已下载 X` / `已取消 · 已清除未完成文件`。
- 多线程续传用 `.part.meta`（`{ total, done: [chunkIndex] }`）记录区间——
  多线程各写不同偏移，文件 size 不能代表「从头到 size 都完整」。

回归测试：`test/download-cancel-1995.test.mjs` 3 条（取消删 .part / 单线程续传 / 20MB 多线程区间续传内容一致）+ UI 1 条。
## 1.9.94 — 下载并发自动探测（默认 CPU 线程的 50%）

用户要求：「自动探测最大可并发数量，默认不超过 CPU 线程的 50%」。

- 默认并发：`clamp(1, 16, floor(os.cpus().length / 2))`——本机 32 逻辑线程 → **16**。
- 下载前先探测服务器：并发发起 N 个 1 字节 Range（`bytes=i-i`），全部 206 才计入，
  取成功数作为实际线程数；一个都不支持 → 回退单连接。
- 显式 `req.threads` 仍然优先（1~16）；进度快照里的 `threads` 是**实际使用**的并发数。

回归测试：默认值、无 threads 时用满探测值、内容一致、回退单连接、threads=1，共 5 条。
## 1.9.93 — 多线程分段下载（Range / 206）

用户问：「下载支持多线程吗」。之前是单连接顺序流式，现在支持。

- 文件 ≥ 8 MB 时先探测 Range（`bytes=0-0` 是否返回 206）；支持则默认 **4 线程**分段下载，
  否则自动回退单连接（不误伤不支持 Range 的源）。
- 每个线程负责一段 Range，用 `fs.write(fd, buf, 0, len, position)` 并发写同一个 `.part`；
  全部完成后统一做 sha256 校验与改名。
- 任一线程失败 → `AbortController` 掐掉其余线程 → 外层 catch 清理 `.part`。
- `req.threads` 可覆盖（1 = 强制单连接，16 为上限）；进度快照带 `threads`，面板显示「4 线程」。
- 真机探测：hf-mirror 的 xet bridge 对 3 个并发 Range 全部返回 206（各 1 MB，2.2~2.7 秒）。

回归测试：`test/download-multithread-1993.test.mjs` 3 条（9 MB 分块拼接内容一致 / 不支持 Range 回退 / threads=1 不发 Range）。
## 1.9.92 — 下载进度显示速度（MB/s）

用户要求：「少一个下载速度」。

- 后端：`downloadModel` 每秒采样一次（1 秒窗口、字节差分），写入 `state.download.speed`；
  开始新文件时重置采样，避免跨文件的速度污染。
- 面板：进度行显示 `992 MB / 33.53 GB · 12.3 MB/s · 3%`。
- 速度 < 1 MB/s 时显示 KB/s（小文件/慢网络不会出现 0.0 MB/s）。

回归测试：下载快照断言 `speed` 为数字；UI 断言文本包含 `12.5 MB/s`。
## 1.9.91 — 下载按 repo 建模型文件夹（路径干净、不同下载隔离）

用户要求：「每次下载固定以模型路径最后一段创建模型文件夹，不同下载隔离，保持路径干净」。

现场问题：`Mods/GGUF/` 根下散落 `xxx.gguf`、`xxx.gguf.part`，多个模型混在一起，分片没有归属。

现在的规则：

```
repo = OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF
→ Mods/GGUF/Qwen4-35B-A3B-Uncensored-GGUF/
   ├─ Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf
   ├─ mtp-...-Q4_K_M.gguf
   └─ mmproj-...-BF16.gguf
```

- GGUF：按 **repo 末段**建文件夹，文件**扁平**放入（分片必须同目录，llama.cpp 才会自动合并）；
  repo 内的子目录路径（如 `UD-IQ1_S/xxx.gguf`）会被扁平化，否则目录扫描探不到。
- 手动 URL 下载（没有 repo）：仍落 `Mods/GGUF/` 根，保持兼容。
- ONNX：维持 `Mods/ONNX/<owner__name>/`（多文件包本来就需要独立目录）。

回归测试：批量下载路径断言更新为模型文件夹。
## 1.9.90 — MTP 草稿模型不再被当成主模型

用户截图：模型调用表里 chat 加载的是 `mtp-Qwen4-35B-A3B-Uncensored-Q4_K_M`（未运行）。

根因不是「选错」：该目录主模型还没下完（只有 **2.01 GB / 33 GB 的 `.part`**），
目录里唯一完整的 gguf 是 **1.2 GB 的 MTP 草稿模型**；`scanMods` 按「体积最大的非投影文件」
把它当成了主模型 → 出现在模型清单 → 被选进 chat 槽位。

| # | 改动 | 说明 |
|---|---|---|
| 1 | `looksLikeMtpName()` | 识别 `mtp-xxx.gguf` / `xxx-mtp-Q4.gguf` |
| 2 | `scanMods` | 目录扫描与散装扫描都排除 mtp（不算主模型）；只有草稿 + 投影的目录**不产出模型** |
| 3 | 下载列表 | mtp 标「投机解码草稿（配合主模型，不能单独当模型）」，排序放到主模型之后、mmproj 之前 |

注意：MTP 是投机解码用的草稿模型（Multi-Token Prediction），只有预测头，**单独加载不能对话**。
正确用法是主模型 + `--model-draft mtp-*.gguf` 一起用（插件暂未提供 draft 配置入口）。

回归测试：识别/目录只有草稿/主模型优先/下载排序 4 条。
## 1.9.89 — 模型搜索：去掉按钮，回车即搜

用户要求：「把搜索按钮去掉，默认习惯就是输入然后回车搜索」。

- 移除「搜索」按钮；搜索框支持 **Enter 提交**（`Field` 组件新增 `onKeyDown` 透传）。
- 搜索框标签改为「搜索模型（回车搜索）」，占位符保留例子。
- 下载进行中搜索框不再被全局 pending 禁用（与其他只读操作一致），回车仍可搜。
- 测试同步：4 处 UI 用例从「点按钮」改为「输入框回车」；禁用断言改为检查输入框与 `onKeyDown`。

全量：1258 tests / 1252 pass / 6 skip / 0 fail。
## 1.9.88 — 下载进度条终于有数据源了（主 state 漏投影 download）

用户反馈「还是没有下载进度条」。排查结果：**进度条代码没问题，数据从来就没发出来过**。

- 主 `state` 返回对象里只有 `backends.download`（运行时安装用），**没有顶层 `download`**；
  面板进度条读的是 `state.download` → 永远是 undefined → 进度块不渲染。
- 已修：`state` 顶层补 `download: svc.download`（含 `repo` / `files` / `index` / `got` / `total` / `state` / `error`）。
- 下载中的顶部提示不再说「仍在等待后端 / 模型首次加载 60–90 秒」，改为「正在下载模型文件；进度在下载卡片里，刷新也保留」。
- 失败清理 `.part`：Windows 句柄未释放时 unlink 会失败（真机见到 0 字节 `.part`），现在先删一次、2 秒后重试。

顺带验证：用真实镜像下载 `qwen2.5-0.5b-instruct-q2_k.gguf`（396 MB）成功，说明下载链路本身可用；
用户看到的「没进度」纯粹是投影缺失。

回归：全量 1258 tests / 1252 pass / 6 skip / 0 fail。
## 1.9.87 — 下载进度条 + 重新打开面板仍可见 + 只读操作不卡死

用户反馈：下载模型时没有进度条、界面像卡死；重新进入下载界面进度就没了，完全不知道是否还在下载。

| # | 改动 | 说明 |
|---|---|---|
| 1 | `state.download` 扩容 | 增加 `repo` / `files` / `index` / `at`；进度写入改为**合并**而不是覆盖，完成/失败保留 `done`/`error` |
| 2 | 下载 handler | 初始化 repo/files/index；失败也写 `error`，不再只有 running |
| 3 | 面板进度条 | 卡片顶部显示百分比 + 当前文件 + 第 n/N 片；**对应文件行下方**也显示进度条 |
| 4 | 重进可见 | 进度来自服务端 `state.download`，刷新/重开面板直接恢复，不依赖组件临时状态 |
| 5 | 不卡死 | 下载中「搜索 / 选量化 / 返回」不再禁用（只读操作），只有下载按钮保持禁用防并发 |

服务端下载是独立的 Promise：浏览器刷新/断开不会取消它，下载继续，重进面板会看到新进度。

### 同一版顺带修复：8 GB 下载上限挡住 35B 模型

用户要下的 Qwen4-35B 分片单片 **10.7 GB**、Q8 单文件 **55 GB**，而旧硬上限是 8 GB——
`拒绝下载：内容大小约 10.7 GB，超过 8 GB 上限`，大模型根本下不了。

- `MAX_DOWNLOAD_BYTES`：8 GB → **64 GB**（只做异常兜底）。
- 新增**下载前磁盘余量检查**（`fs.statfsSync`，需要 1.05 倍余量）：
  磁盘不够时在开始前就拒绝并说明「需要约 X GB，剩余 Y GB」，不再下到一半写满磁盘。

回归测试：进度条 + 重进可见 1 条、只读操作不禁用 1 条。
## 1.9.86 — 分片 GGUF 合并成一条 + 一次下全

用户截图反馈：「选择量化有问题」——35B 模型的文件列表里每个分片各占一行，
标题还是仓库路径（`UD-IQ1_S/...-00001-of-00002.gguf`），点「下载」只下一个分片，
llama.cpp 加载时找不到另一半。

| # | 改动 | 说明 |
|---|---|---|
| 1 | `parseTree` 分片合并 | 按「目录 + 基础名」合并 `-00001-of-00002` 系列；一条记录带 `paths`（全量）、`shards`、`size`（总和）、`label`（文件名 + 片数） |
| 2 | 标题 | 不再显示仓库路径前缀，分片组显示「（N 个分片）」 |
| 3 | `parseQuant` | 支持 `Q2_K_XL` / `Q3_K_XL` 等 UD 变体（原来只认 `Q*_K_[SML]`，这类显示成 GGUF） |
| 4 | 下载 | `downloadModel` 接受 `files: string[]`，顺序下载全部分片（进度显示当前文件），全部成功才返回 |
| 5 | 面板 | 分片组一行、标注「N 个分片，一次下全」；GGUF 下载统一走 `files` 数组 |

真机验证（`unsloth/Qwen4-35B-A3B-GGUF`）：文件树 27 个文件 → 合并后 23 组；
`Qwen4-35B-A3B-UD-IQ1_S（2 个分片） 19.81GB`、`UD-Q2_K_XL（2 个分片） 25.78GB`，
量化与总大小均正确，`paths` 含两个分片。

回归测试：`test/model-hub-1984.test.mjs` 新增 2 条、`test/model-format-1985.test.mjs` 新增 1 条、UI 新增 1 条。
## 1.9.85 — 下载按格式分流（GGUF → GGUF/，ONNX → ONNX/）

用户问：「会分辨格式吗？GGUF 格式自动丢在 GGUF 文件夹，ONNX 丢到 ONNX 文件夹」。

原来的答案是不会：下载器固定写 `Mods/GGUF`，而 `safeModelDest` 只接受 `.gguf`——
非 GGUF 文件会被拒绝（不会误放，但也不支持）。现在补齐：

| # | 改动 | 说明 |
|---|---|---|
| 1 | `formatOfModelFile()` | `.gguf`→GGUF、`.onnx`/`.ort`→ONNX、`.strata`→Strata、`.flm`→FLM；其余返回空（拒绝，不猜） |
| 2 | `safeModelDestByFormat()` | 按格式选 `Mods/<FORMAT>/`；未知后缀直接拒绝；支持 `subdir` 分组 |
| 3 | `downloadModel` | 改用它落盘；GGUF 路径不变（仍是 `Mods/GGUF`），ONNX 进 `Mods/ONNX` |
| 4 | 文件树 | 支持 `formats` 过滤（默认 GGUF，可选 ONNX），每条带 `format` |
| 5 | 面板 | 文件列表显示格式与「多文件包」；ONNX 下载自动带 `subdir = repo`，落到 `Mods/ONNX/<owner>__<name>/` |

注意：ONNX 模型包是多文件（`*.onnx` + 外部数据 + `genai_config.json`），单个文件不构成可用模型；
面板把它们放进同一个 repo 子目录，用户逐个下载即可拼成模型包。

回归测试：`test/model-format-1985.test.mjs` 4 条 + ONNX 下载 UI 1 条。
## 1.9.84 — 模型搜索 → 选量化 → 下载 → 刷新 → 启动

用户要求：下载不该再让用户自己去找模型，而是「搜索、选择、下载、刷新、启动」。

| # | 改动 | 说明 |
|---|---|---|
| 1 | `lib/model-hub.mjs`（新） | hf-mirror 的 HF 兼容 API：搜索（`/api/models?search=`）与仓库文件树（`/tree/main?recursive=true`）；只走镜像、拒绝直连 HF、repo 形态校验（拒绝 `..` / 双斜杠 / 绝对路径） |
| 2 | 新端点 | `POST model/search`、`POST model/files` |
| 3 | 面板 | 「下载 GGUF 模型」卡片改成搜索框 → 结果列表（下载量/星标）→ 选量化（文件名/量化/体积，mmproj 标「视觉投影」）→ 下载；原手动 URL 收进「高级」折叠区 |
| 4 | 下载 | 复用既有 `downloadModel({ repo, file })`（镜像、8GB 上限、`.part` 清理、sha256），进度走 `state.download` 轮询 |
| 5 | 刷新 | 下载完成由 `perform` 的 finally 自动 `refresh()`，模型清单立即更新 |

真机验证（hf-mirror）：搜索 5 条结果 1.0 秒；`Qwen/Qwen2.5-1.5B-Instruct-GGUF` 列出 9 个 GGUF，Q2_K→Q8_0 的量化与体积解析正确。

回归测试：`test/model-hub-1984.test.mjs` 6 条、`test/model-hub-ui-1984.test.mjs` 2 条。
## 1.9.83 — 空闲回收默认 300 秒

用户要求：空闲时间调到 300 秒。

- `SLOT_DEFAULTS.idleSec`：60 → **300**（新建槽位的默认值）。
- `publicSlot` 里硬编码的 `idleSec == null ? 60` 兜底改用 `SLOT_DEFAULTS.idleSec`，避免两处默认值漂移。
- 现有配置：5 个槽位 `180 → 300`（改前已备份 `~/.dsh/dsh-npu.json.bak-idle300-<时间>`）。
- 自适应下限仍然生效：只有加载耗时超过 300 秒的模型才会把阈值拉长（封顶 900 秒）。
- Strata 的引擎空闲卸载保持 300 秒（`lazyLoad.strataIdleUnloadSec`）。

回归测试：全量 **1239 tests / 1234 pass / 5 skip / 0 fail**。
## 1.9.82 — 懒加载 / 显存策略

用户要求：优化懒加载设置，在**保留响应速度**的前提下尽可能压低显存占用。

### 真机数据（AMD RX 9070 XT + Tesla T10，16GB）

- Strata 35B 加载后 adapter dedicated **15948 MB**；空闲 20 秒后引擎卸载，回到 **3153 MB**（释放约 12.8GB），
  服务进程与端口保持，下次请求直接重新加载（实测 10.1 秒到 ready）。
- 5 个 llama.cpp 槽位模型合计约 9GB（1.0~3.8GB/个）；常驻 translate + 系统约 2.4GB。

### 改动

| # | 项 | 行为 |
|---|---|---|
| 1 | **显存压力回收** | GPU 剩余显存低于 `lazyLoad.minFreeVramMB`（默认 1024）时，即使没到 idleSec 也按 LRU 回收**一个**不忙的槽位；一次一个，避免一口气把正在用的全收了 |
| 2 | **自适应空闲阈值** | 空闲时间不低于一次冷启动耗时（`loadMs`，封顶 900s）：小模型仍按 60s 激进回收，加载 120s 的模型至少留 120s 才会被卸 |
| 3 | **常驻可抢占** | 默认不动「常驻」；`preemptKeepLoaded` 打开后，或显存低到阈值一半（OOM 边缘）时，常驻也按 LRU 一起回收 |
| 4 | **Strata 引擎级空闲卸载** | 把 `idle_unload_s` / `min_free_vram_mib` 写进 serve 的 run config 副本：闲置只卸权重、服务保活，比整进程回收快得多 |
| 5 | **面板「懒加载与显存」卡片** | 五个旋钮：按需加载开关、显存余量、自适应、抢占常驻、Strata 空闲卸载 / 加载门槛 |

### 实测（真机）

- `idle_unload_s=20` 时引擎日志：`the model unloads after 20.0 s without requests` →
  `model unloaded after 20 s idle; the next request loads it again`，adapter dedicated 15948 → 3153 MB。
- 采样口径：NVIDIA 走 `nvidia-smi`（压力回收用），AMD 走 Windows `\GPU Adapter Memory(*)\Dedicated Usage`。
  注意：**压力回收只对 NVIDIA 生效**（AMD 没有等价命令行采样），Strata 的卸载在引擎内部，与采样无关。

### MoE 自动分层（A）

用户要求：显存冗余够就全放显存，不够就分层加载到内存。llama.cpp 原生支持
`--n-cpu-moe N`（前 N 层专家留 CPU）/ `--cpu-moe`，缺的是**自动决策**。

| # | 改动 | 说明 |
|---|---|---|
| 1 | `lib/moe-plan.mjs`（新） | 纯函数：按模型大小、层数、专家占比（0.85）、空闲显存与上下文预留，算出 `--n-cpu-moe N` 或 `--cpu-moe` |
| 2 | `lib/gguf-meta.mjs` | `readGgufLimits` 增加 `expertCount`（MoE 判定） |
| 3 | `lib/supervisor.mjs` | `_applyMoeAuto()`：spawn 前注入；只对 llama.cpp 生效；用户显式设过 `n-cpu-moe` / `cpu-moe` / `-ot` 时一律不插手；日志给出理由 |
| 4 | 配置/面板 | `lazyLoad.moeAuto`（默认开），「懒加载与显存」卡片新增开关 |

真机档位（Ling-3.0-tiny MoE：24 层 / 128 专家 / 3.8GB，T10 16GB）：

| 空闲显存 | 决策 |
|---|---|
| 5000MB | `--n-cpu-moe 3`（前 3/24 层，约省 404MB） |
| 3000MB | `--n-cpu-moe 18`（约省 2423MB） |
| ≤2000MB | `--cpu-moe`（全部专家留 CPU） |

回归测试：`test/moe-auto-1982.test.mjs` 7 条。
### KV 策略：固定 Q8 量化 + Flash Attention + 落盘目录（B）

用户要求：KV 固定量化 Q8、开 Flash Attention、默认 KV 落盘复用。

| 项 | 默认值 | 说明 |
|---|---|---|
| KV 量化 | `-ctk q8_0 -ctv q8_0` | 显存约减半，质量几乎无损 |
| Flash Attention | `-fa on` | 与量化 KV 的常规搭配 |
| 内存 prompt cache | `--cache-ram 4096 --cache-idle-slots` | 空闲 slot 的 KV 留在内存，同前缀**自动复用**（llama.cpp 原生） |
| 落盘目录 | `--slot-save-path <dataRoot>/.cache/kv` | 目录就绪，`/slots/{id}?action=save|restore` 可用 |

注入点：`lib/startup-args.mjs` 的 `applyKvDefaults()`，在 `argsForSlot` 工厂与 supervisor `_spawn` 两处调用（幂等）。
用户显式写的任何一项（`-ctk` / `-fa` / `--cache-ram` / `--slot-save-path`）优先，不会被覆盖。

真机验证（b12182 / Index-Translate-2B / CUDA）：

- `llama_kv_cache: size = 12.75 MiB (2048 cells, 6 layers), K (q8_0): 6.38 MiB, V (q8_0): 6.38 MiB`
- `llama_context: flash_attn = enabled` / `Flash Attention over K/V rows enabled`
- `prompt cache is enabled, size limit: 4096 MiB` / `idle slots will be saved to prompt cache`

落盘 API 实测（b12182，2K ctx 的 2B 模型）：`POST /slots/0?action=save` body `{"filename":"kv-test.bin"}` →
`n_saved=15, n_written=40,502,444, save_ms=23.4`；`POST /slots/1?action=restore` → `n_restored=15, restore_ms=52.4`。
（注意：文件名必须放在 JSON body 里，query 参数不生效。）

**边界（重要）**：llama.cpp 的落盘没有自动 restore——`--slot-save-path` 只是让 save/restore API 可用。
自动恢复会把旧对话的 KV 接到新请求上（串味），所以默认只准备目录与保存能力，恢复需显式调用。
真正的"自动复用"是内存 prompt cache（`--cache-ram`），这部分默认已开。

回归测试：`test/kv-defaults-1982.test.mjs` 3 条。
### 回归测试

`test/lazy-load-1982.test.mjs` 7 条：默认值 / 归一化 / 自适应 / 压力回收 LRU 与常驻保护 / router 组不动 /
Strata config 副本 / 面板卡片保存。全量：**1228 tests / 1222 pass / 5 skip / 0 fail**。
## 1.9.81 — Strata 改成和 llama.cpp 一样的前台托管

用户要求：「严格按照 llama.cpp 一样内置」。之前 Strata 走 `strata launch`：它起一个 detached 的
owner host（后台常驻），命令退出后服务继续跑，插件只拿端口，退出/强杀时靠 stopAll 与启动期清理补救。

查下来官方本来就分两种形态（`strata runtime --help`）：

| 形态 | 命令 | 行为 |
|---|---|---|
| 后台服务 | `strata launch` / `runtime start` | detached 的 owner host 常驻，命令本身退出 |
| **前台服务** | `strata serve --config <run config>` | 前台常驻、杀进程即停（"it ends with this terminal"） |

`strata serve` 就是 `python -m serve.server`（OpenAI / Anthropic 兼容层）的官方前台包装，
与 llama-server 同构。本版把 Strata 槽位切到这条路径：

| # | 改动 | 说明 |
|---|---|---|
| 1 | **前台托管** | run config 存在且与本次期望一致（模型 / 上下文 / 卡）时，插件直接 spawn `strata serve --config … --output jsonl`；就绪用官方 jsonl 的 `ready` 事件判定（端口 / model id 一并拿到） |
| 2 | **进程归插件** | serve 是 supervisor 的**子进程**：`stop` 直接 `taskkill /T /F` 杀整棵树（引擎是它的子进程），空闲回收 / 切框架 / 退出都走同一套 |
| 3 | **Job Object** | serve 进程启动后 `assign` 进 DSH 的 kill-on-close job：DSH 退出/被杀时内核连带结束整棵树，不再依赖退出前的 stopAll 补救 |
| 4 | **配置引导仍走 launch** | run config 只有 launch 会派生（`<Strata 根>/launch/<preset>.json`）。缺失或过期时回退 launch 一次：它重新生成配置并起服务，本次照常可用；期间派生的 owner host / serve / 引擎同样继承 job |
| 5 | **自动回退** | 前台 serve 起不来（旧版 Strata 不认 `--output jsonl`、ready-file 不可写、引擎缺失）时清理半截进程并回退 launch，不会把用户卡死 |

### 真机验证（本机：AMD RX 9070 XT + Tesla T10）

- 环境修正：Strata 整体搬到了 `<dataRoot>/runtimes/Strata`，但 `paths.state_base()` 仍按
  `%LOCALAPPDATA%\Strata` 找组件，`strata serve` 报 "the component folder holds no engine package"，
  `strata doctor` 也判 engine missing。插件 spawn 时自动探测 `<Strata 根>/components` 并设
  `STRATA_COMPONENTS_DIR`（官方开关），launch 与 serve 都生效。
- 前台 serve 实测：`starting` → 加载 → `ready`，**14.2 秒**（模型已在页缓存；冷启动更久），
  `/v1/models` 返回 200 与 `qwen4-35b-a3b-custom-chat-strata`，stop 后子进程退出。
### 路径自探测（用户要求：不许写死，自探测 / 数据根为第一目的地）

| # | 位置 | 原来的写死 | 现在 |
|---|---|---|---|
| 1 | `lib/config.mjs` 数据根候选 | `D:\dsh-npu-data`、`E:\dsh-npu-data` 猜盘符 | 删掉；只认「配置里写的 → `DSH_NPU_DATA` → 配置目录旁 → `~` → 兜底」 |
| 2 | `lib/config.mjs` 配置文件 | 固定 `~/.dsh/dsh-npu.json` | `DSH_NPU_CONFIG` 可覆盖 |
| 3 | `lib/strata-service.mjs` ready 文件 | `os.tmpdir()` | `<dataRoot>/.cache/strata/` |
| 4 | `lib/detect.mjs` dxdiag 临时文件 | `os.tmpdir()` | 数据根 `.cache/tmp`（`warmDxdiagVram` 传 `tmpDir`） |
| 5 | `lib/oga-install.mjs` Python 候选 | `C:\Python312`、`D:\Python312` | `PYTHON312_DIR` > `LOCALAPPDATA` > `ProgramFiles` > `ProgramFiles(x86)` > 数据根 |
| 6 | `lib/oga-install.mjs` RyzenAI SDK | `D:\RyzenAI`、`C:\Program Files` 兜底 | `RYZENAI_DIR` > `ProgramFiles`（空就不猜） |
| 7 | `mcp-server.mjs` 配置 | `~/.dsh/dsh-npu.json` / `DSH_HOME` | 再加 `DSH_NPU_CONFIG` 优先 |
| 8 | `scripts/deploy.mjs` 目标/备份/报告 | `<deployTarget>`、`<backupRoot>`、`<workspace>` | `DSH_NPU_DEPLOY_TARGET` / `DSH_NPU_BACKUP_ROOT` / `DSH_NPU_REPORT_DIR`，默认落用户目录或临时目录 |
| 9 | `tools/*.mjs` ASAR | `<dshInstallDir>\...` | `DSH_ASAR` 或当前进程 `resourcesPath` |
| 10 | `bench/*`、两个脚本里的 flm.exe | `<flmDir>\...` | `FLM_EXE` 或 PATH 上的 `flm.exe` |

保留不动的「写死」只有两类：`HKLM:\SYSTEM\...` 这类 Windows 注册表路径（系统固定），
以及 `%LOCALAPPDATA%` 作为**最后候选**（FLM/Strata 的默认安装位置）——它不是第一目的地。

回归测试：`test/paths-autodetect-1981.test.mjs`（数据根不猜盘符 / DSH_NPU_DATA / 组件目录 / run config / dxdiag 临时文件）
与 `strata-foreground-1980` 里新增的 `--ready-file` 落在数据根断言。
回归测试：`test/strata-foreground-1980.test.mjs` 6 条（参数形状 / 配置一致性 / ready·failed·提前退出解析 /
服务层只 spawn 一次 serve + assign 到 job + snapshot 不泄漏 ChildProcess + stop 清记录）。
全量：**1215 tests / 1210 pass / 5 skip / 0 fail**。

仍未改变的事实：Strata 的 run config 只能由 launch 派生，所以**第一次**启动（或换模型/改上下文/换卡后）
会走一次 launch 引导；之后每次都是插件自己 spawn 的前台 serve。
## 1.9.80 — 显卡名字与 ECC 归因（用户截图三处）

用户截图（设置 → GPU 设备绑定 · 多显卡）：「9070 哪来的 ECC，名称不统一」。
截图里四行绑定下拉同时出现 `AMD RX 9070 XT 16G · ECC OFF`、`AMD Radeon RX 9070 XT 16G`、
`Tesla T10 16G · ECC OFF`、`NVIDIA Tesla T10 16G · ECC OFF`：同一张卡四个名字，AMD 还凭空多了个 ECC。

| # | 现象 | 根因 |
|---|---|---|
| 1 | **RX 9070 XT 显示 `· ECC OFF`** | 1.9.5 的兜底是「本机只有一张支持 ECC 的卡就认它」，跨厂商也照贴：Tesla T10 是唯一 ECC 卡，于是它的 ECC OFF 被贴到 AMD 的 Vulkan / ROCm 设备上。AMD 消费卡根本没有 ECC 概念（后端 `eccSupported` 恒为 null）。现在按「设备号 → 物理卡」精确取（用 `mapInventory` 算好的 `gpu.devices`），名字对不上时也只和**同厂商**的卡比，最后才在同厂商唯一 ECC 卡上兜底；再加一道厂商闸门，推断不出 NVIDIA 一律不显示 |
| 2 | **同一张卡两个名字** | 绑定下拉有两条渲染路径各写各的：后端设备串走 `deviceShortName()`（去掉 `Radeon`，得到 `AMD RX 9070 XT 16G`），Strata 那行走 `displayName` 原样拼（`0 AMD Radeon RX 9070 XT 16G`）；`Tesla T10` 又缺 `NVIDIA` 前缀。现在两条路径统一走 `gpuDisplayLabel()`：厂商前缀 + 官方型号（`Radeon` 不删）+ 归一后的标称容量。Strata 的物理卡序号只进 option value，不再显示成 `0 …` / `1 …`（用户追问「怎么还保留 0 和 1」）；只有同名同容量的重复卡（双 4090 这类）才缀「（卡 N）」，否则两个选项长得一样、没法选 |
| 3 | **给 Strata 选卡再保存会 500** | `DEVICE_BINDING_BACKENDS` 里有 `strata`，`DEVICE_ID_PATTERNS` 里却没有：任何非空且短于 32 字符的值都会在 `rule.re` 上抛 TypeError。旧版下拉存的是 30 多字的整串文案（超过 32 字符），恰好被长度判断挡掉只发一条「已忽略」告警，所以一直没暴露。补上 `strata: /^(\d+)$/`（物理卡序号，前导零归一），并让下拉的 option value 只放序号 —— 文案里的显存/ECC 以后再变也不会让绑定失配 |

回归测试：`test/gpu-device-ui.test.mjs`（用真机 fixture：AMD Radeon RX 9070 XT + Tesla T10 ECC OFF）
新增三条；`test/device-binding.test.mjs` 新增三条覆盖 `strata` 序号校验与归一。

## 1.9.79 — 逐寸排查（70 项修复与改进）

用户要求：「修 NPU 插件的 BUG，一寸一寸的查，一点一点的探，直到你觉得没有 bug 为止」。
这一版没有新功能，全部是排查出来的真缺陷；每条都有回归测试（见文末）。
重启后做了一轮**真机验证**（冷启动、按需加载、面板 API、框架更新检查、Strata CLI），又补了 6 条；第三轮（再次重启后）用真实调用又抓了 3 条；第四轮专门查**前后端交接与前端**，抓了 5 条；第五轮按用户要求统一存储目录（框架 → `runtimes`、模型 → `Mods`、不许写 AppData）并给更新流程补了「装完删旧版本 + 刷面板」，6 条；第六轮按用户要求把框架目录改成**一个框架一个文件夹**，3 条；第七轮整理模型目录，1 条；第八轮把模型目录按**格式**分类（GGUF / FLM / ONNX / Strata），1 条；第九轮按格式分类落地后逐项复查（迁移后的大小写、下载落点、散装扫描、面板重复字段等），9 条；另按用户要求删掉面板顶部重复的「配置自愈警告」，1 条；又按反馈给「推理运行时」卡片补上构建号，1 条；再让多卡提示的「知道了」真正持久化，1 条；最后补上两条漏注册的路由并修掉两个 flaky 测试，2 条；再把 Strata 补进「推理运行时」卡片，1 条；最后按用户要求让它**像 llama.cpp 一样在面板里安装/更新**，1 条；再补 GPU 绑定与清理无用字段，1 条；最后统一 Strata 绑定选项文案并修掉日志里一条假警告，1 条。

### P0 — 用户直接撞到

| # | 现象 | 根因 |
|---|---|---|
| 1 | **切到 Strata 100% 失败**，面板只显示 `found is not defined` | `inference.mjs` 的 strata 分支写了 `{ ...(found \|\| {}), path: direct }`，而 `found` 从未声明（真实变量叫 `modsHit`）。第六框架从发布起就点不进去 |
| 2 | **「启动参数」点保存必崩**，弹窗先关、无请求、无提示 | `client.js` 写的是 `String(target.saved \|\| []).join(' ')`：`String(array)` 已经是字符串，没有 `.join` → TypeError。图形化 preset 与手填命令行整条链路失效 |
| 3 | **硬件探测整体失败**（面板「探测失败」，后端链只剩 Vulkan 兜底） | detect 的 PowerShell 脚本对每张卡分别调 2 次 `Get-PnpDeviceProperty`，双显卡实测 15.5 秒 > `psJson` 的 15 秒上限。改读注册表里的 `LocationInformation`（0.03 秒），脚本降到约 2 秒 |
| 4 | **无 NPU 的机器却探出 12 个「USB Input Device」** | 兜底正则 `NPU\|Neural\|…` 没有词边界，`-match` 大小写不敏感，命中了 "USB **Inpu**t Device" 里的 `npu`。加 \b 与输入设备排除 |
| 5 | **Strata 服务被外部停掉后永远 502** | 外部服务没有子进程，`s.ready` 永远是 true，`ensure()` 直接短路；而连接失败又只在「收到响应」时才写 `lastError`。现在连接级错误 → 写 lastError + 清槽位，下一次请求重新拉起 |
| 6 | **Strata 启动途中点「停止推理」会留下孤儿服务**（显存不还） | `externalOwned` 要等 start 返回才置位，期间 `_kill` 看到 false 就不去停；launch 随后把服务拉起来。新增 `externalStarting`，期间 `_kill` 也走外部 stop（同一个 preset 队列，排在 start 之后） |

### P1 — 静默失效 / 假数据

| # | 现象 | 根因 |
|---|---|---|
| 7 | 改「模型启动参数」保存成功，重试毫无变化 | `ensure()` 的 `if (s.ready)` 短路发生在比较 INI 签名之前。把 `preset` / `mmproj` 纳入启动签名 |
| 8 | `load:true` 预热成功的模型立刻变「未加载」 | 先用未归一化的 `next` 建槽位（alias=文件名主干）再 `store.save`（归一化把 alias 改成 role）→ 签名变 → 自回收。改用归一化预览建槽位 |
| 9 | 切一次框架，调用名 / 任务勾选 / 模型级参数全被清空 | `candidate()` 重建槽位只继承 role/embed/llm/name 等，漏了 1.9.49/1.9.70/1.9.76 之后加的 alias/tasks/extraArgs/preset/think/reusePort/enabled |
| 10 | `flm` 模式下侧边栏显示的是 GPU 的利用率 | `index.js` 把 `backendPref`（默认是 `auto`）传给 loadMonitor，而它只认真实后端 id → NPU 的 busy-only 分支永不命中 |
| 11 | 安装运行时期间进度条永远不出现 | 轮询的放行条件改过了（`!g.pollDuringPending`），响应回来的丢弃条件还是只看 `g.pending` |
| 12 | 切换框架 / 启动推理后，调用表还是上一个框架的内容 | 成功后只 `syncDraftFromConfig`，没有 `refreshMultiSlots()`：并发能力文案、槽位清单全部滞后，旧框架的行冒充当前行（点移除 404） |
| 13 | `/v1/models` 给出的 model id，回收一次后拿它调用 404 | `_kill` 的 owned 分支把 `routerModel` 清了；而它正是对外广告、客户端原样回传的那个 id |
| 14 | 面板把加载失败的模型显示成绿色「已加载」 | `/slots` 从 1.9.30 起就带 `lastError`，前端从没读过；`runtimeView` 判的 `s.error/s.failed` 是 supervisor 不产出的字段（死代码） |
| 15 | 硬件缓存过期时面板卡 3.5 秒 | 注释声称「过期后先返回旧值、后台重探」，实际只有「进程刚启动、内存没值」时才这样；内存 TTL 过期后是同步重探 |

### P2 — 显示与口径

| # | 现象 | 根因 |
|---|---|---|
| 16 | 未开 embedding 的槽位，`/v1/models` 仍宣告 `embedding` 能力（调用 501） | `tasksForSlot` 只在「它是向量槽」时裁剪，没有反向裁剪「role 默认任务里带 embed」的情况 |
| 17 | 核显显存显示成「16 GB」却不带「（共享）」 | `mapInventory` 重建对象时丢了 detect 早已产出的 `integrated/vramShared/vramNote` |
| 18 | Intel / Qualcomm 的 NPU 机器上，FLM 项永久黄条且自动查找永远失败 | `hasNpu` 只看 `npus.length`，而 FLM 只支持 AMD XDNA2 |
| 19 | Job Object 自检报「已启用」但从未有进程加入 | 注释说自检会看 `jobAssigns`，实际没读；`jobAssigns=0` 时降级为 warn |
| 20 | `--model-draft` / `--model-url` 在 INI 里消失（无告警） | `router-agent` 的「自管参数」正则没有词边界，`--model` 前缀把这两个合法参数一起吞了 |
| 21 | embedding 槽位显式填的 mmproj 存一次就被清空 | 归一化对 `embed` 直接给 `''`，连用户显式值都不看（注释却写着「自己显式填」） |
| 22 | 面板显示 `CUDA0 · for GPU acceleration` | `parseUsingName` 没剥掉 `using CUDA0 for GPU acceleration` 的说明性尾巴 |
| 23 | `reusePort` 接管的槽位在面板/自检里恒报「未运行」 | status 的存活判定只认 `externalOwned`，接管型（`s.external && s.ready`）没算进去 |
| 24 | 首次切到 Strata 不带模型必 400，文案还说「先把 .gguf 放进 mods 目录」 | `fallbackModelFor` 没有 strata 分支，落到 `return ''` |
| 25 | 设置页永远看不到「已检测到 Strata x.y（路径）」 | 读的是 `sec.backends`，而 `securityOf()` 里没有 backends 字段 |
| 26 | 两个写点写出的 router INI 段名可能不同（撞上竞态会做出永久 ready 空壳） | `refreshRouterPreset` 用原始配置、`_ensureRouter` 用 `project()` 之后的槽位；统一为 `project()` |

### 真机验证（重启 1.9.79 之后）发现的第二批

| # | 现象 | 根因 |
|---|---|---|
| 27 | 收件箱名传 `..` 时消息写到 `mailbox/` 根，`stats()` 看不见（绕过 per-box 隔离） | `BOX_RE` 允许 `.` / `..`，`path.join(boxesRoot, '..')` 上跳一级。显式拒绝 |
| 28 | 修好 NPU 误判后重启，面板仍先显示 12 个假 NPU | 落盘硬件缓存默认活 24 小时，缓存的是**旧代码的结论**。加 `detector` 实现版本号，探测逻辑变更即失效 |
| 29 | 「配置」自检永久黄灯：5 条告警里 3 条是「显示名与模型不一致」的噪音 | 自动建槽时 `name` 就是 `role`（vision/memory/organize），这是有意的命名。`name === role` 时不再告警，真问题（局域网免 token / embedding 槽位）才浮出来 |
| 30 | **面板上根本切不到 Strata**：`fallbackModelFor` 只认 mods 里的 GGUF，而本机 mods 里 Ling/LFM/翻译模型 Strata 一个都不支持 | Strata 自己下好的模型在 `<data-dir>/models/*`，插件从没扫过。现在优先扫那里（pinned → 旧槽位 → Strata 数据目录 → mods），用户点「切到 Strata」能直接拿到 Qwen4 |
| 31 | memory 槽位（WeMM-Embedding）三头落空：INI 不写 `embeddings` → `/v1/embeddings` 501；`/v1/models` 不该广告；当 chat 用又必然失败 | 用户把它配成 `llm:true / embed:false`，而 DEP-07 只给一条黄字。现在**按模型能力自动修正**为 `llm:false / embed:true`（改的是能力标志，不是模型选择），INI 随即写出 `embeddings = true` |
| 32 | 面板改了投影文件不生效；结构字段清空后 INI 里 `mmproj` 行仍在 | 同一个投影文件有**两份数据**：结构字段 `slot.mmproj` 和模板 args 里的 `--mmproj`（slotFor 生成的）。router 的 INI 生成器会把模板翻译成键值，两份不一致就互相覆盖。现在结构字段是唯一事实来源，归一化时同步 args，单进程 spawn 也认结构字段 |
| 33 | 同一个模型在「刚启动」和「已加载」两种状态下 `/v1/models` 给出**不同的 id** | 只有加载过（`routerModel` 有值）时才广告 INI 段名；首次请求前掉进 `modelIdsOf` 分支，广告出文件名主干（`LFM3-Omni-2B-Q4_K_M`），加载后变成 `vision`。现在 llama.cpp 槽位一律给段名（alias 投影值） |
| 34 | `npu_vision(role='chat')` 把一个没有 mmproj 的纯文本槽位当能看图：先花 30–180 秒加载，再把带 image_url 的请求发过去换一个 500 | `resolveRoleSlot` 只判了 `mode==='chat'` 的能力，没判 `mode==='vision'` 的多模态。现在当场拒绝并列出真正能看图的 role |
| 35 | `npu_run({role:'memory', task:'summarize'})` 返回的是 `role=chat` 的结果 —— 调用方以为拿到的是 memory 的输出 | task 分支里 `find(accepts) || byTask`：指定的 role 做不了这个任务就静默回落。现在报错并指出该用哪个 role（role 名写错同样报错，不再随便挑一个） |
| 36 | 面板顶部的「配置自愈警告」**从来没显示过**（后端每次都下发了） | 读的是 `s.configWarnings`（state 顶层），而它在 `state.config.configWarnings`。改成读 config |
| 37 | 运行状态卡片 5 行全是模型文件名，看不出哪行是翻译/向量/对话 | `/slots` 一直下发 `role`，前端从没读过。现在模型名前加用途标签（模型名保留，1.9.76 不回退） |
| 38 | vision / memory / chat 三行显示同一个 `:2615` 和 `pid 39376`，看起来像状态错了 | 那是 router 共享进程。`/slots` 的 `via: 'router'` 没被消费，现在标「共享」并说明「停止这个进程会一起卸载」 |
| 39 | **部分槽位已加载时，没有任何按钮能把剩下的拉起来** | 1.9.17 把启动/停止合并成一个按钮，但只判「有没有在跑」。本机 vision/memory/chat 已就绪、translate/organize 未加载 → 只显示「停止推理」，用户只能先停全部再重启。现在补「加载剩余 N 个」（同一个 `POST /backend {load:true}`） |
| 40 | 「启动参数」里 ctx-size 滑块显示 8192，而槽位实际是 16384 | 滑块未显式设置时用 `fallback`，没读槽位当前生效值（`args` 里的 `-c` / `contextWindow`）。现在显示生效值，但**不写入 preset**（用户不动滑块就不会落盘） |
| 41 | 下载失败时提示「可在面板「下载镜像」里填一个 https 前缀」，但面板**没有这个输入框** | `updateMirror` 从 1.9.6 起后端就支持（默认 `https://gh-proxy.com/`，`off` = 直连），前端只读了 `updates.mirror` 展示、没有编辑入口。现在在「设置 → 运行环境」补上「框架更新下载镜像（可留空）」 |
| 42 | 把整个 Strata 从 `%LOCALAPPDATA%\Strata` 搬到 `<dataRoot>/runtimes/Strata` 后，面板报「未安装」 | `resolveStrataLauncher` 只认 AppData 默认根。现在**数据根优先**（`runtimes/Strata/terminal/current` → 版本目录从新到旧 → 安装根本身），AppData 只作最后兜底 |
| 43 | Strata 启动时数据目录仍会落到 `%LOCALAPPDATA%\Strata\Strata-data`（实测 `--plan` 去旧位置找模型报 `This file does not exist`） | `strataDataDir` 没配时插件不传 `--data-dir`，Strata 用自己的默认。现在自动探测：`<dataRoot>/runtimes/Strata/Strata-data`（现状）→ `<dataRoot>/Mods/strata`（新装），都必须在数据根内 |
| 44 | 模型目录在配置/日志里 `mods` 与 `Mods` 混着出现 | `MODS_DIRNAME` 统一成 `Mods`（用户要求：框架 → `runtimes`、模型 → `Mods` 两个目录分类）。Windows 上物理目录本就只有一个，改的是常量与显示名 |
| 45 | 用户没配 `dataRoot` 时，数据根兜底写 `%LOCALAPPDATA%\dsh-npu` | 用户明确要求「不允许默认写入 user 的 appdata」。兜底改为 `~/.dsh/dsh-npu-data`（DSH 配置目录的**子目录**，不污染 `.dsh` 根，也不碰 AppData） |
| 46 | 框架更新装完不删旧版本，`runtimes/` 里堆着 `-b11871`、`-b12100`、`-b12182.staging-*`（每个 CUDA 包 260MB + cudart 391MB） | 新增 `cleanupOldRuntimes()`：删同变体的旧构建与失败安装残留，`keep` 里的新装目录和其它变体一概不动，路径必须落在 `runtimes/` 内；删不掉只记日志，不让安装报错 |
| 47 | 框架更新装完面板不刷新，用户看到「已完成」但引擎版本/槽位状态还是旧的 | 前端 `absorb` 检测 `updates.progress` 的 running → done 迁移，主动 `refresh()` + `refreshMultiSlots()`（`updateSettled` 防重，done 会保留 10 分钟） |
| 48 | `runtimes/` 里一版一个目录（`llamacpp-cuda-b11871`、`-b12100`、`-b12182.staging-*`…），用户分不清哪个在用、也不敢删 | 改成**固定目录**：`runtimes/llama-cuda`、`llama-rocm`、`llama-vulkan`、`Strata`。启动时 `migrateRuntimeLayout()` 自动把最新的旧目录 rename 成固定名、其余旧目录与失败残留全部清掉（幂等，失败只记日志） |
| 49 | 更新装到新目录，旧的永远留着；改成固定目录后又要处理「旧 exe 正在跑」 | 安装改成**替换语义**：解压到 `.staging-*` → 校验 → 旧目录 rename 成 `.old-*`（被占用时报「请先停止推理」而不是 EPERM）→ 新目录就位 → 删旧。`installUpdate` 会在下载前先 `killAll()` |
| 50 | 固定目录之后，「装的是哪个版本」没有地方记 | 每个固定目录写 `.version`（如 `b12100`）。`installedLlamaBuild` / `installedBuildOfBackend` / `buildOfExePath` / `installedLlamaBuildOf` 全部改读它，读不到再回落旧目录名解析（兼容未迁移的机器） |
| 51 | 模型目录里有「只剩投影文件」的孤儿目录（本机 `Index-Translate-2B-GGUF/` 里就一个 637 MB 的 mmproj，主模型 11-19 已被删，列表里根本不显示） | 新增 `tidyModsDir()` + `POST mods/tidy`（进 confirmRoutes）：孤儿投影目录与空目录移到 `<dataRoot>/trash/<时间戳>/mods-orphan/`，**不删数据**；有主模型的目录和「有其它文件但没有 gguf」的目录一概不动。面板「模型库」卡片加了「整理模型目录」（二次确认） |
| 52 | 模型目录只按「一个文件夹一个模型」摆，不同格式（GGUF / Strata / 将来 ONNX）混在同一层，看不出哪个是哪种 | 改成**按格式分目录**：`Mods/GGUF`（llama.cpp 四档共用）、`Mods/FLM`（NPU）、`Mods/ONNX`（OGA）、`Mods/Strata`（Strata 自己的 data-dir）。启动时 `migrateModsLayout()` 把旧模型搬进 `GGUF/`、把 `runtimes/Strata/Strata-data` 搬到 `Mods/Strata`，再用 `rewriteModsPath()` 同步改写配置里的 `slots[].model` / `mmproj` / `args` / `pinned`（幂等）。`scanMods` 新旧布局都认，格式目录不会被当成模型 |
| 53 | `rewriteModsPath()` 在没有 dataRoot 时给路径重复拼 `Mods`（`…\Mods\m1` → `…\Mods\Mods\GGUF\m1`） | 宽松分支的 `m[1]` 已含 `Mods`，前缀不该再加一次。改成 `m[1].replace(/mods$/i,'Mods')` |
| 54 | `rewriteModsPath()` 会误改**不是数据根**下的同名目录（`D:/other/mods/foo.gguf` → `D:/other/Mods/GGUF/foo.gguf`） | 给了 `dataRoot` 就只认数据根下的 `Mods`；宽松匹配只在没有 dataRoot 时用（兼容旧调用） |
| 55 | 迁移后配置里 `mods` / `Mods` 两种写法混着出现（`translate` 等 4 个槽位是小写） | 迁移时用的是原路径前缀，把旧的小写带过来了。`rewriteModsPath()` 现在顺手规范化数据根下的 `Mods` 大小写（幂等） |
| 56 | `tidyModsDir()` 只扫 `Mods/*`，格式分类之后孤儿投影藏在 `Mods/GGUF/*` 里**永远发现不了** | 两个根都扫：`Mods/GGUF/*`（新布局）+ `Mods/*`（旧布局，跳过格式目录） |
| 57 | 下载 GGUF 模型仍落到 `Mods/llamacpp/`，跟新的 `Mods/GGUF/` 分家 | `llamaModsDir()` → `Mods/GGUF`；`listModels()` 保留扫 `Mods/llamacpp` 只为兼容旧下载残留 |
| 58 | FLM 的 home 联接目标还是 `Mods/flm` | 统一成 `Mods/FLM`（`flmDir()` 早已改，这两处漏了） |
| 59 | 面板「设置 → 运行环境」里**「数据目录」渲染了两遍**（同一行 `h(Field)` 复制了一份） | 删掉重复的那行；顺带把 hint 改成「模型在 Mods/（按格式分 GGUF、FLM、ONNX、Strata）」 |
| 60 | 面板多处文案还写着 `mods/flm`、`放在 mods 目录`、`把 .gguf 放进 mods 目录` | 全部改成 `Mods/FLM`、`Mods/GGUF`（用户看的地方不能和实际布局对不上） |
| 61 | `scanMods()` 只扫 `Mods` 根下的散装 gguf，**不扫 `Mods/GGUF` 根下的散装 gguf** —— 面板「下载 GGUF」装完的模型（落在 `Mods/GGUF/xxx.gguf`）会看不见 | 散装扫描抽成 `scanLoose(root)`，对 `Mods/GGUF` 和 `Mods` 各扫一遍 |
| 62 | 面板顶部「配置自愈警告」与「设置 → 局域网访问」里的警告**内容重复**（同一条「局域网免 token」显示两遍） | 删掉顶部那张卡片；设置页那条更具体（带同网段地址与处置建议）保留。配置自愈的其它项仍写日志，不影响排查 |
| 63 | 面板「推理运行时」只显示「已安装 + 包体积 + 路径」，**看不出当前装的是哪个构建**（用户反馈「推理运行时缺少显示」） | `backendStates()` 补 `version`（读固定目录的 `.version`），前端在标题行加 `b13024` 这样的 Tag（`dnp-runtime-version-<id>`）。`llama-cuda` 实测 `b13024`、`rocm` `b1367`、`vulkan` `b12110` |
| 64 | 多卡提示点「知道了」只是**内存态**，刷新页面就回来（用户要求：点掉后刷新/重启都不该再出现） | 配置加 `dismissedHints`（数组，id 形状校验 + 去重，最多 50 条）；新增 `POST hint/dismiss` 写盘；前端从 `config.dismissedHints` 读，点「知道了」同时 `post` 落盘。不用 localStorage —— 面板有主题纪律约束（client-contract 禁止本地存储标识），配置项还能跟着 dataRoot 备份 |
| 65 | **`mods/tidy` 与 `hint/dismiss` 没注册进 `ROUTES`，实测直接 404** —— 面板路由是白名单（`ROUTES`/`COMPAT_ROUTES`），只在 `index.js` 的 handlers 里写实现是不够的 | 两条都补进 `ROUTES`；顺手做了一致性核对：`ROUTES` 57 个 key 全部有实现、`requireConfirm` 8 条全在路由表、前端 27 个调用全有后端路由 |
| 66 | 两个测试在全量并行时偶发失败：`hybrid-cascade` 的「首段合格就提交」（`chunkDelayMs: 5` 被 CPU 争抢拉长，peek 时序抖动）、`adapter` 的 SSE 用例（`srv.close()` 没 await，连接/端口释放不及时） | cascade 用例去掉人为延迟（该用例不需要慢速）；adapter 的 5 处 `finally { srv.close() }` 改成 `await new Promise((r) => srv.close(r))`。连跑两次全量稳定 |
| 67 | 「推理运行时」卡片**没有 Strata 框架**（用户反馈）。两个原因叠加：`RUNTIME_IDS` 只登记了 flm + 三个 llama.cpp，且 `backendsOf()` 没把 `backends.strata` 带出来 | `RUNTIME_IDS` 加 `strata`；`backendsOf()` 补 `strata`；strata 行走独立分支（状态来自 `backends.strata.available`、版本 `0.2.28`、路径 `python`，**没有安装/卸载按钮** —— 它外部托管，给一个「重新探测」）。另拆出 `RUNTIME_PATH_IDS`（不含 strata），避免保存设置时凭空多写 `runtimePaths.strata` |
| 68 | Strata 之前只是「外部托管、只探测」，用户要求它应该和 llama.cpp 一样**安装操作都在面板里** | 新增 `lib/strata-install.mjs`：下载官方 `install.ps1`（先落盘再执行，不走 `irm \| iex`）→ 用 `STRATA_DATA_DIR=<dataRoot>/runtimes/Strata` + `STRATA_NO_PATH=1` 执行 → 直接装进数据根（不写 AppData、不改用户 PATH）→ 探测校验。更新走 `strata update --yes`。路由 `strata/install`（进 confirmRoutes）/`strata/update`；面板 Strata 行加「安装最新版 / 更新」按钮 |
| 69 | ①「GPU 设备绑定」里**没有 Strata**；②设置页的「Strata 安装路径 / 启动超时 / 数据目录」三个手填项**已经没用**（插件现在自动管安装与数据目录）；③「GPU · Strata 可执行文件」是**空框** | ①`DEVICE_BINDING_BACKENDS`（前后端）加 `strata`，它的候选取自**物理 GPU 列表**（`--gpu` 要的是物理序号，与 llama.cpp 的后端内设备号不同），`strata-service` 从 `deviceBinding.strata` 取；②删掉三个字段（配置键保留兼容）；③该字段改为**只读显示探测结果**（`backends.strata.python` + 版本） |
| 70 | ①Strata 绑定下拉的选项只有 `0 AMD Radeon RX 9070 XT`，与上面三行的 `AMD RX 9070 XT 16G · ECC OFF` 不统一；②日志里每次配置迁移都出现 `provider 重建失败：Cannot read properties of null (reading 'refresh')` | ①选项改用 `displayName` + 显存 + ECC（与其它行同格式）；②`applyRuntimeConfig()` 里 `providerMgr` 启动早期还是 null，加 `if (providerMgr)` 守卫 —— 没建好说明这次配置变化与 provider 无关，跳过而不是打假警告 |

### 验证

- 单元测试 **1200 条全过**（新增 `test/fix-sweep-1979.test.mjs` 22 条、`external-selfheal-1979.test.mjs` 3 条、hardware-cache 1 条、model-tasks 1 条、mailbox 1 条 + 既有 1147 条）。
- **Strata 真机验证**（本机 0.2.28）：`--version` / `launch --status --output json` / `scan <不支持模型>` / `scan <Qwen4 目录>` / `launch --plan`（参数组合）/ `launch --stop --preset`（无服务时 exit 0）/ `launch` 对不支持模型的失败 JSON：插件对这些输出的解析假设**全部成立**。
- 硬件探测实测从 15.5 秒降到 3.9 秒（含 nvidia-smi）。

### 注意

升级后请重启 DSH：本次改的是插件运行时（`lib/*.mjs` 与 `index.js`），已加载的进程不会自动换新代码。

---

## 1.9.78 — 第六框架 Strata（外部托管服务）

用户要求：「除了 llama 框架外加一个最新的 Strata」。

### 为什么是「并列」而不是「替代」

llama.cpp 跑通用 GGUF（翻译 / 视觉 / 语音 / 小对话），但**稀疏 MoE** 的玩法不一样：
Qwen4-35B-A3B、Qwen3.8-Flash-Next、Inkling-2-Mini、Hy4-Flash 这类模型总参数远大于显存，
要靠「GPU 热缓存 + CPU 冷专家 + SSD 查表 + 投机解码」才能跑起来。llama.cpp 没有这套调度，
Strata 有；反过来说 Strata 只认它自己支持的模型族，Ling / LFM / 翻译模型仍要走 llama.cpp。
所以两者是并列的两个框架，插件顶部会同时列出来。

### 接入模型（与其它五个框架最大的不同）

其它框架都是「一个前台 exe + 参数，进程在跑 = 服务在跑」。Strata 不是：

- `strata launch` 自己下载引擎/模型、写 run config、调 `runtime.start` 起一个**后台常驻服务**，
  命令打印地址后**退出**。也就是说「子进程退出」在它这里 = 启动完成，而不是「进程死了」。
- 它自己选卡（没有 `--list-devices`，也没有 `GGML_VK_VISIBLE_DEVICES` 那套），
  设备绑定对它不适用。

硬套原来的 spawn 模型会让 supervisor 在 launch 退出的瞬间判定失败。所以 supervisor 新增了
**externalService** 路径（`_ensure` 分流 / `_kill` 真停 / 空闲回收 / status 标 `via: external`），
插件只接管它给出的端口，后续转发、路由、计费与其它后端完全一致。

### 新增文件

| 文件 | 职责 |
|---|---|
| `lib/strata.mjs` | 无状态 CLI 层：路径归一、`--version` 探测、`scan` 模型校验、`launch` / `stop` / `--status`、JSON 解析 |
| `lib/strata-service.mjs` | 有状态层：每槽位一个 preset + 端口 + **串行队列**（防止 stop 与 start 交错把刚起来的服务停掉） |
| `test/strata-1978.test.mjs` | 10 条：路径归一 / JSON 解析 / argv 拼装 / 失败文案 / scan / 命名 |
| `test/strata-supervisor-1978.test.mjs` | 4 条：ensure / 启动失败清槽 / 停止真停 / 空闲回收 + 常驻跳过 |

### 改动

- `lib/policy.mjs`：`BACKENDS.strata`，新增硬件档 `gpu-discrete`（Strata 没有 CPU 路径，必须有 NVIDIA/AMD 真卡）。
- `lib/capability.mjs`：按单模型框架处理（一个服务一个模型）。
- `lib/config.mjs`：`BACKEND_PREFS` 加 `strata`；新增 `strataExe` / `strataStartTimeoutSec` / `strataDataDir`；
  `modelFamilyOfBackend('strata') = 'gguf'`，允许 llama.cpp ↔ Strata 迁移同一个模型文件。
- `lib/inference.mjs`：`INFERENCE_BACKENDS` 第六项；`prepare` 绕过 `service.prepare`（那套会去扫一个不存在的 `runtimes\strata-bXXXX`）；
  切换时把 exe 写进 `strataExe` 而**不是** `llamaExe`（否则会污染 llama.cpp 的全局单值）。
- `lib/supervisor.mjs`：`externalService` 钩子 + `externalOwned` 标记。
- `index.js`：装配 `createStrataService`；`addSlot` 用 `strata scan` 在**添加时**就挡住不支持的模型；
  面板 `backends.strata` 暴露版本/安装路径（5 分钟缓存，探测一次要起 Python）；插件退出时 `stopAll()`。
- `client.js`：框架列表第六项、设置页「Strata 安装路径 / 启动超时 / 数据目录」、状态文案。

### 边界（写清楚，免得被当万能）

1. **只跑 Strata 支持的模型族**。添加槽位时会调 `strata scan`：不认识的架构直接 422，
   不会等到点「启动」才在几十行下载日志里失败。
2. **单模型**：一个 preset 一个服务。多模型请用 llama.cpp（router），或分别建不同框架的槽位。
3. **首次启动要下引擎**（本机实测 537MB，Hugging Face / GitHub 慢时可能十几分钟）。**模型不由插件下载**：槽位走 `--model-path`，模型必须先在盘上（可先用 `strata launch --family ...` 或 Strata 桌面版下好）。默认超时 14400 秒，可在设置里改；
   下载进度会每 15 秒写一行进插件日志。
4. **后台常驻**：服务不在 DSH 的 Job Object 里。插件正常退出会异步停掉；
   被强杀时下次启动前会先清理同一 preset 的残留（`launch --status` 命中才停，不误伤用户自己起的 Strata）。
5. **不接管设备绑定**：Strata 自己按显存挑卡；要用哪张卡请在 Strata 侧配置。

### 自审修复（「一寸寸找」那轮）

上线前又逐文件过了一遍，下面这些是**真 bug**，都已修并有回归测试或源码断言：

| # | 问题 | 后果 | 修法 |
|---|---|---|---|
| 1 | `addSlot` 对 strata 调 `svc.slotFor('strata')`（只认 llamacpp 前缀，返回 null） | 落盘一个没有 model/backend 的空槽位 | 借 llamacpp 的推断，再改回 backend/id |
| 2 | 切换框架时 `candidate()` 只按 mods 找模型 | 面板里填了绝对路径的 Strata 槽位「切换时消失」 | 绝对路径优先，其次 mods |
| 3 | 设置页保存 400「未知配置字段」：`panel-api.KNOWN_CONFIG_KEYS` 与 `inference.configure.allowed` 都没加三项 | **Strata 的路径/超时/数据目录根本存不进去** | 两处白名单同时补齐，并把 `strataExe/strataDataDir` 加进运行时快照（改动才回收引擎） |
| 4 | 「添加模型」按钮用 `!addBackendMulti` 判断 | 单模型框架（strata/flm）**永远无法添加第一个模型** | 改成「已满才禁用」（`curFull`） |
| 5 | `defaultStrataRoot` 把 `STRATA_DATA_DIR` 当成 LocalAppData 用 | 用户设了该变量时永远报「未安装」 | 它本身就是安装根，直接拼 `terminal\current` |
| 6 | 预设名 slug 与 Strata 的 `S.slug` 不同（点号、数字开头） | `launch --status` 返回的名字对不上，清理失效 | 与 S.slug 对齐（`[a-z0-9_-]`、首字符加 `l`、48 截断） |
| 7 | `canMigrateSlots` 按「同族」让 llama.cpp ↔ Strata 互搬槽位 | 切到 Strata 时把 Ling/翻译模型整套搬过去，全部启动失败 | Strata 不参与同族搬迁 |
| 8 | 探测串行挂在慢数据之后、且并发会起两个 Python | 首屏多等 1.2 秒；state 与 /backends 同时打时双份开销 | 并行 + inflight 去重；保存配置后立即失效缓存 |
| 9 | `stop` 先删 live 再停；`stopAll` 不看 pending；stop 与 start 并发 | 停止失败却显示已停；退出时留下刚拉起的服务 | 先停成功再删记录；pending 集合；stop/stopAll 入同一队列 |
| 10 | launch 抛异常（超时/被杀）后不清理 | runtime 残留占端口/显存，下次撞「already running」 | 异常路径也 `strataStop` 一次再抛 |
| 11 | 视觉开关按 `slot.mmproj` 判断 | 会触发一次 0.9GB 的 Vision 下载（慢网下像卡死） | 按 `scan` 里实际存在的 vision 文件决定 |
| 12 | strata 槽位 `name` 用 alias | 每次保存都多一条「显示名与模型不一致」告警（噪音） | name 用模型文件名主干（与 llama 槽位一致） |
| 13 | 默认启动超时 1800s / `DEFAULT_START_TIMEOUT_MS` 1h 不一致 | 首次下引擎（537MB）在慢网下会被腰斩 | 统一 14400s（4h），配置与兜底一致 |
| 14 | 绝对路径可能被 mods 里的同名文件顶掉 | scan 通过、跑的是另一个模型 | 两条路径（addSlot / candidate）都改成绝对路径优先 |

另有 3 条测试本身的问题一并修了：`client.test` 的 4000 字符窗口失效（改成按 handler 边界截取）、
`add-follows-startup` 的 `draftBackend` 断言（改为「直接取 curBackend」，因为 `mmDraft.backend` 会过期）、
以及 `INFERENCE_BACKENDS[4]` 这类按**下标**取框架标签的写法（插入 strata 后下标指向了错的框架）。

### 验证

- 单元/集成：`node --test test/strata-1978.test.mjs test/strata-supervisor-1978.test.mjs` 共 17 条全过。
- **用插件自己的代码**跑了一次端到端（不是手敲 CLI）：`createStrataService().start()` → 48s 就绪、
  返回 `{ok, port, modelId}`；`/v1/models` 与 `/v1/chat/completions` 正常；`stop()` 干净下线。
- **真机端到端已通过**（本机 RX 9070 XT / gfx1201，Strata Terminal 0.2.28，引擎 `0.1.74-windows-x86_64-hip-rx9070`）：
  - 模型 Qwen4-35B-A3B Compact（10.7GB）+ PLE-Q4（10.73GB）+ MTP（0.36GB），三份文件 SHA-256 与
    `strata_control/qwen4_family.py` 的 FILES 表逐字节一致；
  - `strata scan` 识别为 `qwen4-35b-a3b / Compact`，`use` 非空、`can_start: true`；
  - 用**插件同款命令**启动成功：
    `strata launch --model-path <Compact.strata> --custom-label dsh-chat --save-preset dsh-chat
    --port 18081 --context 8192 --ple q4 --access local --no-api-key --yes --no-tui --output json`
    → `{"ok":true,"urls":["http://127.0.0.1:18081"],"profile":"launch-dsh-chat"}`；
  - `GET /v1/models` 返回 id `qwen4-35b-a3b-custom-dsh-chat`；`POST /v1/chat/completions` 正常出字
    （本机实测 prompt 92–158 tok/s、decode 31–32 tok/s，8–40 token 的小请求）；
  - `strata launch --stop --preset dsh-chat` 后端口立即下线、`launch --status` 的 running 为空。
- 全量回归：**1142 tests / 1136 pass / 3 skipped / 3 fail**。3 条失败全部是
  `detectHardware` 在本机超时（PowerShell 5.1 的 `Get-PnpDevice` + 逐设备 `Get-PnpDeviceProperty`
  实测 11.4s + NPU 查询 4.0s = 15.4s，超过插件 `psJson` 的 15s 超时），与本次改动无关：
  改动前的基线同样失败这 3 条。
- 真机踩到、并已在代码里处理的三个坑：
  1. **系统代理挂死下载**：本机 `KuaijiasuCore` 在 127.0.0.1:7892 做全局加速，Strata 走注册表代理时
     引擎下载停在同一字节数不动；把它放到直连/HTTP1.1 分段后 537MB 引擎几十秒下完。
     （插件不替用户改代理，但启动日志里会如实显示停在哪个阶段。）
  2. **PLE 精度要按盘上文件传**：Strata 默认「内存够就 Q8_0」，而用户只下了 Q4 时 launch 直接报
     「Qwen4-35B-A3B-PLE-Q8_0.gguf is missing」。现在 `strata-service.start()` 先 `scan` 一次，
     按 `use.files.ple` 的实际文件名决定 `--ple q4|q8`。
  3. **model id 不是插件的 alias**：Strata 的 id 是 `<family>-custom-<label>`。实测它接受任意
     model 名（回显自己的 id），但为了客户端侧「名字对得上」，启动后会读 `/v1/models` 并把真实 id
     记进 `s.routerModel`，复用 router 的请求改写机制。

## C1 配套 — 燧心 MCP 服务器（`mcp-server.mjs`）

按路线图的 C1 落地：把 `npu_roles` / `npu_run` / `npu_vision` 暴露给任何支持 MCP 的程序（VS Code / Cursor / 脚本），**不要求 DSH 在场**。

### 两条设计原则

1. **零重写**：工具定义直接调 `lib/agent-tools-service.mjs` 的 `createAgentToolDefs()`。如果这里另写一套，就会出现「DSH 内的 npu_run」与「MCP 的 npu_run」行为分叉——那种分叉极难排查，用户只会说「有时候对有时候不对」。
2. **不依赖宿主**：走燧心自己的 HTTP 端口（`/v1`）。地址解析顺序：`DSH_NPU_BASE_URL` 环境变量 → `~/.dsh/dsh-npu.json` 的 `frontPort`。**一律拼 `127.0.0.1`**，因为 1.9.77 起了双栈，写局域网 IP 会在断网时失效。

### 启动

```bash
node mcp-server.mjs                                   # stdio
DSH_NPU_BASE_URL=http://127.0.0.1:47300/v1 node mcp-server.mjs
```

已加进 `package.json`：`bin` 暴露 `dsh-npu-mcp`，`exports` 暴露 `./mcp-server`。

### 自测踩到的坑

第一次跑 `npu_roles` 返回 **`roles: []`**，而 `tools/list` 完全正常。原因是 `capabilitySnapshot(getConfig(), getStatus())` **两个参数缺一不可**——我只给了 `status`，`config.slots` 是空的，于是角色分组自然为空。修正后 `config.slots` 与 `status` 来自**同一份** `/v1/models` 快照。

这条写进了测试（`给工具的 config 与 status 必须同源`），防止以后有人只改一半。

### 与 DSH 内版本的唯一差异

`ensureSlot: null` —— **MCP 侧不点火**。理由是 MCP 客户端不该因为一次模型冷启动（实测 3~8 秒）就超时。没加载时工具会返回「warming」文案让客户端稍后重试，而不是阻塞等待。

### 真机验证

用 stdio 驱动完整 JSON-RPC 链路：

```
initialize -> {name: dsh-npu, version: 1.0.0}
tools/list -> npu_roles, npu_run, npu_vision
npu_roles  -> 返回 5 个 role（chat / translate / vision / organize / memory）
npu_run    -> [role=translate · task=translate · 5.9s] | Hello, world.
```

### 测试

新增 `test/mcp-server-1980.test.mjs`（8 项）：语法可解析、复用 createAgentToolDefs（并断言**没有**自己实现 runGenerate/pickVisionSlot）、端点不硬编码、四个协议方法齐全、失败用 `isError` 而非 JSON-RPC error、config 与 status 同源、不点火、真机 stdio 握手拿到三个工具且都带 `inputSchema`。

燧心全量 1124 项 `fail 0`（含新增 8 项，耗时 155s）。

## 1.9.77 配套（profile 配置层）— A2 会话标题换本机模型 · A3 新增 npu-local-direct provider

按 npu-interop-roadmap-20261111.md 的 L0 档落地。**本节是纯配置改动**，不涉及插件代码，因此不单独占版本号——真相是 profile 的 `cordis.patch.yml`，改完重启 DSH 生效。

### A3：把燧心 /v1 注册成独立 provider

新增 npu-local-direct（api: openai-completions，baseURL: http://127.0.0.1:47300/v1），模型选择器里可直接选本机模型当普通 LLM 用。

**为什么不复用 opencode-proxy 的 modelsync**（路线图 v2 写错了这一条）：dsh-plugin-opencode-proxy/lib/modelsync.js 不是「任意 OpenAI 兼容端点通用器」——PROVIDER_ID 写死 opencoderfree、baseURL 写死 127.0.0.1:8791，只有 applyModelsToDoc 的形参可换，没有对外暴露「任意端点」入口。正确做法是照它的写法新加一条。

**几个关键取值**：

| 项 | 值 | 理由 |
|---|---|---|
| baseURL | 127.0.0.1:47300/v1 | 1.9.77 起了双栈，loopback 那条永远在；写 LAN IP 的话拔网线/换网段就一起失联 |
| apiKeyEnv | **不设** | 燧心 loopback 来源免 token。不设时 llm-pi-ai 走 harnessApiKeyAuth，凭据为空 → 请求不带 Authorization，正好匹配 |
| defaultContextWindow / defaultMaxTokens | 4096 / 512 | 本机槽位实测全是 4096 上下文，不能按云端习惯给大值 |

**模型 id 必须与 GET /v1/models 的 data[].id 完全一致**，否则 /v1/chat/completions 直接 404。实测本机这 4 个可对话（第 5 个 WeMM-Embedding-2B-Q4_K_M 是向量模型，不该进 chat 列表）：

```
✓ Ling-3.0-tiny-abliterated-APEX-I-Compact      (chat)
✓ LFM3-Omni-2B-Q4_K_M                          (vision，input 含 image)
✓ Index-Translate-omni-2B.Q4_K_S               (translate)
✓ surya-2                                      (organize / OCR)
```

**踩过的坑**：translate 这个短名**不在** /v1/models 里——_advertisedModels() 对路径型模型优先给「去后缀的文件名」，所以实际 id 是 Index-Translate-omni-2B.Q4_K_S。（translate 只有在请求侧按身份匹配时可用，列表里不会出现。第一次就写错成 translate，核对时才发现。）

### A2：会话标题改由本机小模型生成

改 session-title-llm 这一条（它挂的就是 @deepseek-ai/dsh-session-title-first-prompt-llm）：

```yaml
- id: session-title-llm
  config:
    targetWords: 5
    targetCjkCharacters: 10
    maxInputBytes: 4096
    maxOutputTokens: 256     # 原 4096
    timeoutMs: 20000         # 原 60000
    provider: npu-local-direct
    model: Ling-3.0-tiny-abliterated-APEX-I-Compact
```

**为什么只配这一个 bundle**：dsh-experimental-auto-review **不能**这样配——它没有 Config schema（全文 static Config 命中 0），provider/model 是运行时从 session.requestHeader().config 快照来的，写在 patch 里不生效。路线图 v2 把两者说成同一类东西是错的，v3 已更正。auto-review 保持原状。

**覆盖语义是按键替换而非深合并**（已核 applyPatches 实现：target[key] = value，config 整个键被替换）。所以原 patch 里的 targetWords / targetCjkCharacters / maxInputBytes / maxOutputTokens / timeoutMs 五个必填项必须原样带上，漏一个就是 undefined 直接抛错。

**两个上限为什么要降**：
- maxOutputTokens 4096 → 256：标题只是一行字。4096 是给云端模型的宽松上限，放在 4096 上下文的本机模型里等于不给输入留空间。
- timeoutMs 60000 → 20000：冷启动要加载模型，20 秒是等得起又不至于卡住整个标题生成的上限。

### 端到端实测

用与 llm-pi-ai 完全一致的请求形态（system prompt 照抄 session-title-first-prompt-llm 的实现）打真实端点：

```
GET  /v1/models           -> 200
POST /v1/chat/completions -> 200
title -> "NPU互操作开发路径规划与关键项排除"
```

14 个字的标题，语义准确，耗时约 0.3 秒（prompt 26 token / 输出 2-14 token）。

### 需要重启才生效

profile 的 cordis.patch.yml 是**启动时**组合的（readProfilePatches → composeEntries）。改完必须重启 DSH 才会加载新 provider 与新的标题路由。

### 校验做了什么

- cordis.patch.yml 用 DSH 自带的 js-yaml（从 asar 抽出）解析：13 个顶层条目、结构正确。
- npu-local-direct 按 llm-pi-ai 的 profile schema 逐字段校验：api 在 PROTOCOLS 白名单内、baseURL 非空、每个 model 的 contextWindow/maxTokens 为正整数、input 只有 text/image —— 全部通过。
- 4 个模型 id 与线上 /v1/models 逐一比对，全部命中。

### 未做

- **auto-review 换本机模型**：不可配置，要换只能改它的源码。而且 2B 模型做评审本来就更糟（见路线图 D 档）。
## 1.9.77 — G0 双栈监听 · G1 `ctx.provide('npu')`

按 `npu-interop-roadmap-20261111.md` 的 L1 档落地。这两条是后面所有联动项（语音、MCP、跨机、回落）的共同地基，不修它们，每一项都得绕路。

### G0：绑 LAN IP 时 `127.0.0.1` 也必须可达

**事故现场（实测复现）**：`bindHost = 192.168.1.3` 时，`192.168.1.3:47300/v1/models` 返回 200，而 `127.0.0.1:47300` **积极拒绝**。原因是 `_listen()` 里只有一次单值 `server.listen(port, bindHost)`。

**后果不是理论风险**：所有同机插件/脚本只能写死局域网 IP；拔网线、换网段、开热点时，本机自用也一起断。

**修法**：绑具体 LAN IP 时，额外在 `127.0.0.1` 开一条**同端口、同 handler**的监听。

实测确认 Windows 上同端口分别绑 LAN IP 与 loopback 各自独立、互不抢答（无需 `reusePort`——那是负载均衡，不是双栈）。

```js
const sup = new NpuSupervisor({ bindHost: '192.168.1.3', frontPort: 47301, slots: [] })
await sup.start()
sup.frontURLs   // { loopback: 'http://127.0.0.1:47301/v1', lan: 'http://192.168.1.3:47301/v1', port: 47301 }
sup.securityInfo().listenAddrs  // ['192.168.1.3', '127.0.0.1']
```

改动点（全部在 `lib/supervisor.mjs`）：

| 位置 | 变化 |
|---|---|
| 构造函数 | 新增 `this.servers = []`（全部监听）；`this.server` 保留为主监听，老引用不必改 |
| `_bindAddrs()` | **新增**。决定要听几个地址：LAN IP → `[LAN, 127.0.0.1]`；loopback / `0.0.0.0` / `::` → 只一条 |
| `frontURLs` | **新增**。分开报 `loopback` 与 `lan`；`frontURL` 旧语义不变（跟随 bindHost） |
| `_listenOn()` | **新增**。对指定 server 做一次性 listen |
| `_bringUp()` | **新增**。主地址失败则整体失败；**副监听失败只降级**，不把代理判死 |
| `_closeAllListeners()` | **新增**。rebind 前整体关掉一组监听（只关一条会端口泄漏） |
| `start()` / `rebind()` / `_cleanupServer()` / `dispose()` | 全部改为按**监听列表**处理，不再假设只有一条 |
| `securityInfo()` / `status()` | 新增 `listenAddrs`、`dualStack`、`fronts`，面板/诊断不必再猜 |

**几个必须记住的约束**：

1. **两条监听必须共享同一个端口**。`frontPort = 0` 时两个 server 会各自拿到随机端口，所以 port=0 时副监听跟随主监听的**实际**端口，而非再分配一个。
2. **不用 `0.0.0.0` 代替双栈**：绑 `0.0.0.0` 会让「局域网开放」变成关不掉（局域网一定可达），而用户关掉「局域网访问」时我们要的是真不可达。
3. **副监听失败必须降级**：它的职责只是「本机自用不受断网影响」，挂了不该把整个代理判死。

**配套修复**：provider adapter 的 `getBaseURL` 从 `sup.frontURL` 改成**优先取 loopback**。旧行为下，绑 LAN 时 DSH 自己的模型选择器也走 `http://192.168.1.3:47300/v1`，拔网线就一起失联——明明模型就在本机。

### G1：`ctx.provide('npu')`

**现状**：`index.js` 里 `ctx.provide` 命中 **0 条**，同进程插件只能「读面板 state 猜端口 + 猜模型名」。棱镜（companion-memory）就是活证据——它读 `/plugins/dsh-npu/panel/state`、写死 `DEFAULT_FRONT_PORT = 47300`，端口一改就失联。

**新增**：

```js
ctx.provide('npu', {
  baseURL,        // 本机 /v1（loopback，断网/换网段/开热点都不受影响）
  lanBaseURL,     // 局域网 /v1（给别的机器用）
  port,           // 两条监听共用的实际端口
  roles(),        // 与 npu_roles 工具同源
  ready(role),    // 该 role 是否已加载
  ensure(role),   // 点火，不等待
  capabilities(), // 整体快照
  dualStack(),    // 诊断：副监听是否真的起来了
  version,
})
```

**三条设计约束**（都是为了不把它做成第二个 supervisor）：

1. **只读快照**：除 `ensure()` 外全部是查询；`ensure()` 也只对已存在且已启用的槽位点火，**不提供启动/停止/改配置的入口**。
2. **不泄漏 supervisor**：消费者拿不到 `sup` 本体，改不了槽位、关不掉进程。测试专门盯着这条。
3. **判定复用同一份实现**：`roles()` 直接调 `capabilitySnapshot`、`ensure()` 直接调 `resolveRoleSlot`——与 `npu_roles` 工具、面板是同一套判定。否则「面板说能用、工具说不能用」的分叉会立刻出现。

**降级**：`ctx.provide` 不存在或抛错时只记日志，代理端口与 `npu_run`/`npu_vision` 工具照常可用。

### 测试

- **新增 `test/dual-stack-1977.test.mjs`（7 项）**：LAN+loopback 双通、同端口、`frontURLs` 分报、只绑 loopback 不加监听、`rebind` 往返不泄漏端口、`dispose` 不留残端、副监听被占用时降级、`0.0.0.0` 不重复开。
- **新增 `test/npu-service-1977.test.mjs`（7 项）**：`ctx.provide` 真实调用（去注释后匹配，防「注释里写了就算过」）、字段齐全、不泄漏 supervisor、幂等、不可用时降级、字段惰性（sup 晚于 provide 就绪）、provider 走 loopback。
- **修 `test/jobkill.test.mjs`**：把「固定 sleep 1200ms 后判 pid」改成**轮询到 5 秒超时**。并发跑全量时父进程 exit 后系统回收可能超过 1.2 秒，会把「还在回收」误判成「Job 没生效」；单独跑永远通过，因此长期被当成偶发。
- **修 `test/archive-slip-1973.test.mjs`**：`listen(0)` 拿到的随机端口**可能落在 Node 的禁用端口表里**（10080 就在表内）。此时服务端能正常监听，但客户端 `fetch` 抛 `bad port`，测试报「包必须被拒绝」——看着像安全校验失效，实际是被误伤。改成「撞到禁用端口就换一个」。

**回归**：全量 1116 项，`fail 0`（串行 `--test-concurrency=1`，耗时 106s）。并发跑时有 2 项因端口/时序竞争偶发失败，加固后消失。

### 真机验证

用真实配置（`bindHost = 192.168.1.3`、`frontPort = 47301`）起空监督者：

```
监听=192.168.1.3+127.0.0.1
http://127.0.0.1:47301/v1/models  -> 200   <- 修复前是「积极拒绝」
http://192.168.1.3:47301/v1/models -> 200
```

注意：**正在运行的 47300 仍是旧版本进程**，需要重启 DSH（或重载插件）才会切到双栈。

### 未做（下一档）

- **A2/A3**：session-title bundle 换 provider、新增 `npu-local-direct` provider（纯配置）
- **B2/C1**：忆匣摘要、MCP server
- **C4/C5**：跨机双通道、云端回落（默认关 + 强制标记）
