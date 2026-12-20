/**
 * 1.9.52：模型启动参数 —— 图形化表单（用户要求）
 *
 * 用户原话：
 *   「不是所有人都能记得 llama.cpp 的指令写法，还是得有个简单直观的界面，
 *     指令框作为高级模式呈现，想要易用就得类似于 LM Studio 那样图形化操作」
 *   「只保留常用参数设置吧，不太常用的一起和直填指令框丢进高级模式里去」
 *
 * 这组测试锁三件事：
 *   ① 参数表本身（后端白名单）—— key 必须是 llama.cpp 真实存在的 flag；
 *   ② 优先级链路 —— 命令行 > 图形化 > 模板 args > 结构字段；
 *   ③ 三个曾经会让"界面改了没反应"的陷阱不能复发。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'

import {
  BASIC_PARAM_GROUPS, ADVANCED_PARAM_GROUPS, KNOWN_PRESET_KEYS,
  presetToArgs, normalizePreset,
} from '../lib/slot-params.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'

const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

test('1.9.52 参数表：基础与高级不重叠，且数量合理', () => {
  const basic = BASIC_PARAM_GROUPS.flatMap((g) => g.items.map((i) => i.key))
  const adv = ADVANCED_PARAM_GROUPS.flatMap((g) => g.items.map((i) => i.key))
  const dup = basic.filter((k) => adv.includes(k))
  assert.deepEqual(dup, [], '基础与高级不能有重复项')
  assert.ok(basic.length >= 12 && basic.length <= 20, '基础项应保持精简（12–20），实际 ' + basic.length)
  assert.ok(adv.length >= 8, '高级项应有足够深度，实际 ' + adv.length)
})

test('1.9.52 参数表：每个 key 都真实存在于 llama-server --help', () => {
  // 用本机实际装的 llama-server 校验，避免"界面上有但引擎不认"的假参数
  const exe = 'D:\\DSHQK\\SuiXin\\runtimes\\llamacpp-vulkan-b12110\\llama-server.exe'
  let help = ''
  try {
    help = execFileSync(exe, ['--help'], { encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024 })
  } catch (e) {
    help = String((e && e.stdout) || '')
  }
  if (!help || help.length < 1000) {
    // 运行时不在这台机器上就跳过（CI/别的机器）
    console.log('    跳过：本机没找到可用的 llama-server')
    return
  }
  const missing = []
  for (const key of KNOWN_PRESET_KEYS) {
    if (!help.includes('--' + key)) missing.push(key)
  }
  assert.deepEqual(missing, [], '这些参数在 llama-server --help 里不存在：' + missing.join(', '))
})

test('1.9.52 参数表：前端与后端逐项一致（防止只改一边）', () => {
  // 前端 PARAM_GROUPS / ADV_PARAM_GROUPS 的 key 集合必须与后端完全一致。
  // 1.9.54 起部分项跨多行（slider 项带 slider/step/fallback），
  // 所以按「key: 'xxx'」出现即计，不再要求同行有 label。
  const backend = new Set(KNOWN_PRESET_KEYS)
  const front = new Set()
  const re = /\bkey: '([a-z0-9-]+)'/g
  let m
  while ((m = re.exec(clientSrc)) !== null) front.add(m[1])
  // 前端可能还有别的 { key: 'xxx', label: ... } 结构，这里只比对参数相关的
  const missingInFront = [...backend].filter((k) => !front.has(k))
  assert.deepEqual(missingInFront, [],
    '后端有但前端没渲染的参数：' + missingInFront.join(', '))
})

test('1.9.52 presetToArgs：对象翻成命令行 token，空值跳过', () => {
  assert.deepEqual(presetToArgs({ temp: '0.7', 'n-gpu-layers': 'all' }),
    ['--temp', '0.7', '--n-gpu-layers', 'all'])
  assert.deepEqual(presetToArgs({ temp: '', 'top-k': null, seed: 42 }),
    ['--seed', '42'], '空值不该产生 --temp 这样的裸参数')
  assert.deepEqual(presetToArgs(null), [])
})

test('1.9.52 normalizePreset：白名单外的键被拒绝并如实回报', () => {
  const r = normalizePreset({
    temp: '0.7',
    'evil-host': '0.0.0.0',
    'host': '0.0.0.0',
    'port': '8080',
  })
  assert.deepEqual(r.preset, { temp: '0.7' }, '只保留白名单内的键')
  assert.ok(r.rejected.includes('evil-host'))
  assert.ok(r.rejected.includes('host'), 'host 不在白名单，必须拒绝')
  assert.ok(r.rejected.includes('port'), 'port 不在白名单，必须拒绝')
})

test('1.9.52 normalizePreset：值里的换行被拒绝（会破坏 INI 结构）', () => {
  const r = normalizePreset({ 'ctx-size': '2048\nthreads = 99' })
  assert.deepEqual(r.preset, {}, '带换行的值必须拒绝，否则能往 INI 里注入新行')
  assert.ok(r.rejected.includes('ctx-size'))
})

test('1.9.52 陷阱修复 ①：设一个参数不会让模板 args 整个消失', () => {
  // 旧实现 `s.extraArgs || s.args` 是二选一，导致用户设了温度就丢了 -ngl all
  const { text } = buildPresetIni([{
    id: 'chat', model: 'D:\\Ling.gguf', alias: 'chat', contextWindow: 4096,
    args: ['-m', '{model}', '-c', '4096', '-ngl', 'all', '--no-webui'],
    extraArgs: ['--temp', '0.7'],
  }])
  assert.match(text, /n-gpu-layers\s*=\s*all/, '模板里的 -ngl all 不能被用户参数顶掉')
  assert.match(text, /temp\s*=\s*0\.7/, '用户的温度要生效')
})

test('1.9.52 陷阱修复 ②：preset 的 ctx-size 能覆盖 contextWindow', () => {
  const { text } = buildPresetIni([{
    id: 'a', model: 'D:\\x.gguf', alias: 'a', contextWindow: 8192,
    preset: { 'ctx-size': '2048' },
  }])
  assert.match(text, /ctx-size\s*=\s*2048/, '用户在界面改的上下文长度必须生效')
  assert.doesNotMatch(text, /ctx-size\s*=\s*8192/, '不能被建槽时的默认值挡掉')
})

test('1.9.52 陷阱修复 ③：命令行覆盖图形化参数（优先级链路）', () => {
  const { text } = buildPresetIni([{
    id: 'b', model: 'D:\\y.gguf', alias: 'b',
    preset: { temp: '0.7' },
    extraArgs: ['--temp', '0.2'],
  }])
  assert.match(text, /temp\s*=\s*0\.2/, '命令行优先级最高')
  assert.doesNotMatch(text, /temp\s*=\s*0\.7/, '图形化参数应被命令行覆盖')
})

test('1.9.52 同一段里同一个键只写一次（后写覆盖，不重复）', () => {
  const { text } = buildPresetIni([{
    id: 'c', model: 'D:\\z.gguf', alias: 'c', contextWindow: 8192,
    preset: { 'ctx-size': '2048', temp: '0.5' },
    extraArgs: ['--ctx-size', '1024'],
  }])
  const hits = text.split(/\r?\n/).filter((l) => /^ctx-size\s*=/.test(l.trim()))
  assert.equal(hits.length, 1, 'ctx-size 只能出现一次，实际：' + JSON.stringify(hits))
  assert.match(text, /ctx-size\s*=\s*1024/, '值是最后写入的那个')
})

test('1.9.52 前端：常用/高级两档，命令行框只在高级里', () => {
  // testid 是 'dnp-args-mode-' + id 拼出来的，所以断言拼装处与 id 字面量
  assert.match(clientSrc, /'data-testid': 'dnp-args-mode-' \+ id/, '应有 mode 切换按钮的 testid 拼装')
  assert.match(clientSrc, /modeBtn\('basic', '常用'/, '应有「常用」档')
  assert.match(clientSrc, /modeBtn\('advanced', '高级'/, '应有「高级」档')
  // 命令行 textarea 必须只在 advanced 分支里渲染
  const advIdx = clientSrc.indexOf('const argsBox =')
  assert.ok(advIdx > 0, '应有独立的 argsBox 片段')
  const advances = clientSrc.slice(advIdx, advIdx + 2000)
  assert.match(advances, /dnp-args-input/, '命令行框应在 argsBox 里')
  // 主体只在 advanced 时渲染 advContent
  assert.match(clientSrc, /advanced \? advContent : basicContent/,
    '常用档不该渲染命令行框')
})

test('1.9.52 前端：每个参数都有 label + hint（不能只有参数名）', () => {
  // 前端条目形如：
  //   { key: 'ctx-size', label: '上下文长度', kind: 'number', placeholder: '8192', hint: '...' }
  // 属性顺序不固定，所以按「锚定 key 的那一小段里同时有 label 和 hint」来判。
  for (const key of KNOWN_PRESET_KEYS) {
    const anchor = "key: '" + key + "'"
    const i = clientSrc.indexOf(anchor)
    assert.ok(i >= 0, `前端缺少参数 ${key} 的定义`)
    // 1.9.54：条目可能跨多行（slider 项），取锚点后 600 字符的窗口
    const seg = clientSrc.slice(i, i + 600)
    assert.match(seg, /label: '[^']+'/, `参数 ${key} 缺 label`)
    assert.match(seg, /hint: '[^']+'/, `参数 ${key} 缺 hint（用户不知道它是什么）`)
  }
})

test('1.9.52 前端：留空 = 不设置（不是空字符串）', () => {
  // setParam(key, '') 后，提交时 normalizePreset 会剔除空值
  const r = normalizePreset({ temp: '', 'top-k': '   ' })
  assert.deepEqual(r.preset, {}, '空值必须被剔除，否则会产生 --temp "" 这种垃圾参数')
})

/* ============================================================================
 * 1.9.53：参数行的两处视觉微调（用户要求）
 *
 * 用户原话：「把叉号放输入框左边吧，另外（不设置）改为 灰色透明的 无」
 *
 * ① 叉号移到输入框**左侧**
 *    语义变了：从「跟在值后面删除」变成「清除这个字段」。
 *    连带两个必要调整：
 *      - 未设置时也要渲染（visibility:hidden 占位），否则同组里已设置/未设置
 *        两行的输入框左边缘差 28px，一整列看起来参差不齐；
 *      - 需要 aria-hidden + tabIndex:-1，让隐藏的按钮不进键盘 Tab 序列。
 *
 * ② `（不设置）` → 灰色「无」
 *    select 没有 placeholder 概念，空值项必须显示点什么，否则像控件坏了。
 *    用 `data-empty` 属性驱动 color，而不是塞假 placeholder option ——
 *    后者会让展开列表里也出现一个不可选项。
 * ========================================================================== */

