/**
 * P0-1 / P2 回归（实测可写穿）：解压包里的**符号链接 / 硬链接**条目 + 附加包体积校验。
 *
 * 审计里放过 4 个 P0 的正是「只断言源码字符串 / 在测试里复刻逻辑」的空壳测试，
 * 所以这里所有用例都走**真实生产调用链**：
 *   - ensureRuntime(...)          → 本地 http 假源 → 下载 → sha256 → untar → assertSafeArchiveFile
 *   - installLlamaUpdate(...)     → 下载主包/附加包 → unzip → assertSafeArchiveFile
 *   - installFlmUpdate(...)       → unzip
 * 断言的是「解压目录外没有被写入」这种可观察后果，不是函数内部实现。
 *
 * 复现方式（本机 bsdtar 3.8.8 实测）：tar 里放
 *   flux/escape       -> ../..          （符号链接条目，名字完全合法）
 *   flux/escape/PWNED.txt               （普通文件，经上面的链接写到解压目录之外）
 * 解压后 PWNED.txt 真的出现在解压目录的父目录里 —— 这就是本测试要挡住的写穿。
 */
import { test } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

import {
  ensureRuntime,
  installed,
  assertSafeArchiveFile,
  LLAMACPP_BUILD,
} from '../lib/runtimes.mjs'
import { installLlamaUpdate, installFlmUpdate } from '../lib/framework-update.mjs'

/* --------------------------------------------------------------- 工具 */

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

/** 本地假源：按路径返回对应字节，同时记录命中的 URL */
function serveMap(map) {
  const hits = []
  const server = http.createServer((req, res) => {
    const p = String(req.url || '').split('?')[0]
    hits.push(p)
    const buf = map[p]
    if (!buf) { res.writeHead(404); return res.end('not found') }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length })
    res.end(buf)
  })
  /**
   * 1.9.77 修测试稳定性：`listen(0)` 拿到的随机端口**可能落在 Node 的禁用端口表里**
   * （10080 就在表内）。此时服务端能正常监听，但客户端 `fetch` 会直接抛
   * `bad port`，测试就报「包必须被拒绝」——看起来像是安全校验失效，实际是被误伤。
   *
   * 全量并发跑（118 个文件同时抢端口）时命中概率明显升高，单跑几乎不出现。
   * 这里改成「撞到禁用端口就换一个」，把随机性去掉。
   */
  /**
   * 探测某个端口是否会被 fetch 判为 bad port。
   * 不复制 Node 的私有禁用表（会随版本变），直接用一次最小请求试。
   */
  const isFetchBlocked = async (port) => {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/__probe__', { method: 'GET' })
      await r.text().catch(() => '')
      return false
    } catch (e) {
      const msg = String((e && e.cause && e.cause.message) || (e && e.message) || '')
      return /bad port/i.test(msg)
    }
  }
  return new Promise((resolve) => {
    const attempt = (retries) => {
      server.listen(0, '127.0.0.1', async () => {
        const port = server.address().port
        if (retries > 0 && await isFetchBlocked(port)) {
          server.close(() => attempt(retries - 1))
          return
        }
        resolve({
          hits,
          url: (p) => 'http://127.0.0.1:' + port + p,
          close: () => new Promise((r) => server.close(r)),
        })
      })
    }
    attempt(5)
  })
}

/* ----------------------------------------------- 手写 tar（含链接条目） */

/**
 * 手写 ustar 条目。生产里的 tar 由 bsdtar 生成，这里手工构造是为了能精确控制
 * typeflag（'0' 普通文件 / '1' 硬链接 / '2' 符号链接）——真实恶意包就是这样做的。
 */
function tarHeader({ name, typeflag = '0', size = 0, linkname = '', mode = 0o644 }) {
  const b = Buffer.alloc(512)
  b.write(name, 0, 100, 'utf8')
  b.write(mode.toString(8).padStart(7, '0') + '\0', 100)
  b.write('0000000\0', 108)
  b.write('0000000\0', 116)
  b.write(size.toString(8).padStart(11, '0') + '\0', 124)
  b.write('00000000000\0', 136)
  b.write('        ', 148)              // 校验和先用空格占位
  b.write(typeflag, 156)
  b.write(linkname, 157, 100, 'utf8')
  b.write('ustar\0', 257)
  b.write('00', 263)
  let sum = 0
  for (const byte of b) sum += byte
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  return b
}

