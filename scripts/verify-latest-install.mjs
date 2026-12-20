/**
 * 1.9.0「安装即最新版」的真实联网验证（**只读**，不下载任何安装包）。
 *
 * 为什么需要它：单测全是注入 fake，证明不了「真的能从 GitHub 解析到最新版、真的会比对
 * 本机构建号、真的会因缺 sha256 拒绝」。这里对真实 API 走一遍，但每条路径都在
 * **真正下载之前**停下（`installLatest` 注入成直接抛「已到下载点，故意停下」），
 * 所以不消耗流量、不落盘。
 *
 * 运行：node scripts/verify-latest-install.mjs
 * 退出码：0 = 全部符合预期；1 = 有不符合项。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installLatestLlama, installLatestFlm } from '../lib/latest-install.mjs'
import { compareBuild, compareVersions, flmRelease, llamaRelease } from '../lib/framework-update.mjs'
import { LLAMACPP_BUILD, RUNTIMES } from '../lib/runtimes.mjs'

const rows = []
let failed = 0
function check(name, ok, detail = '') {
  rows.push({ name, ok, detail })
  if (!ok) failed++
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ' — ' + detail : ''}`)
}

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-verify-'))

/* ------------------------------------------------ 1. 真实解析最新 Release */
console.log('\n[1] 解析官方 Release（真实联网）')
let llama = null
let flm = null
for (let i = 0; i < 3 && !llama; i++) {
  try { llama = await llamaRelease('') } catch (e) { console.log(`  llamaRelease 第 ${i + 1} 次失败：${e.message}`) }
}
if (!llama) for (let i = 0; i < 3 && !flm; i++) {
  try { flm = await flmRelease('') } catch (e) { console.log(`  flmRelease 第 ${i + 1} 次失败：${e.message}`) }
}
if (!llama) { try { flm = flm || await flmRelease('') } catch { /* ignore */ } }
if (!flm) { try { flm = await flmRelease('') } catch (e) { console.log(`  flmRelease 失败：${e.message}`) } }

if (llama) {
  check('llama.cpp 解析到 bXXXXX 构建号', /^b\d+$/.test(llama.build), llama.build)
  check('llama.cpp 比内置锁定版本新（这就是用户抱怨的差距）',
    compareBuild(llama.build, LLAMACPP_BUILD) > 0, `${llama.build} vs 内置 ${LLAMACPP_BUILD}`)
  for (const id of Object.keys(RUNTIMES)) {
    const a = llama.assets[id]
    check(`  ${id} 有 Windows 包`, !!a, a ? a.name : '缺失')
    check(`  ${id} 的包带 sha256（否则拒绝安装）`, !!a && /^[a-f0-9]{64}$/.test(a.sha256 || ''),
      a && a.sha256 ? a.sha256.slice(0, 12) + '…' : '无')
  }
  const cudart = (llama.needs && llama.needs['llamacpp-cuda']) || {}
  const cudartNames = Object.keys(cudart)
  check('CUDA 自动带上 cudart 附加包（否则缺 cudart64_*.dll）', cudartNames.length > 0, cudartNames.join(','))
  check('cudart 附加包也带 sha256', cudartNames.every((n) => /^[a-f0-9]{64}$/.test(cudart[n].sha256 || '')))
} else {
  check('llama.cpp 解析到最新 Release', false, '三次都失败（离线？）')
}

if (flm) {
  check('FLM 解析到版本号', !!flm.version, flm.version)
  check('FLM 有 Windows 包', !!(flm.asset && flm.asset.url), flm.asset ? flm.asset.name : '缺失')
  check('FLM 包带 sha256', !!(flm.asset && /^[a-f0-9]{64}$/.test(flm.asset.sha256 || '')),
    flm.asset && flm.asset.sha256 ? flm.asset.sha256.slice(0, 12) + '…' : '无')
} else {
  check('FLM 解析到最新 Release', false, '都失败（离线？）')
}

