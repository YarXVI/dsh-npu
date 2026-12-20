/**
 * 1.9.44 修 D-4：设备探测必须和「真正启动时用的 exe」是同一个
 *
 * 真实故障（本机 ROCm 适配，2026-11-05）：
 *
 *   runtimes 下同时存在两个 ROCm 构建：
 *     llamacpp-rocm-b12125   官方 llama.cpp 构建，缺 HSA 运行时，
 *                            --list-devices 输出 (none)
 *     llamacpp-rocm-b1367    lemonade-sdk 构建，自带完整 ROCm 运行时，
 *                            --list-devices 输出 ROCm0 AMD Radeon RX 9070 XT
 *
 *   `installed(root, id)` 按目录名里的 build 号**纯数字降序**挑：
 *     12125 > 1367  →  永远选中官方那个
 *
 *   于是面板报「该后端没有可用 GPU 设备」，而真正 spawn 推理时
 *   走的是 runtimePaths（能用的那个）。用户把 runtimePaths 配好了，
 *   面板却坚持说没有 GPU —— 完全无从下手。
 *
 * 修法：deviceInventory() 优先用注入的 `executableFor`（复用 runtimePaths 解析），
 * 没注入时退回 installed()，既有调用方行为不变。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { BackendService } from '../lib/backend-service.mjs'

/** 造一个假的 probeDevices：只回显「用的是哪个 exe」，不发真进程 */
const fakeProbe = (exe) => ({
  ok: true,
  devices: [`Vulkan0 from ${path.basename(path.dirname(exe))}`],
  code: 0,
})

function tmpRoot(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `npu-d4-${tag}-`))
  return dir
}

test('D-4：注入 executableFor 后，探测用的是它给的 exe（不是 installed 扫描结果）', async () => {
  const root = tmpRoot('inject')
  try {
    // 造两个 build 目录，b99999 数字最大；但注入函数故意返回「另一个」
    for (const b of ['b100', 'b99999']) {
      const d = path.join(root, 'runtimes', `llamacpp-vulkan-${b}`)
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(path.join(d, 'llama-server.exe'), 'x')
    }
    const injected = path.join(root, 'runtimes', 'llamacpp-vulkan-b100', 'llama-server.exe')
    const svc = new BackendService({
      root,
      executableFor: (id) => (id === 'llamacpp-vulkan' ? injected : ''),
      inject: { probeDevices: fakeProbe },
      log: () => {},
    })
    const r = await svc.deviceInventory({ force: true })
    const vk = r.inventory.find((x) => x.backend === 'llamacpp-vulkan')
    assert.equal(vk.exe, injected,
      '必须用 executableFor 给的路径；若这里是 b99999 说明又退回按 build 号排序了')
    assert.match(vk.devices[0], /llamacpp-vulkan-b100/,
      '探测到的设备字符串应来自注入的 exe 目录')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('D-4：没注入 executableFor 时行为不变，仍走 installed() 扫描', async () => {
  const root = tmpRoot('fallback')
  try {
    const d = path.join(root, 'runtimes', 'llamacpp-vulkan-b12110')
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'llama-server.exe'), 'x')
    const svc = new BackendService({
      root,
      inject: { probeDevices: fakeProbe },
      log: () => {},
    })
    const r = await svc.deviceInventory({ force: true })
    const vk = r.inventory.find((x) => x.backend === 'llamacpp-vulkan')
    assert.match(vk.exe, /llamacpp-vulkan-b12110/,
      '未注入时应保持原有 installed() 行为，不能因为改动而失效')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('D-4：executableFor 返回空字符串时回退到 installed()', async () => {
  const root = tmpRoot('empty')
  try {
    const d = path.join(root, 'runtimes', 'llamacpp-cuda-b12100')
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'llama-server.exe'), 'x')
    const svc = new BackendService({
      root,
      // 生产里 runtimePaths 为空就是这么返回 ''
      executableFor: () => '',
      inject: { probeDevices: fakeProbe },
      log: () => {},
    })
    const r = await svc.deviceInventory({ force: true })
    const cuda = r.inventory.find((x) => x.backend === 'llamacpp-cuda')
    assert.match(cuda.exe, /llamacpp-cuda-b12100/,
      'executableFor 给空值时应回退扫描，否则用户没配 runtimePaths 时看不到任何设备')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('D-4：executableFor 抛错不能炸掉整个设备清单', async () => {
  const root = tmpRoot('throw')
  try {
    const d = path.join(root, 'runtimes', 'llamacpp-vulkan-b12110')
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'llama-server.exe'), 'x')
    const svc = new BackendService({
      root,
      executableFor: () => { throw new Error('配置读取失败') },
      inject: { probeDevices: fakeProbe },
      log: () => {},
    })
    // 关键：不能让异常冒出来（面板每 3 秒轮询，炸一次就整块空白）
    const r = await svc.deviceInventory({ force: true })
    assert.ok(Array.isArray(r.inventory) && r.inventory.length >= 3,
      '设备清单必须仍然返回三个后端的条目')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('D-4：源码里 deviceInventory 确实优先用 executableFor', () => {
  const src = fs.readFileSync(new URL('../lib/backend-service.mjs', import.meta.url), 'utf8')
  assert.match(src, /this\.executableFor\s*=\s*typeof opts\.executableFor === 'function'/,
    '构造函数要接收 executableFor')
  assert.match(src, /typeof this\.executableFor === 'function'[\s\S]{0,200}locate\(this\.runtimeRoot, bid\)/,
    'deviceInventory 里要优先 executableFor、回退 locate')
})
