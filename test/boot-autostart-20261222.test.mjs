import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  BOOT_RUN_KEY, BOOT_VALUE_NAME, BOOT_VBS_NAME, BOOT_DAEMON_PATH,
  isBootAutostartSupported, quoteWindowsArg, resolveNodeExe, resolveBootKoffiPath,
  buildBootEntry, installBootEntry, getBootEntry, removeBootEntry,
} from '../lib/boot-autostart.mjs'
import { DEFAULTS, normalizeConfig, publicConfig } from '../lib/config.mjs'

test('开机自启动配置默认关闭，显式 true 归一化并进入 publicConfig', () => {
  assert.equal(DEFAULTS.bootAutostart, false)
  const off = normalizeConfig({}).config
  assert.equal(off.bootAutostart, false)
  const on = normalizeConfig({ bootAutostart: true }).config
  assert.equal(on.bootAutostart, true)
  assert.equal(publicConfig(on).bootAutostart, true)
  assert.equal(normalizeConfig({ bootAutostart: 'yes' }).config.bootAutostart, false)
})

test('开机自启动仅支持 Windows；Windows 下 quoteWindowsArg 正确处理空格和引号', () => {
  assert.equal(isBootAutostartSupported('win32'), true)
  assert.equal(isBootAutostartSupported('linux'), false)
  assert.equal(quoteWindowsArg('C:\\Program Files\\nodejs\\node.exe'), '"C:\\Program Files\\nodejs\\node.exe"')
  assert.equal(quoteWindowsArg('C:\\a\\b'), 'C:\\a\\b')
  assert.equal(quoteWindowsArg('a"b'), '"a\\"b"')
})

test('resolveNodeExe 从 PATH 查找 node.exe，不直接用非 node 的宿主进程', () => {
  const found = resolveNodeExe({
    platform: 'win32', env: { PATH: 'C:\\nope;C:\\nodejs' },
    existsSync: (p) => p === path.join('C:\\nodejs', 'node.exe'),
  })
  assert.equal(found, path.join('C:\\nodejs', 'node.exe'))
  assert.equal(resolveNodeExe({ platform: 'linux' }), '')
})

test('resolveBootKoffiPath 用 DSH 安装目录解析内置 koffi（node.exe 启动 boot-daemon 也能带上 Job Object）', () => {
  const exe = 'D:\\Apps\\DeepSeek Harness\\DeepSeek Harness.exe'
  const want = path.join('D:\\Apps\\DeepSeek Harness', 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', 'koffi')
  const got = resolveBootKoffiPath({ platform: 'win32', execPath: exe, resourcesPath: undefined, existsSync: (p) => p === want })
  assert.equal(got, want)
  assert.equal(resolveBootKoffiPath({ platform: 'win32', execPath: 'C:\\nodejs\\node.exe', resourcesPath: undefined, existsSync: () => false }), '')
  assert.equal(resolveBootKoffiPath({ platform: 'linux' }), '')
})

test('buildBootEntry 生成隐藏窗口 VBS 与当前用户 HKCU Run 命令', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-boot-entry-'))
  const configFile = path.join(dir, '配置 with space', 'dsh-npu.json')
  const nodePath = 'C:\\Program Files\\nodejs\\node.exe'
  const koffiPath = 'C:\\DeepSeek\\resources\\app.asar.unpacked\\node_modules\\koffi'
  const e = buildBootEntry({ configFile, nodePath, koffiPath, env: { SystemRoot: 'C:\\Windows' } })
  assert.equal(e.vbsPath, path.join(path.dirname(configFile), BOOT_VBS_NAME))
  assert.ok(e.vbs.includes('CreateObject("WScript.Shell")'))
  assert.ok(e.vbs.includes(', 0, False')) // 0 = 隐藏窗口
  assert.ok(e.vbs.includes('--config'))
  assert.ok(e.vbs.includes('node.exe'))
  assert.ok(e.vbs.includes('dsh-npu.json'))
  assert.ok(e.vbs.includes('--koffi'))
  assert.ok(e.command.startsWith('"C:\\Program Files\\nodejs\\node.exe"')) // 有空格时必须被引号包住
  assert.ok(e.regValue.startsWith(quoteWindowsArg('C:\\Windows\\System32\\wscript.exe')))
  assert.ok(e.regValue.includes(e.vbsPath))
  assert.ok(BOOT_DAEMON_PATH.endsWith('boot-daemon.mjs'))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('installBootEntry 写 UTF-16LE VBS 并调用 reg add；removeBootEntry 删除两者', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-boot-install-'))
  const configFile = path.join(dir, 'dsh-npu.json')
  const entry = buildBootEntry({ configFile, nodePath: 'C:\\Program Files\\nodejs\\node.exe', env: { SystemRoot: 'C:\\Windows' } })
  const calls = []
  const fakeExec = (cmd, args) => {
    calls.push({ cmd, args })
    if (args[0] === 'query') return 'HKEY_CURRENT_USER\\...\\Run\r\n    ' + BOOT_VALUE_NAME + '    REG_SZ    ' + entry.regValue + '\r\n'
    return 'OK\r\n'
  }
  const after = installBootEntry(entry, { execFileSyncImpl: fakeExec })
  assert.equal(calls.filter((c) => c.args[0] === 'add').length, 1)
  const add = calls.find((c) => c.args[0] === 'add')
  assert.equal(add.cmd, 'reg.exe')
  assert.equal(add.args[1], BOOT_RUN_KEY)
  assert.ok(add.args.includes('/d') && add.args.includes(entry.regValue))
  assert.equal(after.installed, true)
  const buf = fs.readFileSync(entry.vbsPath)
  assert.deepEqual([...buf.subarray(0, 2)], [0xFF, 0xFE]) // UTF-16LE BOM
  assert.ok(buf.subarray(2).toString('utf16le').includes('CreateObject("WScript.Shell")'))
  // 只读查询（真实系统 reg.exe；仅断言不抛）
  const real = getBootEntry()
  assert.equal(typeof real.installed, 'boolean')
  const removed = removeBootEntry({ configFile, execFileSyncImpl: fakeExec })
  assert.equal(removed.ok, true)
  assert.equal(fs.existsSync(entry.vbsPath), false)
  assert.ok(calls.some((c) => c.args[0] === 'delete' && c.args[1] === BOOT_RUN_KEY))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('removeBootEntry：Run 项存在且删除失败时返回 ok:false，不应把残留当成功', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-npu-boot-removefail-'))
  const fakeExec = (cmd, args) => {
    if (args[0] === 'query') return 'HKEY_CURRENT_USER\\...\\Run\r\n    ' + BOOT_VALUE_NAME + '    REG_SZ    old-value\r\n'
    throw new Error('access denied')
  }
  const r = removeBootEntry({ configFile: path.join(dir, 'dsh-npu.json'), execFileSyncImpl: fakeExec })
  assert.equal(r.ok, false)
  assert.match(r.error, /删除 Windows 登录启动项失败/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('非 Windows 上 getBootEntry/removeBootEntry 不调用注册表且明确不支持', () => {
  assert.deepEqual(getBootEntry({ platform: 'linux' }), { supported: false, installed: false, regValue: '' })
  assert.equal(removeBootEntry({ configFile: 'x', platform: 'linux' }).ok, false)
})
