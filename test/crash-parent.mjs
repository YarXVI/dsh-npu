/** 模拟 DSH 崩溃：拉起一个模型进程后直接硬退出，不执行 dispose */
import path from 'node:path'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { NpuSupervisor } from '../lib/supervisor.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fake = path.join(here, 'fake-flm.mjs')

/**
 * 1.9.34 修：**koffi 路径不能硬编码，也不能只靠 process.execPath 推。**
 *
 * 原来写死 D:/DeepSeek/resources/app.asar.unpacked/dsh/node_modules/koffi，
 * 那是**开发机**的 DSH 安装位置。
 *
 * 但对端装在 `D:\DeepSeek Harness`（带空格、路径不同），而且跑测试时
 * process.execPath 是**普通 node.exe**，不是 DSH 的 Electron——
 * 从它旁边推出来的 resources/ 根本不存在。
 *
 * 所以要主动找 DSH 进程的 exe 路径。两个来源：
 *   1. 进程列表里的 "DeepSeek Harness"
 *   2. 常见安装位的兜底
 *
 * 找不到就不传 koffiPath：让 supervisor 走它自己的候选链，
 * 并且测试会看到 jobObject=false 而给出可读的失败信息。
 */
function findKoffi() {
  const roots = []
  // 当前 node 旁边（DSH 内嵌跑测试时有效）
  const exeDir = path.dirname(process.execPath)
  roots.push(exeDir)
  if (process.resourcesPath) roots.push(path.dirname(process.resourcesPath))

  // 实际安装的 DSH（测试由普通 node 跑时，这条才是关键）
  try {
    const ps = execFileSync('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      '(Get-Process -Name "DeepSeek Harness" -ErrorAction SilentlyContinue | Select-Object -First 1).Path',
    ], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim()
    if (ps) roots.push(path.dirname(ps))
  } catch { /* 拿不到就算了 */ }

  // 常见安装位兜底
  roots.push('D:/DeepSeek', 'D:/DeepSeek Harness', 'C:/Program Files/DeepSeek Harness')

  for (const root of roots) {
    if (!root) continue
    for (const rel of [
      ['resources', 'app.asar.unpacked', 'dsh', 'node_modules', 'koffi'],
      ['resources', 'app.asar.unpacked', 'node_modules', 'koffi'],
      ['node_modules', 'koffi'],
    ]) {
      const c = path.join(root, ...rel)
      try {
        if (fs.existsSync(path.join(c, 'package.json'))) return c
      } catch { /* ignore */ }
    }
  }
  return null
}

const koffiPath = findKoffi()

const sup = new NpuSupervisor({
  exePath: process.execPath,
  ...(koffiPath ? { koffiPath } : {}),
  readyTimeoutSec: 20,
  slots: [{ id: 'chat', model: 'qwen3.5:0.8b', args: [fake, '--model', '{model}', '--port', '{port}'], idleSec: 600 }]
})

const front = await sup.start()
await fetch(`${front}/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'qwen3.5:0.8b', messages: [{ role: 'user', content: 'hi' }] })
}).then((r) => r.text())

const slot = sup.status().slots[0]
process.stdout.write(JSON.stringify({
  pid: slot.pid,
  job: sup.status().jobObject,
  koffiPath: koffiPath || '(default)',
}) + '\n')
process.exit(9)   // 硬退出，故意不 dispose
