/**
 * 面板请求策略 —— 宿主 webServer 不提供任何来源策略（见 dsh-host-webserver README：
 * “不提供服务器级认证或来源策略”），所以同源 / CSRF / DNS rebinding 防线必须由
 * 面板路由自己实现。本模块只做纯 HTTP 头判定，不触碰业务、无第三方依赖。
 *
 * 规则顺序（与 _npu-audit/fix-design.md §1 一致）：
 *   1. Host       必须匹配 getOrigin() 的 authority；或回环地址 + 相同端口。缺失 Host 只允许
 *                 非浏览器请求放行（真实 Node webServer 的请求一定带 Host；单测桩可能没有）。
 *   2. Origin     存在时必须与 getOrigin() 同源（回环别名 localhost/127.0.0.1/[::1] 视为同源）。
 *   3. Sec-Fetch-Site 存在时只允许 same-origin / none。
 *   4. 写方法      要求 content-type: application/json（浏览器请求即使空 body 也要求）。
 *   5. CSRF        isPanel 且浏览器请求的写请求，必须带 x-dsh-npu-csrf === csrfToken；
 *                  无 Origin / Sec-Fetch-* 的本机脚本（curl）不强制。
 *   6. confirm     confirmRoutes 命中的面板写请求必须带 body.confirm === true，否则 428。
 *   7. body.__invalid 交由 panel-api 转 400，本模块不处理。
 *
 * 兼容性说明：非浏览器请求（无 Origin 且无 Sec-Fetch-*）允许缺少 Host / content-type。
 * 这类调用没有“浏览器自动附带凭据”的 CSRF 面；而浏览器发起的跨站请求一定带
 * Origin 或 Sec-Fetch-Site，因此不会借此绕过 4/5 两条规则。
 */
import crypto from 'node:crypto'

/** 面板下发、写请求回传的 CSRF 头（进程级随机 token） */
export const CSRF_HEADER = 'x-dsh-npu-csrf'
/** 面板乐观并发用的基线版本头（本模块只导出常量，校验在 index.js 的 saveConfig 里） */
export const REV_HEADER = 'x-dsh-npu-base-rev'

/** 面板 JSON 响应统一安全头（不依赖策略实例，便于 sendJson 直接合并） */
export const SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
})

const WRITE_METHODS = Object.freeze(['POST', 'PUT', 'PATCH', 'DELETE'])
const WRITE_SET = new Set(WRITE_METHODS)

/** 大小写不敏感地读一个请求头（Node 已小写化，测试桩未必） */
function header(headers, name) {
  if (!headers || typeof headers !== 'object') return ''
  const direct = headers[name]
  if (direct != null) return Array.isArray(direct) ? String(direct[0] ?? '') : String(direct)
  const lower = String(name).toLowerCase()
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() !== lower) continue
    const v = headers[k]
    return Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '')
  }
  return ''
}

function stripBrackets(hostname) {
  return String(hostname || '').replace(/^\[/, '').replace(/\]$/, '').toLowerCase()
}

/** 回环主机名（127.x / ::1 / localhost） */
export function isLoopbackHostname(hostname) {
  const h = stripBrackets(hostname)
  return h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1' ||
    /^127(?:\.\d{1,3}){3}$/.test(h)
}

/** 把 "127.0.0.1:53696" / "http://a:1" / "[::1]:80" 解析成 {protocol, hostname, port} */
export function parseAuthority(raw, defaultProtocol = 'http:') {
  const s = String(raw == null ? '' : raw).trim()
  if (!s) return null
  try {
    const u = new URL(s.includes('://') ? s : `${defaultProtocol}//${s}`)
    if (!u.hostname) return null
    const protocol = u.protocol
    const port = u.port || (protocol === 'https:' ? '443' : protocol === 'http:' ? '80' : '')
    return { protocol, hostname: stripBrackets(u.hostname), port }
  } catch { return null }
}

function sameHostname(a, b) {
  if (!a || !b) return false
  if (a === b) return true
  return isLoopbackHostname(a) && isLoopbackHostname(b)
}

function sameAuthority(a, b) {
  return !!a && !!b && a.port === b.port && sameHostname(a.hostname, b.hostname)
}

function sameOrigin(a, b) {
  return !!a && !!b && a.protocol === b.protocol && sameAuthority(a, b)
}

function safeTokenEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  if (ba.length !== bb.length || ba.length === 0) return false
  return crypto.timingSafeEqual(ba, bb)
}

function normalizeSuffix(suffix) {
  return String(suffix == null ? '' : suffix).replace(/^\/+/, '').replace(/\/+$/, '')
}

/**
 * @param {object} [opts]
 * @param {() => string} [opts.getOrigin]  面板对外 origin，如 `http://127.0.0.1:53696`
 * @param {() => string} [opts.getToken]   预留：host/token 模式下读取令牌（本模块不消费）
 * @param {() => string} [opts.getRevision] 预留：供 index.js 的 baseRev 使用
 * @param {(line:string)=>void} [opts.log] 拒绝日志（可选，做不做限流由调用方决定）
 * @param {string[]} [opts.confirmRoutes]  需要 body.confirm === true 的 suffix 列表
 * @param {boolean} [opts.allowNoOrigin=true] false 时连无 Origin 的非浏览器请求也拒绝
 */
