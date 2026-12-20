import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

/* ===== 1.9.17：合并按钮 / 状态灯 / 更新检查节流 / 多模型分流 ===== */

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const clientJs = () => fs.readFileSync(path.join(root, 'client.js'), 'utf8')

test('启动/停止合并为一个按钮：未运行只有启动，运行中只有停止', () => {
  const src = clientJs()
  // 二者在同一处 if/else 里互斥渲染，不可能同时出现
  assert.match(src, /canStop/, '要有判断"是否该显示停止"的逻辑')
  assert.match(src, /dnp-start-btn/)
  assert.match(src, /dnp-stop-btn/)
  // 不能是两个并列的按钮（旧实现的形状）
  assert.doesNotMatch(src, /kind: 'primary', icon: 'play'[\s\S]{0,300}kind: 'secondary', icon: 'stop'/,
    '启动与停止不能并列渲染')
})

test('状态灯：四个阶段有独立颜色语义，停止后熄灭', () => {
  const src = clientJs()
  assert.match(src, /dnp-status-lamp/, '要有状态灯组件')
  // 阶段必须分开：框架 / 模型 / 就绪 / 异常
  for (const stage of ['pulling', 'loading-model', 'ready', 'error']) {
    assert.ok(src.includes("'" + stage + "'") || src.includes('"' + stage + '"'), '缺少阶段：' + stage)
  }
  assert.match(src, /dnp-lamp-seg/, '要有分段灯带')
  // 熄灭态由 CSS 提供（idle 时所有段都不 is-on）
  const css = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  assert.match(css, /dnp-lamp-seg/, '样式要打进产物')
})

test('runtimeView 区分「准备框架」与「加载模型」两个阶段', async () => {
  // 直接检查产物里的字符串——这两个文案是阶段区分的用户可见证据
  const src = clientJs()
  assert.match(src, /正在准备运行时/, '要有"准备框架"文案')
  assert.match(src, /正在加载模型/, '要有"加载模型"文案')
  assert.match(src, /启动失败/, '异常要有明确文案')
})

test('框架更新：启动时检查一次并节流，不装定时器', () => {
  const index = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  assert.match(index, /AUTO_CHECK_MIN_GAP_MS/, '要有自动检查的最小间隔')
  assert.match(index, /lastCheckedAt/, '要用上次检查时间做节流')
  assert.match(index, /跳过启动期运行时更新检查/, '节流时要留日志，别静默')
  // 手动检查不受节流影响，且同时刷新 Strata 最新版检查
  assert.match(index, /checkUpdates: async \(\) => \{[\s\S]{0,400}updater\.check\(true\)[\s\S]{0,400}strataUpdateAvailability\(true\)/)
})

test('多模型：槽位 id 可并存（不再是恒定的 main）', async () => {
  const { BackendService } = await import('../lib/backend-service.mjs')
  const svc = new BackendService({ dataRoot: 'D:\\_tmp_shapes', log: () => {} })
  const FILE = 'D:\\mods\\a.gguf'
  const a = svc.slotFor('llamacpp-vulkan', FILE, { slotId: 'chat', alias: '对话模型', role: 'chat' })
  const b = svc.slotFor('llamacpp-vulkan', FILE, { slotId: 'memory', alias: '记忆检索', role: 'memory' })
  const c = svc.slotFor('llamacpp-vulkan', FILE, { slotId: 'translate', alias: '翻译模型', role: 'translate' })
  assert.notEqual(a.id, b.id, '不同用途的槽位 id 必须不同，否则互相顶掉')
  assert.notEqual(b.id, c.id)
  // 不传 slotId 时保持旧行为，单模型场景不受影响
  assert.equal(svc.slotFor('llamacpp-vulkan', FILE).id, 'main', '不传 slotId 应保持 main（向后兼容）')
})

test('多模型：alias / role 能在配置里存住（否则保存一次就丢）', async () => {
  const { normalizeConfig } = await import('../lib/config.mjs')
  const r = normalizeConfig({
    slots: [
      { id: 'memory-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: 'D:/m/a.gguf', alias: '记忆检索', role: 'memory' },
      { id: 'translate-llamacpp-vulkan', backend: 'llamacpp-vulkan', model: 'D:/m/b.gguf', alias: '翻译模型', role: 'translate' },
    ],
  })
  const cfg = r.config || r
  assert.equal(cfg.slots[0].alias, '记忆检索', 'alias 不能被 normalize 剥掉')
  assert.equal(cfg.slots[0].role, 'memory', 'role 不能被 normalize 剥掉')
  assert.equal(cfg.slots[1].alias, '翻译模型')
  // 缺省 role 要是 chat，不是空
  const d = normalizeConfig({ slots: [{ id: 'x', backend: 'flm', model: 'm' }] })
  assert.equal((d.config || d).slots[0].role, 'chat')
})

test('模型调用表：单一入口 + 调用名展示（1.9.21 统一单/多模型）', () => {
  const src = clientJs()
  /**
   * 1.9.21 设计变更：旧的「多模型同时推理」卡片已并入**统一调用表**。
   * 不再有「单模型 / 多模型」两个模式——配 1 行就是单模型，配 N 行就是多模型。
   * 所以这里断言的新契约是：调用表存在、每行有调用名、增删接口仍在。
   */
  assert.match(src, /dnp-calltable-card/, '模型页要有「模型调用表」卡片')
  assert.match(src, /dnp-callid-/, '要显示每个模型的调用名（插件按它分流）')
  assert.match(src, /dnp-calltable-count/, '要显示当前是单模型还是多模型在分流')
  assert.match(src, /slot\/add/, '要有新增槽位接口')
  assert.match(src, /slot\/remove/, '要有移除槽位接口')
  // 用途仍在，但按端点分档（chat / audio / embeddings）
  for (const role of ['memory', 'translate', 'vision', 'stt']) {
    assert.ok(src.includes("'" + role + "'"), '缺少用途：' + role)
  }
  // 端点分档是本次设计要点：6 个用途归到 3 个端点
  for (const ep of ['/v1/chat/completions', '/v1/audio/transcriptions', '/v1/embeddings']) {
    assert.ok(src.includes(ep), '缺少端点标注：' + ep)
  }
})
