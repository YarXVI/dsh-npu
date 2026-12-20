/**
 * 1.9.54：三个参数改成滑块（用户要求）
 *
 * 用户原话：「GPU 卸载 CPU 线程以及最大上下文可以参考 LM Studio 那样做滑块，
 * 不然用些用户也不知道究竟能设置多大多小，给你直接填个 999999 那你不炸了吗」
 *
 * 这组测试锁两件事：
 *   ① 滑块范围来自**真实数据**，不是拍脑袋；
 *   ② 数据缺失时退回手填，不编造范围。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { readGgufLimits } from '../lib/gguf-meta.mjs'

const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** 从源码里抠出 sliderRangeOf 跑一遍（同 ± 单元测试里抠函数的做法） */
import vm from 'node:vm'
function extractSliderRangeOf() {
  const marker = 'function sliderRangeOf(item, ctx) {'
  const a = clientSrc.indexOf(marker)
  assert.ok(a >= 0, 'client.js 里应有 sliderRangeOf')
  let i = a
  let brace = 0
  for (; i < clientSrc.length; i++) {
    if (clientSrc[i] === '{') brace++
    else if (clientSrc[i] === '}') { brace--; if (brace === 0) break }
  }
  return clientSrc.slice(a, i + 1)
}
const SLIDER_FN = extractSliderRangeOf()
const sliderRangeOf = vm.runInNewContext(`(${SLIDER_FN})`)

test('1.9.54 readGgufLimits：读真实 GGUF 头拿到上下文与层数', () => {
  const f = 'D:/DSHQK/SuiXin/Mods/Ling-3.0-tiny-abliterated-APEX-GGUF/Ling-3.0-tiny-abliterated-APEX-I-Compact.gguf'
  if (!fs.existsSync(f)) { console.log('    跳过：本机没有该模型'); return }
  const r = readGgufLimits(f)
  assert.equal(r.contextLength, 131072, 'Ling-3.0 的 context_length 应为 131072')
  assert.equal(r.blockCount, 24, 'block_count 应为 24')
  assert.equal(r.architecture, 'bailingmoe3')
  assert.ok(r.embeddingLength > 0)
})

test('1.9.54 readGgufLimits：读不到时返回 null 字段（不编造）', () => {
  const r = readGgufLimits('D:/does/not/exist.gguf')
  assert.deepEqual(JSON.parse(JSON.stringify(r)),
    { contextLength: null, blockCount: null, embeddingLength: null, expertCount: null, architecture: '' })
})

test('1.9.54 sliderRangeOf：ctx-size 上界 = 模型声明的 contextLength', () => {
  const r = sliderRangeOf({ slider: 'model.contextLength', step: 1024 },
    { limits: { contextLength: 131072 } })
  assert.equal(r.max, 131072, '上下文滑块不能超过模型训练上下文')
  assert.equal(r.min, 512, '最少给 512')
  assert.equal(r.step, 1024, '上下文按 1024 步进（token 数太细没意义）')
})

test('1.9.54 sliderRangeOf：n-gpu-layers 上界 = blockCount', () => {
  const r = sliderRangeOf({ slider: 'model.blockCount', step: 1 },
    { limits: { blockCount: 24 } })
  assert.equal(r.max, 24, '层数滑块不能超过模型总层数')
  assert.equal(r.min, 0)
})

test('1.9.54 sliderRangeOf：threads 上界 = 物理核数（不是逻辑核数）', () => {
  const r = sliderRangeOf({ slider: 'cpu.physical', step: 1 },
    { cpu: { logical: 32, physical: 16 } })
  assert.equal(r.max, 16, '应该用 physical，超线程对矩阵运算没帮助')
})

test('1.9.54 sliderRangeOf：physical 缺失时退回 logical', () => {
  const r = sliderRangeOf({ slider: 'cpu.physical', step: 1 }, { cpu: { logical: 32 } })
  assert.equal(r.max, 32, '拿不到物理核数时退回逻辑核数，总比不给好')
})

