/**
 * 1.9.77：修「在模型库设了启动参数，加入模型槽位后不生效」。
 *
 * 用户报的现象拆成两条根因：
 *
 *   ① `addSlot` 重建槽位时**只保留了 enabled**。
 *      模型库 → 某模型 → 「启动参数」设好 → 回调用表重新「添加」同一 role →
 *      `svc.slotFor()` 生成全新的 fresh，`preset` / `extraArgs` / `contextWindow` /
 *      `think` 全部回落到默认值。参数在界面上还显示「已设置 N 项」，启动时已经没了。
 *      （与 1.9.73 那个「点一次就把参数丢了」是同一类中间层丢字段。）
 *
 *   ② 单进程启动路径不认 `contextWindow`。
 *      模板 `buildSlotArgs()` 把 `-c 4096` 硬编码进 args，`_spawn` 只替换 `{ctx}`
 *      占位符——模板里没有占位符，所以面板把上下文改成 16384 后单进程依旧 4096。
 *      router 路径早就对（结构字段 emit 在模板之后，后写覆盖），只有这条路漏了。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const indexSrc = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
const supSrc = fs.readFileSync(path.join(root, 'lib', 'supervisor.mjs'), 'utf8')
const addSeg = indexSrc.slice(indexSrc.indexOf('addSlot: async'), indexSrc.indexOf('addSlot: async') + 9000)

test('1.9.77 addSlot 重建槽位时保留 preset / extraArgs 等启动参数', () => {
  assert.ok(addSeg.length > 1000, '应能定位到 addSlot 段落')
  assert.match(addSeg, /\bcarry\b/, 'addSlot 应有 carry 保底对象')
  for (const k of ['preset', 'extraArgs', 'think', 'idleSec', 'keepLoaded', 'tasks', 'reusePort']) {
    assert.ok(addSeg.includes("'" + k + "'"), '保留字段应含 ' + k)
  }
  assert.match(addSeg, /\.\.\.carry/, 'push 时应展开 carry 覆盖 fresh')
  assert.ok(addSeg.indexOf('...carry') > addSeg.indexOf('{ ...fresh'), 'carry 必须在 fresh 之后展开')
})

test('1.9.77 addSlot 的 contextWindow 不再硬写 4096（本次 > 已保存 > 默认）', () => {
  assert.match(addSeg, /exists && Number\(exists\.contextWindow\) > 0/, '应沿用已保存的 contextWindow')
  assert.match(addSeg, /const cw =/, '应抽出 cw 回落链')
})

test('1.9.77 单进程启动路径用 slot.contextWindow 覆盖模板里的 -c', () => {
  assert.match(supSrc, /wantCtx/, '应有 wantCtx 覆盖逻辑')
  assert.ok(supSrc.includes("args[i] === '-c'"), '应识别 -c 写法')
  assert.ok(supSrc.includes("args[i] === '--ctx-size'"), '应识别 --ctx-size 写法')
  assert.ok(supSrc.includes("startsWith('--ctx-size=')"), '应识别 --ctx-size= 写法')
  // 覆盖必须在 presetToArgs 之前：router 的优先级是 模板 < 结构字段 < preset
  const iCtx = supSrc.indexOf('wantCtx')
  const iPreset = supSrc.indexOf('presetToArgs(filterPresetForSlot(s.preset, s))')
  assert.ok(iCtx > 0 && iPreset > iCtx, 'ctx 覆盖必须排在 preset 之前，否则界面参数反而赢不了')
})

test('1.9.77 覆盖逻辑：三种 ctx 写法都能改，没有就不动', () => {
  const apply = (argsIn, cw) => {
    const args = argsIn.slice()
    const wantCtx = String(Number(cw) || 8192)
    for (let i = 0; i < args.length; i += 1) {
      if ((args[i] === '-c' || args[i] === '--ctx-size') && i + 1 < args.length) { args[i + 1] = wantCtx; break }
      if (args[i].startsWith('--ctx-size=')) { args[i] = '--ctx-size=' + wantCtx; break }
    }
    return args
  }
  assert.deepEqual(apply(['-m', 'x', '-c', '4096', '-ngl', 'all'], 16384), ['-m', 'x', '-c', '16384', '-ngl', 'all'])
  assert.deepEqual(apply(['--ctx-size', '4096'], 8192), ['--ctx-size', '8192'])
  assert.deepEqual(apply(['--ctx-size=4096'], 8192), ['--ctx-size=8192'])
  assert.deepEqual(apply(['-m', 'x'], 16384), ['-m', 'x'], '模板里没有 ctx 参数时不应凭空加')
})