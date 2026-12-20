/**
* 模型下载源：只走镜像，**直连 huggingface.co 一律不用**（国内基本连不上，实测超时）。
 *
 *   优先 hf-mirror.com（与 HF 接口兼容，路径可直接替换）
 *   其次 ModelScope（阿里魔搭，国内速度快）
 *
 * 插件本身不预装模型；这个模块只给「用户点了下载」这条可选路径用。
*/
import { lookup } from 'node:dns/promises'
import net from 'node:net'

export const MIRRORS = {
  hfMirror: 'https://hf-mirror.com',
  modelscope: 'https://modelscope.cn',
}

/** 直连地址——出现在代码里只为识别和拒绝，不允许使用 */
const DIRECT_HF = /^https?:\/\/(www\.)?huggingface\.co\//i

/**
 * 同一个文件在各镜像上的地址。
 * @param {string} repo  形如 bartowski/Qwen2.5-1.5B-Instruct-GGUF
 * @param {string} file  文件名，如 Qwen2.5-1.5B-Instruct-Q4_K_M.gguf
 */
export function mirrorUrls(repo, file) {
  const [owner, name] = String(repo || '').split('/')
  if (!owner || !name) throw new Error('repo 要写成 owner/name 的形式')
  const f = encodeURIComponent(file)
  return [
    {
      id: 'hf-mirror',
      url: `${MIRRORS.hfMirror}/${owner}/${name}/resolve/main/${f}`,
      note: 'HuggingFace 镜像',
    },
    {
      id: 'modelscope',
      url: `${MIRRORS.modelscope}/models/${owner}/${name}/resolve/master/${f}`,
      note: '魔搭 ModelScope',
    },
  ]
}

/**
 * 判断一个地址是不是直连 HF（调用方应该拒掉）。
 * 第六轮 R6-UPD-06：必须解析 URL 后比较规范化 hostname，旧正则不认 `:443`、
 * 尾点/大小写等写法，会放行 huggingface.co 直连。
 */
export function isDirectHuggingFace(url) {
  try {
    const u = new URL(String(url || ''))
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    const host = normalizeHostname(u.hostname)
    return host === 'huggingface.co' || host === 'www.huggingface.co'
  } catch { return false }
}

/**
 * 用户在面板里粘贴的下载地址：直连 HF 的自动改写成镜像。
 * @returns {{url:string, rewritten:boolean}}
 */
export function normalizeSource(url) {
  const raw = String(url || '').trim()
  if (!raw) return { url: '', rewritten: false }
  if (!isDirectHuggingFace(raw)) return { url: raw, rewritten: false }
  try {
    const u = new URL(raw)
    return { url: MIRRORS.hfMirror.replace(/\/+$/, '') + u.pathname + u.search + u.hash, rewritten: true }
  } catch { return { url: raw, rewritten: false } }
}

/* ------------------------------------------------------- 远端地址安全校验 */
/*
 * 下载/更新链路唯一的「出网闸门」：所有 URL（含重定向后的最终地址）都必须
 * 先过 assertSafeRemoteUrl，否则就是 SSRF（内网探测、云元数据 169.254.169.254、
 * 回环管理端口）和明文降级（https → http）的入口。
 */

/** 只认这几个镜像站（allowMirrorsOnly 时用） */
const MIRROR_HOSTS = Object.values(MIRRORS).map((u) => {
  try { return new URL(u).hostname.toLowerCase() } catch { return '' }
}).filter(Boolean)

/** 本机/局域网专用的域名后缀（mDNS 的 .local、Windows 的 .lan 等都不可信） */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.intranet']

/** 名字本身就是本机/元数据的域名 */
const LOCAL_NAMES = new Set([
  'localhost',
  'local',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'instance-data.ec2.internal',
])

function normalizeHostname(hostname) {
  return String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')   // Node 的 URL.hostname 对 IPv6 带方括号
    .replace(/\.$/, '')        // FQDN 尾点：localhost. 等价 localhost
}

function isLoopbackHost(host) {
  if (!host) return false
  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1') return true
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (/^127\./.test(host)) return true
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
  if (mapped) {
    const hi = parseInt(mapped[1], 16)
    return (hi >> 8) === 0x7f   // 127.0.0.0/8 映射到 IPv6
  }
  // 有的 DNS 解析器会返回点分形式的 IPv4-mapped IPv6（::ffff:127.0.0.1）
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host)
  if (mappedDotted) return /^127\./.test(mappedDotted[1])
  return false
}

/** IPv4 字面量的私网/保留段（URL 解析器已把 2130706433、0x7f000001 之类归一成点分） */
function isPrivateIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  if (a > 255 || b > 255 || Number(m[3]) > 255 || Number(m[4]) > 255) return false
  if (a === 0) return true                        // 0.0.0.0/8（本网络）
  if (a === 10) return true                       // 10/8
  if (a === 127) return true                      // 回环
  if (a === 169 && b === 254) return true         // 链路本地 + 云元数据
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16/12
  if (a === 192 && b === 168) return true         // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64/10
  if (a === 198 && (b === 18 || b === 19)) return true // 基准测试段
  if (a >= 224) return true                       // 组播 / 保留
  return false
}