test('1.9.54 sliderRangeOf：数据缺失 → null（调用方退回手填）', () => {
  assert.equal(sliderRangeOf({ slider: 'model.contextLength' }, {}), null)
  assert.equal(sliderRangeOf({ slider: 'model.blockCount' }, { limits: {} }), null)
  assert.equal(sliderRangeOf({ slider: 'cpu.physical' }, { cpu: {} }), null)
  assert.equal(sliderRangeOf({ slider: 'model.contextLength' }, null), null)
  // 非 slider 项也返回 null
  assert.equal(sliderRangeOf({ kind: 'number' }, {}), null)
})

test('1.9.54 三个参数已标成 slider', () => {
  for (const key of ['ctx-size', 'n-gpu-layers', 'threads']) {
    const i = clientSrc.indexOf("key: '" + key + "'")
    assert.ok(i > 0, '应有 ' + key)
    const seg = clientSrc.slice(i, i + 400)
    assert.match(seg, /kind: 'slider'/, key + ' 应改成滑块')
    assert.match(seg, /slider: '(model\.(contextLength|blockCount)|cpu\.physical)'/,
      key + ' 应声明滑块数据来源')
  }
})

test('1.9.54 n-gpu-layers 支持「全部」特殊值', () => {
  const i = clientSrc.indexOf("key: 'n-gpu-layers'")
  const seg = clientSrc.slice(i, i + 400)
  assert.match(seg, /allowAll: true/, 'n-gpu-layers 应允许 all')
  // DOM 里要有「全部」按钮
  assert.match(clientSrc, /dnp-param-all/, '应有「全部」按钮')
  assert.match(clientSrc, /'全部'/, '按钮文案应为「全部」')
})

test('1.9.54 滑块行是上下布局（左右塞不下滑轨）', () => {
  assert.match(clientSrc, /\.dnp-param-row\.is-slider\{[\s\S]{0,160}?flex-direction:column/,
    '滑杆行必须改上下布局，否则 168px 的控制列放不下可用的滑轨')
})

test('1.9.54 滑块兼容两种浏览器内核', () => {
  // Chrome/Edge 用 -webkit-，Firefox 用 -moz-
  assert.match(clientSrc, /::-webkit-slider-thumb/, '应有 WebKit 滑块样式')
  assert.match(clientSrc, /::-moz-range-thumb/, '应有 Firefox 滑块样式')
  assert.match(clientSrc, /::-webkit-slider-runnable-track/, '应有 WebKit 轨道样式')
  assert.match(clientSrc, /::-moz-range-track/, '应有 Firefox 轨道样式')
})

test('1.9.54 滑轨两端显示刻度（让用户知道范围）', () => {
  assert.match(clientSrc, /dnp-param-scale/, '应有刻度容器')
  // 刻度两端分别是 min 和 max
  const i = clientSrc.indexOf("const scale = h('div', { className: 'dnp-param-scale' }")
  assert.ok(i > 0, '应有 scale 片段')
  const seg = clientSrc.slice(i, i + 300)
  assert.match(seg, /range\.min/, '刻度左端显示 min')
  assert.match(seg, /range\.max/, '刻度右端显示 max')
})

test('1.9.54 后端 state 带 CPU 核心数（滑块定标尺用）', () => {
  const indexSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(indexSrc, /const cpuInfo = \(\) => \{/, 'index.js 应有 cpuInfo()')
  assert.match(indexSrc, /logical/, '应给逻辑核数')
  assert.match(indexSrc, /physical/, '应给物理核数')
  assert.match(indexSrc, /cpu: cpuInfo\(\)/, 'hardware 里应带 cpu')
})

test('1.9.54 模型清单带 limits（滑块上界的来源）', () => {
  /**
   * 1.9.75：扫描改成「文件夹 = 模型」后，读 limits 的入参从 `full`
   * 变成选中的主模型路径（`main.path`）。断言放宽到「引入了 + 用上了」。
   */
  const modsSrc = fs.readFileSync(new URL('../lib/mods.mjs', import.meta.url), 'utf8')
  assert.match(modsSrc, /readGgufLimits/, 'scanMods 应引入 readGgufLimits')
  assert.match(modsSrc, /limits: readGgufLimits\(/, '每个模型应带 limits')
})
