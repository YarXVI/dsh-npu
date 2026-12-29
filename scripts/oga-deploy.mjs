#!/usr/bin/env node
/**
 * dsh-npu「AMD 混合 · ONNX Runtime GenAI」一键部署 CLI
 *
 * 与面板里 OGA 提示卡的「一键部署 OGA 环境」用**同一套引擎**（lib/oga-install.mjs）。
 * 面板适合点了看的场合；这个脚本适合没有界面、或者要在终端里看完整日志的场合：
 *
 *   node scripts/oga-deploy.mjs                          # 只检测，不写任何东西、不装任何东西
 *   node scripts/oga-deploy.mjs --apply                  # 真正部署（Python 3.12 → venv → AMD wheel → 探测）
 *   node scripts/oga-deploy.mjs --apply --python-auto-install
 *   node scripts/oga-deploy.mjs --apply --wheel "D:\RyzenAI\whl\onnxruntime_genai_directml_ryzenai-0.14.0-cp312-cp312-win_amd64.whl"
 *   node scripts/oga-deploy.mjs --apply --sdk "C:\Program Files\RyzenAI\1.8.0" --model "D:\models\qwen2.5-7b-hybrid"
 *   node scripts/oga-deploy.mjs --apply --write-config   # 部署成功并把 oga.pythonExe/sdkRoot/modelDir 写回配置
 *
 * 诚实边界：AMD Ryzen AI SDK 与 hybrid ONNX 模型包需要 AMD 账号/安装器，本脚本**不会**假装装完；
 * 缺什么会列在「还差人工步骤」里，并以退出码 2 表示"环境可自动化的部分已完成，仍有人工步骤"。
 *
 * 退出码：0 成功（无人工步骤）；2 成功但仍有人工步骤；1 失败/取消。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createOgaInstaller, ogaRoot, venvPython } from '../lib/oga-install.mjs'
import { inspectOga } from '../lib/oga.mjs'
import { DEFAULT_CONFIG_FILE } from '../lib/config.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_CONFIG = DEFAULT_CONFIG_FILE

function parseArgs(argv) {
  const out = {
    apply: false, writeConfig: false, pythonAutoInstall: false, json: false, help: false,
    config: DEFAULT_CONFIG, dataRoot: '', wheel: '', indexUrl: '', sdk: '', model: '', python: '',
  }
  const need = (i, name) => {
    const v = argv[i + 1]
    if (!v || v.startsWith('--')) throw new Error(`${name} 需要一个值`)
    return v
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--apply') out.apply = true
    else if (a === '--write-config') out.writeConfig = true
    else if (a === '--python-auto-install') out.pythonAutoInstall = true
    else if (a === '--json') out.json = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (a === '--config') out.config = path.resolve(need(i, '--config')), i++
    else if (a === '--data-root') out.dataRoot = path.resolve(need(i, '--data-root')), i++
    else if (a === '--wheel') out.wheel = path.resolve(need(i, '--wheel')), i++
    else if (a === '--index-url') out.indexUrl = String(need(i, '--index-url')), i++
    else if (a === '--sdk') out.sdk = path.resolve(need(i, '--sdk')), i++
    else if (a === '--model') out.model = path.resolve(need(i, '--model')), i++
    else if (a === '--python') out.python = path.resolve(need(i, '--python')), i++
    else if (a === '--timeout-ms') out.timeoutMs = Number(need(i, '--timeout-ms')) || 900000, i++
    else if (a.startsWith('--')) throw new Error(`未知参数：${a}`)
  }
  return out
}

function readConfig(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const data = JSON.parse(text)
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch { return {} }
}

function print(help = false) {
  const src = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8')
  const head = src.split('*/')[0].replace(/^#!.*\n/, '')
  if (help) console.log(head)
}

const TONE = {
  pending: '·', running: '…', ok: '✓', warn: '!', failed: '✗', skipped: '-', manual: '!',
}

function printSteps(snapshot) {
  for (const step of snapshot.steps || []) {
    const mark = TONE[step.state] || '·'
    const detail = step.detail ? `  ${step.detail}` : ''
    console.log(`  ${mark} ${step.title}${detail}`)
  }
}