function isPrivateIPv6(host) {
  if (!host.includes(':')) return false
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
  if (mapped) {
    const hi = parseInt(mapped[1], 16)
    const lo = parseInt(mapped[2], 16)
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
    return isPrivateIPv4(v4)
  }
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host)
  if (mappedDotted) return isPrivateIPv4(mappedDotted[1])
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true   // fc00::/7 唯一本地地址
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true   // fe80::/10 链路本地
  if (host === '::' || host === '::1') return true
  return false
}

function isPrivateHost(host) {
  return isPrivateIPv4(host) || isPrivateIPv6(host)
}

/**
 * 连接层/DNS 结果地址是否为禁止访问的回环/私网/链路本地/保留段地址。
 * `allowLoopback` 仅测试放行回环（本地假服务），私网/链路本地/元数据地址永不放行。
 */
export function isForbiddenRemoteAddress(ip, opts = {}) {
  const host = normalizeHostname(ip)
  if (!host) return true
  const loop = isLoopbackHost(host)
  if (opts && opts.allowLoopback === true && loop) return false
  return loop || isLocalName(host) || isPrivateHost(host)
}

function isLocalName(host) {
  if (LOCAL_NAMES.has(host)) return true
  for (const suffix of LOCAL_SUFFIXES) {
    if (host.endsWith(suffix)) return true
  }
  return false
}

function isMirrorHost(host) {
  return MIRROR_HOSTS.some((m) => host === m || host.endsWith('.' + m))
}

/**
 * 校验一个远端下载地址。**只允许 https 的公网地址**：
 *   - 拒绝 http / file / ftp 等非 https 协议；
 *   - 拒绝回环（127/8、::1、localhost）、私网（10/8、172.16/12、192.168/16）、
 *     链路本地（169.254/16）、IPv6 ULA（fc00::/7）、云元数据地址；
 *   - 拒绝 *.local / *.internal 等本机域名；
 *   - allowMirrorsOnly 时只允许内置镜像站（hf-mirror / modelscope）。
 *
 * @param {string} raw
 * @param {{allowMirrorsOnly?:boolean, allowLoopbackForTest?:boolean}} [opts]
 *   allowLoopbackForTest 仅供测试：放行 http + 回环（本地假下载源），生产禁止使用。
 * @returns {URL}
 */
export function assertSafeRemoteUrl(raw, opts = {}) {
  const text = String(raw == null ? '' : raw).trim()
  if (!text) throw new Error('下载地址为空')
  let u
  try { u = new URL(text) } catch { throw new Error('下载地址不是合法的 URL：' + text.slice(0, 120)) }

  const testLoopback = opts.allowLoopbackForTest === true
  if (u.protocol !== 'https:') {
    const loopbackHttp = testLoopback && u.protocol === 'http:'
    if (!loopbackHttp) throw new Error(`下载地址必须使用 https：${u.protocol || '未知协议'} ${text.slice(0, 120)}`)
  }

  const host = normalizeHostname(u.hostname)
  if (!host) throw new Error('下载地址没有主机名：' + text.slice(0, 120))

  if (isLoopbackHost(host) || isLocalName(host)) {
    if (testLoopback && isLoopbackHost(host)) return u
    throw new Error('拒绝访问回环/本机地址：' + host)
  }
  if (isPrivateHost(host)) throw new Error('拒绝访问内网/链路本地/元数据地址：' + host)
  if (isLocalName(host)) throw new Error('拒绝访问本机域名：' + host)

  if (opts.allowMirrorsOnly === true && !isMirrorHost(host)) {
    throw new Error(`只允许从镜像站下载（${MIRROR_HOSTS.join(' / ')}），拒绝：${host}`)
  }
  return u
}

/**
 * 在 assertSafeRemoteUrl 基础上再做真实 DNS 解析校验（第三轮 F-07）。
 * 主机名是公网名但 A/AAAA 解析到回环/私网/链路本地/保留段时拒绝，防止 localtest.me
 * 这类「公网名字、内网地址」绕过。每一跳重定向都要重新调用本函数。
 *
 * allowLoopbackForTest 仅测试放行：既跳过字面量回环拒绝，也跳过 DNS 解析（本地假服务）。
 * @returns {Promise<URL>}
 */
export async function assertSafeRemoteUrlResolved(raw, opts = {}) {
  const u = assertSafeRemoteUrl(raw, opts)
  if (opts.allowLoopbackForTest === true) return u
  const host = normalizeHostname(u.hostname)
  if (net.isIP(host)) return u // 字面量 IP 已在同步闸门里判过公网/私网
  let addresses
  try {
    const lookupImpl = typeof opts.lookup === 'function' ? opts.lookup : lookup
    addresses = await lookupImpl(host, { all: true, verbatim: true })
  } catch (e) {
    throw new Error('无法解析下载域名 ' + host + '：' + String((e && e.message) || e))
  }
  if (!Array.isArray(addresses) || !addresses.length) throw new Error('下载域名没有可用地址：' + host)
  for (const entry of addresses) {
    const ip = normalizeHostname(entry && entry.address)
    if (!ip) continue
    if (isForbiddenRemoteAddress(ip)) {
      throw new Error('域名 ' + host + ' 解析到内网/回环地址（' + ip + '），已拒绝访问')
    }
  }
  return u
}
