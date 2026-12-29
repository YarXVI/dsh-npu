/**
 * Windows 登录自启动：只写当前用户的 HKCU\...\Run 项，不需要管理员权限。
 *
 * 安全边界：
 *   - 仅在用户两次确认后由后端调用 installBootEntry；进入这里本身不安装任何东西。
 *   - 启动的命令固定为 node.exe <插件>/lib/boot-daemon.mjs --config <当前配置文件>；
 *     路径参数用于生成一个 UTF-16LE 的隐藏窗口 VBS，避免登录时弹出控制台窗口。
 *   - 不写 HKLM、不创建 Windows 服务、不请求提权。删除时清理 Run 值与生成的 VBS。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const BOOT_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
export const BOOT_VALUE_NAME = 'DshNpuBoot'
export const BOOT_VBS_NAME = 'dsh-npu-boot.vbs'
export const BOOT_DAEMON_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'boot-daemon.mjs')

export function isBootAutostartSupported(platform = process.platform) {
  return platform === 'win32'
}

/** 标准 Windows 命令行参数 quoting（路径可能含空格、引号或末尾反斜杠）。 */
export function quoteWindowsArg(value) {
  const s = String(value == null ? '' : value)
  if (!s) return '""'
  if (!/[\s"]/.test(s)) return s
  return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"'
}

/** 找可用的 node.exe：DSH 宿主进程可能是 Electron，因此不能直接用 process.execPath。 */
export function resolveNodeExe({ env = process.env, platform = process.platform, existsSync = fs.existsSync } = {}) {
  if (platform !== 'win32') return ''
  const cands = []
  const envPaths = ['DSH_NPU_NODE', 'DSH_NODE', 'NODE_EXE']
  for (const k of envPaths) if (env[k]) cands.push(String(env[k]))
  const exe = String(process.execPath || '')
  if (/^node(\.exe)?$/i.test(path.basename(exe))) cands.push(exe)
  const pathVar = String(env.PATH || env.Path || '')
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    cands.push(path.join(dir.replace(/^"|"$/g, ''), 'node.exe'))
  }
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
    if (base) cands.push(path.join(base, 'nodejs', 'node.exe'))
  }
  for (const p of cands) { try { if (p && existsSync(p)) return p } catch { /* ignore */ } }
  return ''
}

/**
 * boot-daemon 由 node.exe 启动，拿不到 DSH 的 process.resourcesPath / 安装目录候选链；
 * 不显式传 koffi 的话 Job Object 会关闭（kill-on-close 失效）。这里按 DSH 同一候选顺序定位。
 * 找不到返回空串（daemon 日志会提示 koffi 不可用，不阻止启动）。
 */
