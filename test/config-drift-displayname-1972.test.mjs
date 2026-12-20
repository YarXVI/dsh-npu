import test from 'node:test'
import assert from 'node:assert/strict'

import { configDrift, ConfigStore } from '../lib/config.mjs'

/**
 * 1.9.72：设置页那条常驻黄框
 *   「配置与 profile 默认值不一致 / 字段：displayName（自动修正告警见自检）」
 *
 * 用户截图（2026-11-07）：这条提示**永远在**，点「保存设置」也消不掉。
 *
 * 根因不是算错，而是设计没跟上：displayName 在面板「显示名称」输入框里**本来就允许用户改**，
 * 改完保存 → 磁盘值 ≠ profile patch 的种子值 → 漂移检测如实报出来。
 * 但对用户毫无行动价值：那是他自己刚改的，patch 里的值只是「没人改过时的初始值」。
 *
 * 这里同时钉住两件事：
 *   1. displayName 不再参与漂移（用户自己的选择不算「不一致」）
 *   2. **有功能后果**的键（exePath / lanAccess / frontPort）仍然要报 —— 不能顺手把检测弄哑
 */

test('1.9.72 displayName 是用户可编辑的展示字段，不报 profile 漂移', () => {
  const disk = { displayName: '本机 NPU' }
  const defaults = { displayName: '本机推理' }
  assert.deepEqual(configDrift(disk, defaults), [], '用户改过的显示名称不该被判为配置不一致')
})

test('1.9.72 有功能后果的键仍然如实报漂移（不能把检测整体弄哑）', () => {
  const disk = { displayName: '本机 NPU', exePath: 'C:/tools/flm.exe', lanAccess: true, frontPort: 52630 }
  const defaults = { displayName: '本机推理', exePath: 'flm', lanAccess: false, frontPort: 47300 }
  const drift = configDrift(disk, defaults)
  assert.ok(drift.includes('exePath'), 'exePath 不一致必须报')
  assert.ok(drift.includes('lanAccess'), 'lanAccess 不一致必须报')
  assert.ok(drift.includes('frontPort'), 'frontPort 不一致必须报')
  assert.equal(drift.includes('displayName'), false)
})

test('1.9.72 ConfigStore.drift() 是面板用的入口，同样不再因 displayName 报错', () => {
  // 不落盘：直接构造一个内存态 store（persist 到临时文件也不影响本断言）
  const store = new ConfigStore({
    file: '',
    defaults: { displayName: '本机推理', exePath: 'flm' },
    log: () => {},
  })
  // file 为空时 raw() 读到空配置 → 用 'flm' 默认值与空盘比对，displayName 不该出现
  const drift = store.drift()
  assert.equal(drift.includes('displayName'), false, 'displayName 不能出现在面板漂移告警里')
})

test('1.9.72 相同值仍然不算漂移（回归：别把规则改成永远返回空）', () => {
  assert.deepEqual(configDrift({ lanAccess: true }, { lanAccess: true }), [])
  assert.deepEqual(configDrift({ lanAccess: true }, { lanAccess: false }), ['lanAccess'])
})
