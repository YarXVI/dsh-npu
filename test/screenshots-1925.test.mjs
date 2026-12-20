/**
 * 三张截图暴露的问题（1.9.25）
 *
 * 用户从对端截了三张图：
 *   图1 模型调用表：加了 chat 槽位，却显示「已停用」，且看不到原因；
 *   图2 推理模式卡：箭头指向那个多余的「GGUF 模型」下拉；
 *   图3 自检：`exePath 与 profile 默认不一致`，14 项里 1 项需注意。
 *
 * 这个测试钉住前两条的修法。第三条（exePath 不一致）是配置数据问题，
 * 不属于 UI 契约，另见 CHANGELOG 的说明。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const read = (p) => fs.readFileSync(path.join(here, '..', p), 'utf8')

test('推理模式卡里不再有 GGUF 模型下拉（模型统一在调用表管）', () => {
  const src = read('client.js')
  // 唯一允许的模型下拉是调用表里那个
  assert.doesNotMatch(src, /'data-testid': 'dnp-model-select'/,
    '推理模式卡的模型下拉该删了——它和调用表是两个入口，写的是不同字段')
  assert.match(src, /dnp-mm-model-select/, '调用表的模型下拉要保留')
})

test('删掉下拉后要指路，不能让用户以为模型没了', () => {
  const src = read('client.js')
  assert.match(src, /dnp-model-moved-hint/, '要有「模型选择已移到调用表」的提示')
  assert.match(src, /模型统一在「模型调用表」里管理/, '提示文案要说清当前在哪管')
})

test('去重停用的槽位要标出「与谁重复」，不能只说已停用', () => {
  const idx = read('index.js')
  assert.match(idx, /dupOf:/, '/slots 要回传 dupOf（跟哪个槽位同模型）')
  // 判定必须基于 backend + model 的与 config.mjs 相同的 key 规则
  assert.match(idx, /o\.enabled !== false/, 'dupOf 只该指向仍然启用的那个槽位')

  const cli = read('client.js')
  assert.match(cli, /dnp-callrow-dup-/, '前端要显示重复来源')
  assert.match(cli, /同一模型/, '文案要说清是同一模型')
  assert.match(cli, /同模型已停用/, '状态列要区分「同模型已停用」与普通「已停用」')
})

test('去重规则本身不能动（它是防抢占的保护，不是 bug）', () => {
  const cfg = read('lib/config.mjs')
  // 同 backend + model 只留第一个，其余 enabled=false
  assert.match(cfg, /与更早的槽位使用同一模型/, '去重警告文案要保留')
  assert.match(cfg, /out\.enabled = false/, '去重必须继续强制停用后来的槽位')
})