export function resolveBootKoffiPath({ platform = process.platform, execPath = process.execPath, resourcesPath = process.resourcesPath, existsSync = fs.existsSync } = {}) {
  if (platform !== 'win32') return ''
  const exeDir = path.dirname(String(execPath || ''))
  const res = resourcesPath || (exeDir ? path.join(exeDir, 'resources') : '')
  const cands = []
  if (res) {
    cands.push(path.join(res, 'app.asar.unpacked', 'dsh', 'node_modules', 'koffi'))
    cands.push(path.join(res, 'app.asar.unpacked', 'node_modules', 'koffi'))
  }
  if (exeDir) {
    cands.push(path.join(exeDir, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', 'koffi'))
    cands.push(path.join(exeDir, 'node_modules', 'koffi'))
  }
  // 插件自身依赖树（若以后把 koffi 作为直接依赖装在插件里）。
  cands.push(path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'node_modules', 'koffi'))
  for (const c of [...new Set(cands)]) { try { if (c && existsSync(c)) return c } catch { /* ignore */ } }
  return ''
}
/** VBS 用 WScript.Shell.Run(cmd, 0, False) 隐藏启动，不留控制台窗口。 */
export function buildBootEntry({ configFile, koffiPath = '', nodePath = resolveNodeExe(), daemonPath = BOOT_DAEMON_PATH, env = process.env } = {}) {
  const cfg = path.resolve(String(configFile || ''))
  if (!nodePath) throw new Error('找不到可用的 node.exe：请先安装 Node.js ≥ 20（插件本身也依赖 Node）')
  for (const p of [cfg, String(nodePath), String(daemonPath), String(koffiPath || '')]) {
    if (/[\u0000-\u001f\u007f]/.test(p)) throw new Error('开机自启动路径不能包含换行或控制字符')
    if (/%/.test(p)) throw new Error('开机自启动路径不能包含 % 字符（防止环境变量展开注入）')
  }
  const args = [quoteWindowsArg(nodePath), quoteWindowsArg(daemonPath), '--config', quoteWindowsArg(cfg)]
  if (koffiPath) args.push('--koffi', quoteWindowsArg(koffiPath))
  const command = args.join(' ')
  const vbsPath = path.join(path.dirname(cfg), BOOT_VBS_NAME)
  const vbs = 'Set sh = CreateObject("WScript.Shell")\r\n'
    + 'sh.Run "' + command.replace(/"/g, '""') + '", 0, False\r\n'
  const wscript = path.join(String(env.SystemRoot || env.WINDIR || 'C:\\Windows'), 'System32', 'wscript.exe')
  const regValue = quoteWindowsArg(wscript) + ' //B //Nologo ' + quoteWindowsArg(vbsPath)
  return { configFile: cfg, nodePath, daemonPath, koffiPath: koffiPath || '', vbsPath, vbs, command, regValue }
}

/** 读注册表 Run 值（只读，不安装）。 */
export function getBootEntry({ execFileSyncImpl = execFileSync, platform = process.platform, key = BOOT_RUN_KEY, name = BOOT_VALUE_NAME } = {}) {
  if (platform !== 'win32') return { supported: false, installed: false, regValue: '' }
  try {
    const out = execFileSyncImpl('reg.exe', ['query', key, '/v', name], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let text = ''
    if (typeof out === 'string') {
      text = out
    } else if (Buffer.isBuffer(out) || out instanceof Uint8Array) {
      const u8 = new TextDecoder('utf-8', { fatal: false }).decode(out)
      text = u8.includes('\uFFFD')
        ? (() => { try { return new TextDecoder('gb18030').decode(out) } catch { return u8 } })()
        : u8
    } else {
      text = String(out || '')
    }
    const escapedName = String(name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const m = new RegExp(escapedName + '\\s+REG_SZ\\s+(.+)', 'i').exec(text)
    return { supported: true, installed: true, regValue: m ? m[1].trim() : '' }
  } catch {
    return { supported: true, installed: false, regValue: '' }
  }
}

/** 两步确认后的真正安装步骤：先写 UTF-16LE VBS，再写当前用户 Run 项。 */
export function installBootEntry(entry, { fsImpl = fs, execFileSyncImpl = execFileSync } = {}) {
  if (!entry || !entry.vbsPath) throw new Error('无效的开机自启动条目')
  fsImpl.mkdirSync(path.dirname(entry.vbsPath), { recursive: true })
  // wscript 需要 Unicode 脚本才能正确读取中文路径；UTF-16LE + BOM。
  const bom = Buffer.from([0xFF, 0xFE])
  fsImpl.writeFileSync(entry.vbsPath, Buffer.concat([bom, Buffer.from(entry.vbs, 'utf16le')]))
  try {
    execFileSyncImpl('reg.exe', ['add', BOOT_RUN_KEY, '/v', BOOT_VALUE_NAME, '/t', 'REG_SZ', '/d', entry.regValue, '/f'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' })
  } catch (e) {
    try { fsImpl.rmSync(entry.vbsPath, { force: true }) } catch { /* ignore */ }
    throw new Error('写入当前用户登录启动项失败：' + ((e && e.message) || e))
  }
  return getBootEntry({ execFileSyncImpl })
}

/** 关闭自启动：先确认 Run 值是否存在，再删除它和 VBS；任一步失败都如实返回 ok:false。 */
export function removeBootEntry({ configFile, execFileSyncImpl = execFileSync, fsImpl = fs, platform = process.platform } = {}) {
  if (platform !== 'win32') return { ok: false, error: '仅支持 Windows 的开机自启动' }
  // 区分「本来就没有」与「删除失败」：旧实现把 reg delete 的任何异常都当已移除，
  // 可能导致配置已设为关闭但启动项还在（下次登录还会尝试启动）。
  const had = (() => {
    try { return getBootEntry({ execFileSyncImpl, platform }).installed === true } catch { return false }
  })()
  let regRemoved = !had
  if (had) {
    try {
      execFileSyncImpl('reg.exe', ['delete', BOOT_RUN_KEY, '/v', BOOT_VALUE_NAME, '/f'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' })
      regRemoved = true
    } catch (e) {
      return { ok: false, error: '删除 Windows 登录启动项失败：' + ((e && e.message) || e), regRemoved: false, vbsRemoved: false }
    }
  }
  let vbsRemoved = false
  if (configFile) {
    try { fsImpl.rmSync(path.join(path.dirname(path.resolve(configFile)), BOOT_VBS_NAME), { force: true }); vbsRemoved = true } catch (e) {
      return { ok: false, error: '删除启动脚本失败：' + ((e && e.message) || e), regRemoved, vbsRemoved: false }
    }
  }
  return { ok: true, regRemoved, vbsRemoved }
}
