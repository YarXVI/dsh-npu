/**
 * 2026-12-23 默认挂载模型附件：同目录附带的 mmproj / MTP 不需要用户手工配置。
 *
 * 覆盖：扫描（含 Qwen4 的 main + mmproj + mtp 三文件布局）、normalizeConfig 默认值、
 * router INI 的 model-draft/spec-type、白名单投影与单进程启动签名。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scanMods, findSiblingMmproj, findSiblingMtp } from '../lib/mods.mjs'
import { normalizeConfig, publicSlot } from '../lib/config.mjs'
import { buildPresetIni } from '../lib/router-agent.mjs'
import { planMoeOffload } from '../lib/moe-plan.mjs'

function write(file, size = 16) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.alloc(size))
  return file
}

test('扫描：main + mmproj + mtp 同目录时，MTP 不被当主模型，mmproj 仍默认配上且 mtp 被发现', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-attach-scan-'))
  try {
    const dir = path.join(root, 'Qwen4-test')
    const main = write(path.join(dir, 'Qwen4-Q4_K_M.gguf'), 4096)
    const proj = write(path.join(dir, 'mmproj-Qwen4-BF16.gguf'), 1024)
    const mtp = write(path.join(dir, 'mtp-Qwen4-Q4_K_M.gguf'), 1024)
    const list = scanMods(root)
    assert.equal(list.length, 1)
    assert.equal(list[0].file, 'Qwen4-Q4_K_M.gguf', 'MTP 不能顶掉主模型')
    assert.equal(list[0].mmproj, proj, 'MTP 不能干扰 mmproj 的目录布局配对')
    assert.equal(list[0].mtp, mtp, '扫描结果要带上附带 MTP')
    assert.equal(findSiblingMmproj(main), proj)
    assert.equal(findSiblingMtp(main), mtp)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('normalizeConfig：chat 自动获得 mmproj + mtp；embed 槽位也自动获得附带 mmproj', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dnp-attach-cfg-'))
  try {
    const qdir = path.join(root, 'Qwen4-test')
    const main = write(path.join(qdir, 'Qwen4-Q4_K_M.gguf'), 32)
    const proj = write(path.join(qdir, 'mmproj-Qwen4-BF16.gguf'), 16)
    const mtp = write(path.join(qdir, 'mtp-Qwen4-Q4_K_M.gguf'), 16)
    const wdir = path.join(root, 'WeMM-Embedding-2B-GGUF')
    const wmain = write(path.join(wdir, 'WeMM-Embedding-2B-Q4_K_M.gguf'), 32)
    const wproj = write(path.join(wdir, 'mmproj-WeMM-Embedding-2B-BF16.gguf'), 16)
    const cfg = normalizeConfig({ schema: 2, dataRoot: root, slots: [
      { id: 'chat', backend: 'llamacpp-cuda', model: main, llm: true, embed: false },
      { id: 'memory', backend: 'llamacpp-cuda', model: wmain, llm: false, embed: true },
    ] }).config
    const chat = cfg.slots.find((s) => s.id === 'chat')
    const memory = cfg.slots.find((s) => s.id === 'memory')
    assert.equal(chat.mmproj, proj, 'chat 默认配上 mmproj')
    assert.equal(chat.mtp, mtp, 'chat 默认配上 MTP')
    assert.equal(chat.mtp, publicSlot(chat).mtp, 'publicSlot 必须投影 mtp 否则面板保存会丢')
    assert.equal(memory.embed, true)
    assert.equal(memory.mmproj, wproj, 'embed 槽位不再排除附带的 mmproj（2026-12-23 新默认）')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('router 投影与 INI：mtp 要过白名单并生成 model-draft + spec-type=draft-mtp', async () => {
  const { routerSlotProjection } = await import('../index.js')
  const projected = routerSlotProjection({
    id: 'chat', backend: 'llamacpp-cuda', model: 'D:/m/Qwen4.gguf', alias: 'chat',
    contextWindow: 4096, enabled: true, args: [], extraArgs: [],
    mmproj: 'D:/m/mmproj-Qwen4.gguf', mtp: 'D:/m/mtp-Qwen4.gguf',
  })
  assert.equal(projected.mtp, 'D:/m/mtp-Qwen4.gguf', 'routerSlotProjection 白名单不能漏掉 mtp')
  const { text } = buildPresetIni([projected])
  assert.match(text, /mmproj = .*mmproj-Qwen4\.gguf/)
  assert.match(text, /model-draft = .*mtp-Qwen4\.gguf/, 'MTP 必须写成 llama.cpp 的 model-draft')
  assert.match(text, /spec-type = draft-mtp/, '独立 MTP 草稿还必须启用 draft-mtp 投机解码')
  // 用户显式 preset 仍应覆盖默认值（结构字段优先级低于 preset/extraArgs）
  const override = buildPresetIni([{ ...projected, preset: { 'spec-type': 'none' } }]).text
  assert.match(override, /spec-type = none/)
})

test('单进程 supervisor：mtp 进入启动签名，并默认追加 --model-draft / --spec-type draft-mtp', () => {
  const sup = fs.readFileSync(new URL('../lib/supervisor.mjs', import.meta.url), 'utf8')
  assert.match(sup, /'mmproj', 'mtp'\]/)
  assert.match(sup, /args\.push\('--model-draft', String\(s\.mtp\)\)/)
  assert.match(sup, /args\.push\('--spec-type', 'draft-mtp'\)/)
})

test('MoE 预算要把自动挂载的 mmproj/MTP 计入：同样空闲显存下 n-cpu-moe 必须更保守', () => {
  const base = { modelMB: 4000, blockCount: 32, expertCount: 8, freeMB: 5000, totalMB: 16384, contextWindow: 4096 }
  const noAttach = planMoeOffload(base)
  const withAttach = planMoeOffload({ ...base, extraMB: 2000 })
  assert.ok(withAttach.nCpuMoe > noAttach.nCpuMoe, '附件占用 2000MB 后要更多层专家留 CPU：' + noAttach.nCpuMoe + ' -> ' + withAttach.nCpuMoe)
  assert.equal(planMoeOffload({ ...base, freeMB: 13000 }).fit, true)
  assert.ok(planMoeOffload({ ...base, freeMB: 13000, extraMB: 10000 }).nCpuMoe > 0, '附件大到放不下时不能仍宣称全放 GPU')
})