async function main() {
  let args
  try { args = parseArgs(process.argv.slice(2)) } catch (e) { console.error(String((e && e.message) || e)); return 1 }
  if (args.help) { print(true); return 0 }

  const disk = readConfig(args.config)
  const dataRoot = args.dataRoot || disk.dataRoot || ''
  if (!dataRoot) {
    console.error(`没有数据目录：请传 --data-root，或在 ${args.config} 里配置 dataRoot。`)
    return 1
  }
  const cfg = {
    ...disk,
    dataRoot,
    oga: {
      pythonExe: args.python || (disk.oga && disk.oga.pythonExe) || '',
      modelDir: args.model || (disk.oga && disk.oga.modelDir) || '',
      sdkRoot: args.sdk || (disk.oga && disk.oga.sdkRoot) || '',
    },
  }

  let patch = null
  const installer = createOgaInstaller({
    getConfig: () => cfg,
    probe: (c) => inspectOga(c, { probe: true }),
    saveConfig: async (p) => {
      patch = p
      if (!args.writeConfig) return { ok: true, skipped: '未加 --write-config，只打印补丁' }
      const next = JSON.parse(JSON.stringify(disk))
      next.oga = { ...(next.oga || {}), ...((p && p.oga) || {}) }
      if (next.schema == null && disk.schema != null) next.schema = disk.schema
      const backup = `${args.config}.bak-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`
      try { fs.copyFileSync(args.config, backup) } catch { /* 原文件不存在就没有备份 */ }
      fs.mkdirSync(path.dirname(args.config), { recursive: true })
      const tmp = `${args.config}.tmp-${process.pid}-${Date.now()}`
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
      fs.renameSync(tmp, args.config)
      console.log(`  配置已写回：${args.config}（备份 ${backup}）`)
      console.log('  提示：DSH 正在运行时以面板写入为准；写完建议在面板里刷新一次。')
      return { ok: true, configFile: args.config, backup }
    },
    log: (line) => { if (!args.json) console.log('  ' + String(line).replace(/^\[/, '[')) },
  })

  console.log(`dsh-npu OGA 一键部署 · ${args.apply ? 'APPLY' : 'DETECT'}`)
  console.log(`  配置 ${args.config}`)
  console.log(`  数据根 ${dataRoot}`)
  console.log(`  部署目录 ${ogaRoot(dataRoot)}（venv: ${venvPython(path.join(ogaRoot(dataRoot), 'venv'))}）`)
  console.log('')

  if (!args.apply) {
    const detected = await installer.detect()
    console.log('检测结果：')
    console.log(`  Python 3.12：${detected.detected.python.found ? detected.detected.python.exe + '（' + (detected.detected.python.version || '') + ' ' + (detected.detected.python.arch || '') + '）' : '未找到 — ' + (detected.detected.python.reason || '')}`)
    console.log(`  AMD Ryzen AI SDK：${detected.detected.sdk.found ? detected.detected.sdk.root : '未找到 — ' + (detected.detected.sdk.reason || '')}`)
    console.log(`  hybrid 模型包：${detected.detected.model.found ? detected.detected.model.dir : '未找到 — ' + (detected.detected.model.reason || '')}`)
    console.log('')
    console.log('未写盘、未安装任何东西。确认后加 --apply 执行：node scripts/oga-deploy.mjs --apply')
    installer.dispose()
    return 0
  }

  const body = {
    confirm: true,
    pythonAutoInstall: args.pythonAutoInstall,
    pythonExe: args.python || undefined,
    wheelPath: args.wheel || undefined,
    indexUrl: args.indexUrl || undefined,
    sdkRoot: args.sdk || undefined,
    modelDir: args.model || undefined,
  }
  let snapshot = await installer.start(body)
  let lastRevision = -1
  while (snapshot.status === 'running') {
    if (snapshot.revision !== lastRevision) {
      lastRevision = snapshot.revision
      const current = (snapshot.steps || []).find((s) => s.id === snapshot.current)
      if (current) console.log(`  … ${current.title}${current.detail ? '  ' + current.detail : ''}`)
    }
    await new Promise((r) => setTimeout(r, 700))
    snapshot = installer.state()
  }

  console.log('')
  console.log(`结果：${snapshot.status}${snapshot.error ? ' — ' + snapshot.error : ''}`)
  printSteps(snapshot)
  if (snapshot.nextActions && snapshot.nextActions.length) {
    console.log('')
    console.log('还差人工步骤（脚本不会假装装完）：')
    for (const action of snapshot.nextActions) {
      console.log(`  · ${action.title}${action.detail ? '：' + action.detail : ''}${action.url ? '  ' + action.url : ''}`)
    }
  }
  if (patch) {
    console.log('')
    console.log('配置补丁（面板「设置 → AMD OGA」也可手工填）：')
    console.log(JSON.stringify(patch, null, 2))
  }
  if (args.json) console.log(JSON.stringify({ ok: snapshot.status === 'done', snapshot, patch }, null, 2))
  installer.dispose()
  if (snapshot.status === 'cancelled') return 1
  if (snapshot.status === 'failed') return 1
  return (snapshot.nextActions && snapshot.nextActions.length) ? 2 : 0
}

main().then((code) => { process.exitCode = code }).catch((e) => {
  console.error('部署失败：' + String((e && e.message) || e))
  process.exitCode = 1
})