export function createRequestPolicy(opts = {}) {
  const getOrigin = typeof opts.getOrigin === 'function' ? opts.getOrigin : () => ''
  const getToken = typeof opts.getToken === 'function' ? opts.getToken : () => ''
  const getRevision = typeof opts.getRevision === 'function' ? opts.getRevision : () => ''
  const log = typeof opts.log === 'function' ? opts.log : null
  const allowNoOrigin = opts.allowNoOrigin !== false
  const confirmRoutes = new Set(
    (Array.isArray(opts.confirmRoutes) ? opts.confirmRoutes : [])
      .map(normalizeSuffix)
      .filter(Boolean),
  )
  /** 进程级随机 CSRF token（32 hex），面板 GET state 下发 */
  const csrfToken = crypto.randomBytes(16).toString('hex')

  function expectedOrigin() {
    try {
      const raw = getOrigin()
      if (!raw) return null
      const parsed = parseAuthority(raw)
      return parsed && parsed.hostname ? parsed : null
    } catch { return null }
  }

  function fail(rule, status, message) {
    if (log) {
      try { log(`[panel-policy] ${status} ${rule}: ${message}`) } catch { /* ignore */ }
    }
    return { ok: false, rule, status, message }
  }

  /**
   * @param {object} req node http req（或带 {method, headers} 的桩）
   * @param {object} ctx {suffix?:string, method?:string, isPanel?:boolean, body?:object}
   *   传了 `body` 键（哪怕是 null）才执行 confirm 判定，便于 handler 先做无 body 的预检。
   */
  function check(req, ctx = {}) {
    const headers = (req && req.headers) || {}
    const method = String(ctx.method || (req && req.method) || 'GET').toUpperCase()
    const isWrite = WRITE_SET.has(method)
    const isPanel = ctx.isPanel !== false
    const suffix = normalizeSuffix(ctx.suffix)

    const originHeader = header(headers, 'origin').trim()
    const secFetchSite = header(headers, 'sec-fetch-site').trim().toLowerCase()
    const browserSignaled = !!originHeader || !!secFetchSite ||
      !!header(headers, 'sec-fetch-mode') || !!header(headers, 'sec-fetch-dest')
    const expected = expectedOrigin()

    // 1) Host：DNS rebinding 的最后一道闸；真实 webServer 请求一定有 Host。
    const hostRaw = header(headers, 'host').trim()
    if (!hostRaw) {
      if (browserSignaled) return fail('host', 403, '请求缺少 Host 头，拒绝服务')
    } else {
      if (hostRaw.includes('://') || /[/?#@\s\\]/.test(hostRaw)) return fail('host', 403, 'Host 头不合法')
      const host = parseAuthority(hostRaw)
      if (!host) return fail('host', 403, 'Host 头不合法')
      if (expected) {
        if (!sameAuthority(host, expected)) return fail('host', 403, 'Host 与面板地址不一致')
      } else if (!isLoopbackHostname(host.hostname)) {
        return fail('host', 403, '面板地址未知时只信任回环 Host')
      }
    }

    // 2) Origin：跨站写的第一道闸（浏览器对跨站 POST 一定带 Origin）。
    if (originHeader) {
      if (!expected) return fail('origin', 403, '面板地址尚未就绪，拒绝带 Origin 的请求')
      const origin = parseAuthority(originHeader)
      if (!origin) return fail('origin', 403, 'Origin 头不合法')
      if (!sameOrigin(origin, expected)) return fail('origin', 403, '跨站 Origin 被拒绝')
    } else if (!allowNoOrigin) {
      return fail('origin', 403, '缺少 Origin 头')
    }

    // 3) Sec-Fetch-Site：现代浏览器的跨站信号。
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return fail('sec-fetch-site', 403, `Sec-Fetch-Site=${secFetchSite} 被拒绝`)
    }

    // 4) 写方法必须 application/json，挡掉纯 HTML 表单（urlencoded）的 CSRF。
    if (isWrite) {
      const media = header(headers, 'content-type').split(';')[0].trim().toLowerCase()
      if (!media) {
        if (browserSignaled) return fail('content-type', 415, '写请求必须使用 application/json')
      } else if (media !== 'application/json') {
        return fail('content-type', 415, '写请求必须使用 application/json')
      }
    }

    // 5) CSRF：浏览器写的第二道闸；curl 等本机脚本（无 Origin/Sec-Fetch）不强制。
    if (isWrite && isPanel && browserSignaled) {
      const got = header(headers, CSRF_HEADER)
      if (!safeTokenEqual(got, csrfToken)) return fail('csrf', 403, 'CSRF token 缺失或不匹配')
    }

    // 6) 破坏性端点二次确认；body.__invalid 留给 panel-api 转 400。
    if (isWrite && isPanel && confirmRoutes.size > 0 &&
        Object.prototype.hasOwnProperty.call(ctx, 'body') && confirmRoutes.has(suffix)) {
      const body = ctx.body
      if (body && body.__invalid) return { ok: true }
      if (!body || body.confirm !== true) {
        return fail('confirm', 428, '该操作需要显式确认（body.confirm === true）')
      }
    }

    return { ok: true }
  }

  /** 安全响应头（nosniff / frame-deny / referrer-policy / no-store） */
  function applyHeaders(res) {
    if (!res || typeof res.setHeader !== 'function') return SECURITY_HEADERS
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      try { res.setHeader(name, value) } catch { /* 头已发或桩对象不支持 */ }
    }
    return SECURITY_HEADERS
  }

  return {
    csrfToken,
    check,
    applyHeaders,
    getToken,
    getRevision,
    confirmRoutes: [...confirmRoutes],
    securityHeaders: SECURITY_HEADERS,
    allowNoOrigin,
  }
}

export { WRITE_METHODS as WRITE_METHOD_NAMES }
