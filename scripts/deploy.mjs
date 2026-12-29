#!/usr/bin/env node
/**
 * dsh-npu 部署器（dry-run 优先）。
 *
 * 设计目的：
 *   - 开发真源 = 本仓库；现网目标默认 ~/dsh-npu，可用 --target 或 DSH_NPU_DEPLOY_TARGET 指定
 *     （本机是 D:\DSHQK\SuiXin\dsh-npu-src，profile 里 plugins\dsh-npu → junction）。
 *   - 默认只做 dry-run：按 SHA256 逐一对比，分类 same/new/modified，**不写任何文件**。
 *   - `--apply` 才真正复制：先备份将被覆盖的现网文件到
 *       D:\dsh-backup\manual\<本地时间戳>\dsh-npu-<现网版本>\
 *     再逐文件复制，最后重新计算哈希并自证 0 偏差。
 *   - 永不删除目标目录里多出来的文件（例如 fastflowlm/ 运行时载荷、node_modules）。
 *
 * 用法：
 *   node scripts/deploy.mjs
 *   node scripts/deploy.mjs --apply
 *   node scripts/deploy.mjs --target "D:\DSHQK\dsh-npu" --source .
 *   node scripts/deploy.mjs --json > dryrun.json
 *
 * 退出码：0 = 无需变更 / 变更成功；2 = dry-run 有变更（供 CI 判断）；1 = 出错。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')

/**
 * 部署白名单：目录递归，单文件精确。刻意不含 fastflowlm/ 与 node_modules（仅现网存在）。
 *
 * 1.9.34 修：**必须带上 `test`**。
 *
 * 原来漏了 test，导致的连锁反应很难发现：
 *   1. 本机 `~/.dsh/profiles/desktop/plugins/dsh-npu` 是 junction → `D:\DSHQK\dsh-npu`
 *   2. 部署目录的 test/ 只有 4 个陈旧文件（91 → 4）
 *   3. dsh-sync 推送 plugins 时，同步的正是 junction 目标 → 对端只拿到 4 个
 *   4. 对端在**真实部署环境**跑 `node --test test/` → 32 个旧文件、33 条失败
 *   5. 那 33 条断言的是**已删除的旧 UI**（找 `dnp-model` 下拉），
 *      看起来像我的新代码有 bug，实际是**测试文件根本不是同一份**
 *
 * 这个问题只在「对端跑测试」时才暴露——本机跑的是源目录的 91 个文件，
 * 永远全绿。**「本机通过」和「部署环境通过」之间的差距，就是这条白名单。**
 */
const INCLUDE_DIRS = ['lib', 'locale', 'scripts', 'test']
const INCLUDE_FILES = ['index.js', 'client.js', 'package.json', 'CHANGELOG.md', 'README.md', 'LICENSE', 'icon.svg', 'cordis.patch.yml']
/** 部署不带的目录（永远不同步） */
const EXCLUDE_DIRS = new Set(['node_modules', 'fastflowlm', '.git', 'docs', 'dev', '.verify', '_notes'])

function parseArgs(argv) {
  // 1.9.81：目标目录不写死盘符。--target > DSH_NPU_DEPLOY_TARGET > ~/dsh-npu
  const out = { apply: false, json: false, target: String(process.env.DSH_NPU_DEPLOY_TARGET || '').trim() || path.join(os.homedir(), 'dsh-npu'), source: REPO }
  const need = (i, name) => {
    const v = argv[i + 1]
    if (!v || v.startsWith('--')) throw new Error(`${name} 需要一个路径值`)
    return String(v)
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--apply') out.apply = true
    else if (a === '--json') out.json = true
    else if (a === '--target') { out.target = need(i, '--target'); i++ }
    else if (a === '--source') { out.source = need(i, '--source'); i++ }
    else if (a === '--help' || a === '-h') { out.help = true }
    else throw new Error(`未知参数：${a}`)
  }
  return out
}

const sha256 = (file) => {
  const h = crypto.createHash('sha256')
  h.update(fs.readFileSync(file))
  return h.digest('hex')
}

const rel = (root, p) => path.relative(root, p).split(path.sep).join('/')

function collect(sourceRoot) {
  const files = []
  for (const name of INCLUDE_FILES) {
    const f = path.join(sourceRoot, name)
    if (fs.existsSync(f) && fs.statSync(f).isFile()) files.push(f)
  }
  for (const dir of INCLUDE_DIRS) {
    const d = path.join(sourceRoot, dir)
    if (!fs.existsSync(d)) continue
    const walk = (cur) => {
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        if (ent.name === 'node_modules' || ent.name === '.git') continue
        const full = path.join(cur, ent.name)
        if (ent.isDirectory()) {
          if (EXCLUDE_DIRS.has(ent.name)) continue
          walk(full)
        } else if (ent.isFile()) files.push(full)
      }
    }
    walk(d)
  }
  return files.sort()
}

function readVersion(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || 'unknown' } catch { return 'unknown' }
}

