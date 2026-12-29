/**
 * dsh-npu 浏览器侧面板（燧心 · Hearthcore 4.0）· 0.1.0
 *
 * 单文件 React 脚本（宿主 __ModuleLoader__ 注入 react），无构建期依赖。
 * 设计约束（本轮硬要求）：
 *   - 颜色/字号/圆角一律来自宿主 --dsw-* token；不定义面板私有 CSS 变量、不写 !important、
 *     不写 body[data-ds-dark-theme] 选择器（深浅色由 token 自己切）。
 *   - 不横向滚动（760 / 1024 / 1400），长路径 overflow-wrap:anywhere，不裁切文案。
 *   - 页签 tablist 键盘可达（←/→/Home/End），aria-selected 唯一；错误 role=alert、进度 role=status。
 *
 * 后端契约（1.5.0 实测，真实夹具 _npu-optimize-20261103/live-fixtures/state.json）：
 *   GET  state            → { config, runtime, status, health, models(扁平数组), backends{chosen,devices,list}, inference{selected,options,oga}, updates, startupArgs, csrfToken, rev, configDrift }
 *   POST backend {id, model?, load}  → 切换/加载（load:true 时等模型 ready 才返回，慢）
 *   POST runtime/stop {}             → 只停止推理进程（runtimeEnabled 按需启动策略保持不变）
 *   GET  health / POST health/refresh → 自检项（fix 只允许 health/refresh 触发，其余走「查看」）
 *   GET  diagnostics / logs?tail=100
 *   POST config {patch} / model/select / model/download / runtime/download / model/delete
 *   POST slot/evict / flm/migrate / runtime/remove / startup-args/reset / updates/check  ← 需 confirm:true
 *
 * 1.9.0 两处面板改动：
 *   1. NPU 门控（hasNpu）：没有 NPU 时默认隐藏 flm / amd-hybrid 两个框架，可手动「仍然显示」
 *      （内存态，不写配置）。判定降级顺序见 hasNpu() 注释。后端字段：
 *      state.backends.hardware = { gpus: [], npus: [], available: bool } | null
 *   2. 安装即最新版：POST runtime/download {id} 直接装官方 Release 最新版，失败回退。
 *      返回 { id, exe, version, source: 'latest'|'pinned'|'existing', fallbackReason?,
 *             notes?, latest?: {version, page} | null, downloaded?, already? }
 *      文案必须区分 latest / pinned(内置回退) / existing(沿用本机已有)，见 installNotice()。
 *
 * 启动状态机（沿用 v1.4.0 经验，适配 1.5.0 契约）：
 *   - 写操作 pending 期间按钮禁用，轮询请求被 abort 且 g.pending 守卫；
 *   - 成功返回即把响应里的 runtime 合并进本地 state 并 gen+=1 立刻点亮；
 *   - 轮询在发请求前记录 gen，响应回来 gen 变了就丢弃（防止 3s 旧快照把运行态冲回去）；
 *   - 刚点亮的槽位有 20s 覆盖层，期间即便某次 state 未带 ready 也显示运行中；
 *   - >12s 未完成给「首次加载约 60–90 秒，请勿重复点击」的慢加载文案。
 *
 * 面板源码位于 ui-src/*，通过 `npm run build:client` 打包生成单文件 client.js（由宿主按 client 入口直接加载）。
 * 样式层是内联的 DSH 原生组件工具层（design/dsh-native-toolkit.css 的冻结副本）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-npu',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useState, useRef, useEffect } = React