test('1.9.53 叉号在输入框左侧（DOM 顺序）', () => {
  const seg = clientSrc.slice(clientSrc.indexOf("const ctlWrap = h('div', { className: 'dnp-param-ctlwrap' }"))
  assert.match(seg.slice(0, 120), /clearBtn,\s*ctl\)/,
    'ctlwrap 里必须先 clearBtn 后 ctl，叉号才在左边')
  assert.doesNotMatch(seg.slice(0, 120), /ctl,\s*clearBtn\)/, '不能还是「控件在前、叉号在后」')
})

test('1.9.53 未设置时叉号保留占位（visibility:hidden 而非移除）', () => {
  assert.match(clientSrc, /className: 'dnp-param-clear' \+ \(isSet \? '' : ' is-off'\)/,
    '未设置时应加 is-off 类而不是返回 null')
  assert.match(clientSrc, /\.dnp-param-clear\.is-off\{visibility:hidden/,
    'is-off 必须用 visibility 隐藏（保留占位），不能用 display:none')
  // 隐藏的按钮不能进键盘序列
  assert.match(clientSrc, /tabIndex: isSet \? 0 : -1/, '隐藏的叉号必须 tabIndex:-1')
})

test('1.9.53 空值下拉文案是「无」，且渲染为灰色', () => {
  assert.match(clientSrc, /opt === '' \? '无' : opt/, '空值项文案应为「无」')
  assert.doesNotMatch(clientSrc, /（不设置）/, '旧文案「（不设置）」应已移除')
  // 灰色：由 data-empty 驱动
  assert.match(clientSrc, /'data-empty': isSet \? '0' : '1'/, '控件应带 data-empty 标记')
  assert.match(clientSrc, /\.dnp-param-ctl[data-empty="1"\]\{[\s\S]{0,160}?color:var\(--dsw-alias-label-tertiary/,
    '空值控件应使用 label-tertiary 灰色')
  // 展开列表里的「无」也要灰
  assert.match(clientSrc, /\.dnp-param-ctl option[value=""\]\{[\s\S]{0,120}?color:var\(--dsw-alias-label-tertiary/,
    '下拉展开后「无」也应为灰色')
})