/* ------------------------------- 2. 安装路径在「下载前」用真实 Release 走通 */
console.log('\n[2] 安装流程走到下载点即停（不真的下 647 MB）')
const installCalls = []
let hitStop = false
if (llama && llama.assets['llamacpp-vulkan']) {
  try {
    await installLatestLlama('llamacpp-vulkan', {
      dataRoot,
      allowLoopbackForTest: false,
      installLatest: async (o) => {
        installCalls.push(o)
        hitStop = true
        // 到下载点就停：真实流量为 0。抛错会被 latest-install 当成「装最新版失败」，
        // 所以下面的断言一律用 hitStop / installCalls 判断，不看最终错误消息。
        throw new Error('__STOP_AT_DOWNLOAD__')
      },
      installPinned: async () => { throw new Error('已到下载点，不该回退') },
    })
  } catch { /* 预期：最终会因回退也失败而抛错 */ }
  check('真实 Release 的最新构建号被传给安装器', hitStop && installCalls[0].build === llama.build,
    hitStop ? `build=${installCalls[0].build} asset=${installCalls[0].asset && installCalls[0].asset.name}` : '没到下载点')
  check('传给安装器的地址是 https 公网地址',
    hitStop && /^https:\/\/github\.com\//.test(installCalls[0].asset.url), hitStop ? installCalls[0].asset.url.slice(0, 80) : '')
  check('sha256 一路传到了安装器', hitStop && /^[a-f0-9]{64}$/.test(installCalls[0].asset.sha256 || ''))
}

if (llama && llama.assets['llamacpp-cuda']) {
  const before = installCalls.length
  try {
    await installLatestLlama('llamacpp-cuda', {
      dataRoot,
      installLatest: async (o) => { installCalls.push(o); throw new Error('__STOP_AT_DOWNLOAD__') },
      installPinned: async () => { throw new Error('不该回退') },
    })
  } catch { /* 预期 */ }
  const o = installCalls[before]
  const cudart = o && o.needs ? Object.keys(o.needs) : []
  check('CUDA 安装请求里带上了 cudart 附加包', cudart.length > 0, cudart.join(','))
}

if (flm && flm.asset) {
  let got = null
  try {
    await installLatestFlm({
      dataRoot,
      currentExe: '',
      installLatest: async (o) => { got = o; throw new Error('__STOP_AT_DOWNLOAD__') },
    })
  } catch { /* 预期 */ }
  check('FLM 安装请求带真实最新版本号与包', !!got && got.version === flm.version,
    got ? `${got.version} / ${got.asset && got.asset.name}` : '未到下载点')
}

/* ------------------------------------------- 3. 「已装旧版」必须触发升级 */
console.log('\n[3] 本机装着内置旧版时，装最新版必须真的升级（不是直接 already）')
if (llama) {
  const root = path.join(dataRoot, 'runtimes')
  const oldDir = path.join(root, `llamacpp-vulkan-${LLAMACPP_BUILD}`)
  fs.mkdirSync(oldDir, { recursive: true })
  fs.writeFileSync(path.join(oldDir, 'llama-server.exe'), 'MZ-old')
  const calls = []
  let out = null
  try {
    out = await installLatestLlama('llamacpp-vulkan', {
      dataRoot,
      installLatest: async (o) => {
        calls.push(o)
        const dir = path.join(root, 'llamacpp-vulkan-' + o.build)
        fs.mkdirSync(dir, { recursive: true })
        const exe = path.join(dir, 'llama-server.exe')
        fs.writeFileSync(exe, 'MZ-new')
        return { exe, version: o.build, downloaded: true }
      },
      installPinned: async () => { throw new Error('不该回退') },
    })
  } catch (e) {
    check('装最新版时不该回退', false, e.message)
  }
  check('已装内置旧版 → 真的去装最新版', calls.length === 1 && calls[0].build === llama.build, calls[0] ? calls[0].build : '')
  check('返回 source=latest 且版本是最新版', !!out && out.source === 'latest' && out.version === llama.build,
    out ? `${out.source}/${out.version}` : '')
  check('没有误判成 already', !!out && out.already !== true)
}

/* ------------------------------ 4. 离线场景：必须回退且带原因（注入即可） */
console.log('\n[4] 离线回退语义（注入 fake，验证不静默装旧版）')
{
  const out = await installLatestLlama('llamacpp-rocm', {
    dataRoot,
    resolve: async () => { throw new Error('fetch failed (模拟离线)') },
    installPinned: async (o) => ({ exe: path.join(o.root, `llamacpp-rocm-${LLAMACPP_BUILD}`, 'llama-server.exe'), downloaded: true }),
  })
  check('离线 → source=pinned', out.source === 'pinned')
  check('离线 → 带回 fallbackReason', /离线/.test(out.fallbackReason || ''), out.fallbackReason)
  check('离线 → 装的是内置锁定版本', out.version === LLAMACPP_BUILD, out.version)
}

/* --------------------------------------------------------------- 汇总 */
fs.rmSync(dataRoot, { recursive: true, force: true })
console.log(`\n${failed === 0 ? '全部通过' : failed + ' 项不符合预期'}（共 ${rows.length} 项）`)
if (flm) console.log(`附：当前官方最新 FastFlowLM = ${flm.version}；llama.cpp = ${llama ? llama.build : '(未取到)'}；插件内置回退 = ${LLAMACPP_BUILD}`)
process.exit(failed === 0 ? 0 : 1)