function tarEntry(name, data, opts = {}) {
  const payload = Buffer.from(data == null ? '' : data)
  const link = opts.linkname || ''
  const header = tarHeader({
    name,
    typeflag: opts.typeflag || (link ? '2' : '0'),
    size: link ? 0 : payload.length,
    linkname: link,
    mode: opts.mode || 0o644,
  })
  if (link) return header
  const pad = (512 - (payload.length % 512)) % 512
  return Buffer.concat([header, payload, Buffer.alloc(pad)])
}

/** 拼一个 tar（结尾两个 512 零块） */
function makeTar(entries) {
  return Buffer.concat([...entries, Buffer.alloc(1024)])
}

/** 正常包 tar：一个目录 + 一个普通文件 + 根级可执行文件，用来证明没有误伤正常包 */
function normalTar(exeName = 'llama-server.exe') {
  return makeTar([
    tarEntry('lib/', ''),
    tarEntry('lib/ggml.dll', 'DLL'),
    tarEntry(exeName, 'MZ-fake-server'),
  ])
}

/** 写穿包：先放一个指向解压目录之外的链接，再借这个链接往里写文件 */
function escapeTar({ type }) {
  const linkName = type === '2' ? 'flux/escape' : 'flux/hard'
  return makeTar([
    tarEntry('flux/', ''),
    tarEntry('flux/payload.txt', 'hello'),
    tarEntry(linkName, '', { typeflag: type, linkname: type === '2' ? '../..' : 'payload.txt' }),
    tarEntry(linkName + '/PWNED.txt', 'PWNED'),
  ])
}

/* ------------------------------------------------ 手写 zip（含符号链接） */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xff]
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * 生成 store（不压缩）zip。unixMode 写进外部属性高 16 位，
 * bsdtar 据此还原成符号链接（0o120777）。实测 tar -tvf 会显示 lrwxrwxrwx ... -> 目标。
 */
function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const e of entries) {
    const nb = Buffer.from(e.name, 'utf8')
    const db = Buffer.from(e.data == null ? '' : e.data)
    const crc = crc32(db)
    const mode = Number(e.unixMode || 0o100644)
    const l = Buffer.alloc(30)
    l.writeUInt32LE(0x04034b50, 0)
    l.writeUInt16LE(20, 4)
    l.writeUInt16LE(0, 8)
    l.writeUInt32LE(crc, 14)
    l.writeUInt32LE(db.length, 18)
    l.writeUInt32LE(db.length, 22)
    l.writeUInt16LE(nb.length, 26)
    locals.push(Buffer.concat([l, nb, db]))

    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0)
    c.writeUInt16LE(0x031e, 4)
    c.writeUInt16LE(20, 6)
    c.writeUInt32LE(crc, 16)
    c.writeUInt32LE(db.length, 20)
    c.writeUInt32LE(db.length, 24)
    c.writeUInt16LE(nb.length, 28)
    c.writeUInt32LE((mode * 0x10000) >>> 0, 38)
    c.writeUInt32LE(offset, 42)
    centrals.push(Buffer.concat([c, nb]))
    offset += locals[locals.length - 1].length
  }
  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, end])
}

/** 递归找出含标记内容的文件（用来断言「写穿成功了没有」） */
function findMarker(dir, marker, depth = 0) {
  if (depth > 4) return []
  const found = []
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return found }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isFile()) {
      // 压缩包本身里有 PWNED 的字节（测试构造的），不算写穿
      if (/\.(zip|tar|tgz|gz)$/i.test(e.name)) continue
      let text = ''
      try { text = fs.readFileSync(full, 'utf8') } catch { /* 二进制/被锁 */ }
      if (text.includes(marker)) found.push(full)
    } else if (e.isDirectory()) {
      found.push(...findMarker(full, marker, depth + 1))
    }
  }
  return found
}

/* ======================================================== P0-1：链接写穿 */