function localStamp() {
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]); return 0 }
  const source = path.resolve(args.source)
  const target = path.resolve(args.target)
  if (!fs.existsSync(path.join(source, 'package.json'))) throw new Error(`源目录不像插件包：${source}`)
  if (!fs.existsSync(target)) throw new Error(`目标目录不存在：${target}`)
  if (path.resolve(source) === path.resolve(target)) throw new Error('源与目标相同，拒绝执行')

  const sourceFiles = collect(source)
  const rows = []
  for (const src of sourceFiles) {
    const r = rel(source, src)
    const dst = path.join(target, r)
    const srcHash = sha256(src)
    let state = 'new'
    let dstHash = ''
    if (fs.existsSync(dst) && fs.statSync(dst).isFile()) {
      dstHash = sha256(dst)
      state = dstHash === srcHash ? 'same' : 'modified'
    }
    rows.push({ rel: r, state, srcHash, dstHash, srcSize: fs.statSync(src).size })
  }
  // 目标独有文件（只报告，不动）
  const targetOnly = []
  const known = new Set(rows.map((r) => r.rel))
  for (const dir of ['lib', 'locale', 'test', 'market', 'bench']) {
    const d = path.join(target, dir)
    if (!fs.existsSync(d)) continue
    const walk = (cur) => {
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, ent.name)
        if (ent.isDirectory()) { walk(full); continue }
        const r = rel(target, full)
        if (!known.has(r)) targetOnly.push(r)
      }
    }
    walk(d)
  }

  const changed = rows.filter((r) => r.state !== 'same')
  const summary = {
    source, target,
    sourceVersion: readVersion(source),
    targetVersion: readVersion(target),
    totals: { all: rows.length, same: rows.length - changed.length, changed: changed.length, new: rows.filter((r) => r.state === 'new').length, modified: rows.filter((r) => r.state === 'modified').length },
    changed: changed.map(({ rel, state, srcHash }) => ({ rel, state, sha256: srcHash.slice(0, 12) })),
    targetOnly,
    applied: false,
  }

  if (!args.apply) {
    summary.mode = 'dry-run'
    if (args.json) console.log(JSON.stringify(summary, null, 2))
    else {
      console.log(`dsh-npu deploy · dry-run`)
      console.log(`  源   ${source}（v${summary.sourceVersion}）`)
      console.log(`  目标 ${target}（v${summary.targetVersion}）`)
      console.log(`  统计 ${summary.totals.all} 文件：same ${summary.totals.same} / modified ${summary.totals.modified} / new ${summary.totals.new}`)
      for (const r of changed) console.log(`  ${r.state === 'new' ? '+' : '~'} ${r.rel}  ${r.srcHash.slice(0, 12)}`)
      if (targetOnly.length) console.log(`  (目标独有，保持不动) ${targetOnly.length} 个：${targetOnly.slice(0, 8).join(', ')}${targetOnly.length > 8 ? ' …' : ''}`)
      console.log(`  未写盘。确认后加 --apply 执行。`)
    }
    return changed.length ? 2 : 0
  }

  // ---- apply ----
  if (changed.length === 0) { console.log('没有需要部署的变更。'); return 0 }
  // 1.9.81：备份根目录自探测（环境变量 > 用户目录），不再写死 D:\dsh-backup
  const backupRoot = String(process.env.DSH_NPU_BACKUP_ROOT || '').trim() || path.join(os.homedir(), 'dsh-backup', 'manual')
  const backup = path.join(backupRoot, `${localStamp()}-deploy`, `dsh-npu-${summary.targetVersion}`)
  fs.mkdirSync(backup, { recursive: true })
  const manifest = []
  for (const r of changed) {
    const dst = path.join(target, r.rel)
    const bak = path.join(backup, r.rel)
    fs.mkdirSync(path.dirname(bak), { recursive: true })
    if (fs.existsSync(dst)) fs.copyFileSync(dst, bak)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(path.join(source, r.rel), dst)
    const after = sha256(dst)
    const ok = after === r.srcHash
    manifest.push({ rel: r.rel, state: r.state, before: r.dstHash.slice(0, 12) || null, after: after.slice(0, 12), ok })
    if (!ok) throw new Error(`复制后哈希不一致：${r.rel}`)
  }
  const bad = manifest.filter((m) => !m.ok)
  summary.applied = true
  summary.mode = 'apply'
  summary.backup = backup
  summary.manifest = manifest
  summary.verify = { checked: manifest.length, mismatch: bad.length }
  // 1.9.81：报告目录自探测（环境变量 > 系统临时目录），不再写死某台机器的路径
  const reportRoot = String(process.env.DSH_NPU_REPORT_DIR || '').trim() || path.join(os.tmpdir(), 'dsh-npu-deploy')
  const report = path.join(reportRoot, `deploy-${localStamp()}.json`)
  try { fs.mkdirSync(path.dirname(report), { recursive: true }); fs.writeFileSync(report, JSON.stringify(summary, null, 2)) } catch { /* 报告写不了不影响部署 */ }
  if (args.json) console.log(JSON.stringify(summary, null, 2))
  else {
    console.log(`已部署 ${manifest.length} 个文件（0 偏差校验通过）；备份：${backup}`)
    console.log(`清单：${report}`)
    console.log('生效：client.js 刷新页面即可；index.js / lib/*.mjs 需要重启 DSH（或禁用→启用插件）。')
  }
  return 0
}

try { process.exitCode = main() } catch (e) { console.error(`部署失败：${(e && e.message) || e}`); process.exitCode = 1 }