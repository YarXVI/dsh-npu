import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

/* ===== 1.9.16：用户反馈的六项，逐条锁定 ===== */

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const clientJs = () => fs.readFileSync(path.join(root, 'client.js'), 'utf8')

test('GPU 落点：已绑定但未启动时不再报「注意」（用户：设置好了却还显示落点问题）', async () => {
  const { createProbe } = await import('../lib/probe.mjs')
  const probe = createProbe({
    configFile: () => 'x.json',
    getConfig: () => ({
      dataRoot: '',
      deviceBinding: { 'llamacpp-vulkan': 'Vulkan0', 'llamacpp-cuda': 'CUDA0' },
      slots: [],
    }),
    getBackend: () => ({ runtimeRoot: '' }),
    getSupervisor: () => ({ status: () => ({ slots: [] }) }),
    getLogFile: () => '',
    getHybrid: () => ({ enabled: false }),
    getPanelMounted: () => false,
    getSecurity: () => ({}),
    getConfigDrift: () => [],
    getModels: async () => ({ flm: [], gguf: [] }),
    // 硬件探测注入：无 NPU、有 AMD+NVIDIA 卡，避免真跑 PowerShell
    detect: async () => ({
      available: true, known: true, npus: [], gpus: [
        { name: 'AMD Radeon RX 9070 XT', vendor: 'amd', vramMB: 16304, vramGB: 16, virtual: false },
        { name: 'NVIDIA Tesla T4', vendor: 'nvidia', vramMB: 15360, vramGB: 16, virtual: false, busId: '7:0.0' },
      ],
    }),
  })
  const h = await probe.health({ force: true })
  const item = (h.items || []).find((x) => x && x.id === 'device')
  assert.ok(item, '应有 GPU 落点这一项')
  if (!item) return
  assert.notEqual(item.state, 'warn', '绑定了设备但还没启动，不该判「注意」——用户什么都没做错')
  assert.equal(item.state, 'ok')
})

test('多卡提示：点「知道了」后彻底消失，不再留「重新显示」', () => {
  const src = clientJs()
  assert.doesNotMatch(src, /multivendor-restore/, '不该再渲染"已收起/重新显示"那一行（用户明确不要）')
  assert.match(src, /multiVendorDismissed/, '仍要保留可收起的开关本身')
})

test('推理模式卡：去掉重复的「用此模式启动」按钮，也不再需要「保存并切换」', () => {
  const src = clientJs()
  assert.doesNotMatch(src, /dnp-apply-start/, '「用此模式启动」按钮要删掉（启动入口在上方运行卡里已有）')
  /**
   * 1.9.45：用户要求「点击框架立刻弹窗确认是否切换，确认就切，取消就不切。
   * 而不是给一个选择表单保存切换按钮还非常不显眼」。
   * 所以「保存并切换」按钮也从这里删掉了，改成点框架即弹确认框。
   * 下面锁住新入口，防止有人把它退回成两段式表单。
   */
  assert.doesNotMatch(src, /dnp-save-mode/, '「保存并切换」按钮应已移除（改为点框架弹窗确认）')
  assert.match(src, /dnp-switch-confirm-btn/, '必须有弹窗里的「确认切换」按钮')
  assert.match(src, /requestSwitch/, '点框架要走 requestSwitch（先弹窗）而不是直接写盘')
  // 上方运行卡的主启动按钮还在（否则用户没法启动）
  assert.match(src, /dnp-start-btn|启动推理/, '主启动入口不能丢')
})

test('GGUF 下拉框：choicesFor 按 modelKey 去重，不出两个同名项', () => {
  const src = clientJs()
  assert.match(src, /function choicesFor/, '要有 choicesFor')
  // 去重实现依赖 seen + modelKey
  assert.match(src, /seen\.has\(key\)/, '要按 key 去重')
})

test('配置文件：失效 flm.exe 路径会被清掉（用户两次反馈的残留）', async () => {
  const { normalizeConfig } = await import('../lib/config.mjs')
  const r = normalizeConfig({ exePath: 'E:\\Bonsai2-Lab\\fastflowlm\\flm.exe', flmExe: '' })
  assert.equal((r.config || r).exePath, 'flm', '失效路径必须清掉，不能只在界面上藏起来')
})