test('P0-1：符号链接 tar 经 ensureRuntime 真实下载链被拒绝，且解压目录外无写入', async () => {
  const base = makeTmp('slip-sym-')
  const root = path.join(base, 'work', 'runtimes')
  fs.mkdirSync(root, { recursive: true })
  const evil = escapeTar({ type: '2' })
  const fileName = 'llama-' + LLAMACPP_BUILD + '-bin-win-vulkan-x64.zip'
  const src = await serveMap({ ['/' + LLAMACPP_BUILD + '/' + fileName]: evil })
  try {
    await assert.rejects(
      () => ensureRuntime('llamacpp-vulkan', {
        root,
        baseUrl: src.url(''),   // ensureRuntime 会自己拼 /<build>/<file>
        sha256: sha256(evil),
      }),
      /符号链接|拒绝解压/,
      '含符号链接条目的包必须被拒绝',
    )
    assert.equal(installed(root, 'llamacpp-vulkan'), null, '拒绝后不能留下可用运行时')
    assert.deepEqual(findMarker(base, 'PWNED'), [], '解压目录之外不能被写入任何东西')
    assert.equal(fs.existsSync(path.join(root, 'llamacpp-vulkan-' + LLAMACPP_BUILD, 'flux', 'escape')), false,
      '拒绝发生在解压之前，链接本身也不该被创建')
  } finally {
    await src.close()
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('P0-1：硬链接 tar 同样被拒绝（ensureRuntime 真实链）', async () => {
  const base = makeTmp('slip-hard-')
  const root = path.join(base, 'work', 'runtimes')
  fs.mkdirSync(root, { recursive: true })
  const evil = escapeTar({ type: '1' })
  const fileName = 'llama-' + LLAMACPP_BUILD + '-bin-win-vulkan-x64.zip'
  const src = await serveMap({ ['/' + LLAMACPP_BUILD + '/' + fileName]: evil })
  try {
    await assert.rejects(
      () => ensureRuntime('llamacpp-vulkan', {
        root,
        baseUrl: src.url(''),   // ensureRuntime 会自己拼 /<build>/<file>
        sha256: sha256(evil),
      }),
      /硬链接|拒绝解压/,
    )
    assert.equal(installed(root, 'llamacpp-vulkan'), null)
    assert.deepEqual(findMarker(base, 'PWNED'), [])
  } finally {
    await src.close()
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('P0-1：符号链接 zip 经 installLlamaUpdate 的 unzip 被拒绝（框架更新同一实现）', async () => {
  const dataRoot = makeTmp('slip-zip-')
  const evil = makeZip([
    { name: 'flux/payload.txt', data: 'hello' },
    { name: 'flux/escape', data: '../..', unixMode: 0o120777 },
    { name: 'flux/escape/PWNED.txt', data: 'PWNED' },
    { name: 'llama-server.exe', data: 'MZ-fake' },
  ])
  const name = 'llama-b12069-bin-win-vulkan-x64.zip'
  const runtimeRoot = path.join(dataRoot, 'runtimes')
  fs.mkdirSync(runtimeRoot, { recursive: true })
  // 直接把包放到安装器预期的位置（大小与 asset.size 一致 → 不触发下载）
  fs.writeFileSync(path.join(runtimeRoot, name), evil)
  try {
    await assert.rejects(
      () => installLlamaUpdate({
        dataRoot,
        backendId: 'llamacpp-vulkan',
        build: 'b12069',
        asset: { name, size: evil.length, sha256: sha256(evil), url: 'https://github.com/x/y.zip' },
      }),
      /符号链接|拒绝解压/,
    )
    assert.equal(fs.existsSync(path.join(runtimeRoot, 'llamacpp-vulkan-b12069')), false, '拒绝后不应生成版本目录')
    assert.deepEqual(findMarker(dataRoot, 'PWNED'), [], '解压目录之外不能被写入（zip-slip 写穿）')
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})

test('P0-1：链接 tar 经 installFlmUpdate 的 unzip 也被拒绝（共用 assertSafeArchiveFile）', async () => {
  const dataRoot = makeTmp('slip-flm-')
  const evil = escapeTar({ type: '2' })
  const frameworks = path.join(dataRoot, 'frameworks')
  fs.mkdirSync(frameworks, { recursive: true })
  const name = 'fastflowlm_1.0.11_windows_amd64.tar'
  fs.writeFileSync(path.join(frameworks, name), evil)
  try {
    await assert.rejects(
      () => installFlmUpdate({
        dataRoot,
        version: '1.0.11',
        asset: { name, size: evil.length, sha256: sha256(evil), url: 'https://github.com/x/y.tar' },
      }),
      /符号链接|拒绝解压/,
    )
    assert.deepEqual(findMarker(dataRoot, 'PWNED'), [])
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})

/* ============================================ 不误伤：正常包仍能通过 */

test('P0-1 不误伤：正常 tar 仍能经 ensureRuntime 装上（真实下载 + 解压）', async () => {
  const base = makeTmp('slip-ok-')
  const root = path.join(base, 'runtimes')
  fs.mkdirSync(root, { recursive: true })
  const good = normalTar()
  const fileName = 'llama-' + LLAMACPP_BUILD + '-bin-win-vulkan-x64.zip'
  const src = await serveMap({ ['/' + LLAMACPP_BUILD + '/' + fileName]: good })
  try {
    const { exe, downloaded } = await ensureRuntime('llamacpp-vulkan', {
      root,
      baseUrl: src.url(''),   // ensureRuntime 会自己拼 /<build>/<file>
      sha256: sha256(good),
    })
    assert.equal(downloaded, true)
    assert.ok(fs.existsSync(exe), '正常包必须能装上：' + exe)
    // 1.9.79：固定目录（一个框架一个文件夹），不再是 llamacpp-vulkan-bXXXXX
    assert.ok(fs.existsSync(path.join(root, 'llama-vulkan', 'lib', 'ggml.dll')), '解压内容要落在固定目录里')
  } finally {
    await src.close()
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('P0-1 不误伤：正常 zip 仍能经 installFlmUpdate 装上', async () => {
  const dataRoot = makeTmp('slip-flm-ok-')
  const good = makeZip([
    { name: 'flm.exe', data: 'MZ-fake-flm' },
    { name: 'dlls/foo.dll', data: 'dll' },
  ])
  const frameworks = path.join(dataRoot, 'frameworks')
  fs.mkdirSync(frameworks, { recursive: true })
  const name = 'fastflowlm_1.0.11_windows_amd64.zip'
  fs.writeFileSync(path.join(frameworks, name), good)
  try {
    const r = await installFlmUpdate({
      dataRoot,
      version: '1.0.11',
      asset: { name, size: good.length, sha256: sha256(good), url: 'https://github.com/x/y.zip' },
    })
    assert.ok(r.exe && fs.existsSync(r.exe), '正常 zip 必须能装上：' + r.exe)
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})

test('P0-1 不误伤：本机真实 llama.cpp 发布包（bsdtar 打包）能过条目校验', (t) => {
  // 用现网里已经下好的官方包做一次「真实格式」验证：它的 tar -tvf 输出与手写包不同，
  // 必须确保只认行首类型字符的解析不会把正常包误判成链接。
  const candidates = [
    'D:/DSHQK/SuiXin/runtimes/llama-b12182-bin-win-cuda-12.4-x64.zip',
  ]
  const real = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).size > 1024 * 1024)
  if (!real) return t.skip('本机没有现成的官方发布包，跳过真实格式验证')
  return assertSafeArchiveFile(real, '真实发布包').then((entries) => {
    assert.ok(entries.length > 0)
    assert.ok(entries.some((n) => /llama-server\.exe$/i.test(n)), '真实包里应有 llama-server.exe：' + entries.slice(0, 3))
  })
})

/* ==================================== P2：附加包缺 sha256 时按精确体积校验 */

test('P2：附加包没有 sha256 时按 Release 精确体积校验，对得上才装', async () => {
  const dataRoot = makeTmp('p2-ok-')
  const mainZip = makeZip([
    { name: 'llama-server.exe', data: 'MZ-fake-server' },
    { name: 'ggml-cuda.dll', data: 'DLL' },
  ])
  const needZip = makeZip([{ name: 'cudart64_12.dll', data: 'CUDART' }])
  const mainName = 'llama-b12069-bin-win-cuda-12.4-x64.zip'
  const needName = 'cudart-llama-bin-win-cuda-12.4-x64.zip'
  const src = await serveMap({
    ['/' + mainName]: mainZip,
    ['/' + needName]: needZip,
  })
  const logs = []
  try {
    const r = await installLlamaUpdate({
      dataRoot,
      backendId: 'llamacpp-cuda',
      build: 'b12069',
      asset: { name: mainName, size: mainZip.length, sha256: sha256(mainZip), url: src.url('/' + mainName) },
      needs: {
        [needName]: { name: needName, size: needZip.length, url: src.url('/' + needName) }, // 故意不给 sha256
      },
      log: (m) => logs.push(String(m)),
      allowLoopbackForTest: true,
    })
    assert.ok(fs.existsSync(r.exe), '正常流程必须装出 exe：' + r.exe)
    assert.ok(fs.existsSync(path.join(path.dirname(r.exe), 'cudart64_12.dll')), '附加包的 dll 必须解压进同一版本目录')
    assert.deepEqual(r.needs, [needName])
    assert.ok(logs.some((m) => /精确体积/.test(m)), '日志必须如实说明按精确体积校验过：' + logs.join(' | '))
  } finally {
    await src.close()
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})

test('P2：附加包体积与 Release 不符时拒绝安装（不再零校验放行）', async () => {
  const dataRoot = makeTmp('p2-bad-')
  const mainZip = makeZip([
    { name: 'llama-server.exe', data: 'MZ-fake-server' },
    { name: 'ggml-cuda.dll', data: 'DLL' },
  ])
  // Release 声明的附加包大小 = 真包；但镜像/代理实际吐出来的是**另一个结构合法的 zip**
  // （中间人换包、镜像返回错误页被打包等）。这种包能正常解压，只有体积校验能发现。
  const needZip = makeZip([{ name: 'cudart64_12.dll', data: 'REAL-CUDART' }])
  const servedNeed = makeZip([{ name: 'evil.dll', data: 'X'.repeat(5000) }])
  const mainName = 'llama-b12069-bin-win-cuda-12.4-x64.zip'
  const needName = 'cudart-llama-bin-win-cuda-12.4-x64.zip'
  const src = await serveMap({
    ['/' + mainName]: mainZip,
    ['/' + needName]: servedNeed,
  })
  const logs = []
  try {
    await assert.rejects(
      () => installLlamaUpdate({
        dataRoot,
        backendId: 'llamacpp-cuda',
        build: 'b12069',
        asset: { name: mainName, size: mainZip.length, sha256: sha256(mainZip), url: src.url('/' + mainName) },
        needs: {
          [needName]: { name: needName, size: needZip.length, url: src.url('/' + needName) }, // 没有 sha256
        },
        log: (m) => logs.push(String(m)),
        allowLoopbackForTest: true,
      }),
      /体积异常/,
      '附加包体积不符必须拒绝安装',
    )
    assert.equal(fs.existsSync(path.join(dataRoot, 'runtimes', 'llamacpp-cuda-b12069', 'evil.dll')), false,
      '体积不符的附加包不能被解压进去（否则等于替换了 CUDA 运行库）')
    assert.ok(logs.every((m) => !/已按体积粗校验/.test(m)),
      '不能再说「已按体积粗校验」却什么都没校验：' + logs.join(' | '))
  } finally {
    await src.close()
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})

test('P2：ensureRuntime 体积不符时拒绝安装，并删掉坏包（否则重装永远卡在同一处）', async () => {
  const base = makeTmp('p2-rt-')
  const root = path.join(base, 'runtimes')
  const mainTar = makeTar([tarEntry('llama-server.exe', 'MZ-fake-server')])
  const needName = 'cudart-llama-bin-win-cuda-12.4-x64.zip'
  const needTar = makeTar([tarEntry('cudart64_12.dll', 'CUDART')])   // 真包：很小
  // 体积明显不同（多塞几个大文件）——这才是「下到半截 / 被换成别的包」的样子
  const servedNeed = makeTar([tarEntry('evil.dll', 'X'.repeat(900 * 1024))])
  const buildDir = '/' + LLAMACPP_BUILD
  const src = await serveMap({
    [buildDir + '/llama-' + LLAMACPP_BUILD + '-bin-win-cuda-12.4-x64.zip']: mainTar,
    [buildDir + '/' + needName]: servedNeed,
  })
  const dest = path.join(root, 'llamacpp-cuda-' + LLAMACPP_BUILD, needName)
  try {
    // 走真实 ensureRuntime：附加包缺 sha256 → 按登记体积粗校验 → 体积不符拒绝
    await assert.rejects(
      () => ensureRuntime('llamacpp-cuda', {
        root,
        baseUrl: src.url(''),
        sha256: sha256(mainTar),
        needsSizeMB: { [needName]: needTar.length / 1048576 }, // 期望 = 真包大小
        allowLoopbackForTest: true,
      }),
      /体积异常/,
      '附加包体积不符必须拒绝安装',
    )
    assert.equal(fs.existsSync(dest), false, '坏包必须删掉，否则下次安装看到文件已存在就不再下载')
  } finally {
    await src.close()
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('P2：assertDownloadBytes 按字节严格比对，未给期望值时跳过', async () => {
  const { assertDownloadBytes } = await import('../lib/runtimes.mjs')
  assert.equal(assertDownloadBytes(1024, 1024), true)
  assert.throws(() => assertDownloadBytes(1023, 1024), /体积异常/)
  assert.throws(() => assertDownloadBytes(1025, 1024), /体积异常/)
  assert.equal(assertDownloadBytes(0, 0), true, '没有期望体积时无从校验')
})