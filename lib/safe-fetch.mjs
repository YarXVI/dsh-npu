/**
 * safe-fetch.mjs —— 所有“用户可控/外部重定向”下载共用的安全 fetch。
 *
 * 安全约束：
 *   1. redirect:'manual'，逐跳解析 Location 并重新过闸门，绝不把跳转交给 fetch 自动跟随；
 *   2. 每一跳都做“主机字面量 + DNS 解析结果”双重私网/回环检查；
 *   3. 最多 10 跳；超出/无 Location 明确报错，不无限重定向；
 *   4. 第四轮 R4-UPDATE-02：安全闸门的查询与真正建连不能是两次互不相干的 DNS 解析。
 *      默认实现改为 node:http(s).request + 受控 lookup：解析结果必须全部是公网地址，
 *      且真正建连复用这一次解析得到的地址；任意一跳解析到回环/私网/链路本地/元数据地址即拒绝。
 *      只校验一次的 DNS 预检会被 TTL=0 的 DNS 重绑定绕过（闸门看公网，连接看回环）。
 */
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import { Readable } from 'node:stream'
import { assertSafeRemoteUrlResolved, isForbiddenRemoteAddress } from './mirrors.mjs'

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308])
/** 模块加载时的原生 fetch：用于区分「测试注入的替身 fetch」与环境自带实现 */
const NATIVE_FETCH = globalThis.fetch

/**
 * 给 http(s).request 用的 lookup：在真正要建连的这一刻解析，并逐地址过禁止段校验。
 * 只要答案中有任何一个回环/私网/链路本地/保留地址就整次拒绝（不挑一个公网地址蒙混过关）。
 */
function guardedLookup(allowLoopback) {
  return function lookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {} }
    const opts = typeof options === 'number' ? { family: options } : { ...(options || {}) }
    // 始终 all:true 拿全量答案；返回的也是这份已校验的地址，Node 不会再重新解析一次
    dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) { callback(err); return }
      const list = Array.isArray(addresses) ? addresses : []
      if (!list.length) { callback(new Error(`无法解析下载域名 ${hostname}：没有可用地址`)); return }
      for (const entry of list) {
        const ip = String((entry && entry.address) || '')
        if (isForbiddenRemoteAddress(ip, { allowLoopback })) {
          callback(new Error(`域名 ${hostname} 解析到内网/回环地址（${ip}），已拒绝访问`))
          return
        }
      }
      if (opts.all) { callback(null, list); return }
      callback(null, list[0].address, list[0].family)
    })
  }
}

function toWebHeaders(raw) {
  const headers = new Headers()
  for (const [k, v] of Object.entries(raw || {})) {
    if (v == null) continue
    if (Array.isArray(v)) {
      for (const item of v) { try { headers.append(k, String(item)) } catch { /* 非法头名忽略 */ } }
    } else {
      try { headers.append(k, String(v)) } catch { /* 非法头名忽略 */ }
    }
  }
  return headers
}

/** 用 node:http(s) 发一次请求：lookup 受控，返回标准 Response（body 为 IncomingMessage 的 Web 流） */
function nodeFetchWithGuard(url, init = {}, opts = {}) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http
    const method = String(init.method || 'GET').toUpperCase()
    const allowLoopback = opts.allowLoopbackForTest === true
    const headers = {}
    if (init.headers && typeof init.headers.forEach === 'function' && typeof init.headers.get === 'function') {
      init.headers.forEach((v, k) => { headers[k] = v })
    } else if (init.headers) {
      Object.assign(headers, init.headers)
    }
    const req = transport.request(url, {
      method,
      headers,
      lookup: guardedLookup(allowLoopback),
      signal: init.signal,
    }, (res) => {
      const status = Number(res.statusCode) || 200
      const responseHeaders = toWebHeaders(res.headers)
      const noBody = method === 'HEAD' || status === 204 || status === 205 || status === 304
      if (noBody) {
        try { res.resume() } catch { /* ignore */ }
        resolve(new Response(null, { status, statusText: res.statusMessage || '', headers: responseHeaders }))
        return
      }
      try {
        const body = Readable.toWeb(res)
        resolve(new Response(body, { status, statusText: res.statusMessage || '', headers: responseHeaders }))
      } catch (e) {
        try { res.destroy() } catch { /* ignore */ }
        reject(e)
      }
    })
    req.on('error', reject)
    try {
      const body = init.body
      if (body != null) {
        if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) req.write(body)
        else { req.destroy(new Error('safe fetch 不支持这种请求体类型')); return }
      }
      req.end()
    } catch (e) {
      try { req.destroy(e) } catch { /* ignore */ }
      reject(e)
    }
  })
}

/**
 * @param {string} rawUrl
 * @param {RequestInit} [init]
 * @param {{allowLoopbackForTest?:boolean, allowMirrorsOnly?:boolean, maxRedirects?:number, fetch?:Function, lookup?:Function}} [opts]
 * @returns {Promise<Response>}
 */
export async function fetchSafeUrl(rawUrl, init = {}, opts = {}) {
  // 测试注入的 `opts.fetch` 或运行期被替换的 globalThis.fetch 仍可拦截（注入替身由测试方负责行为）；
  // 生产/原生 fetch 路径一律走带受控 lookup 的 nodeFetchWithGuard。
  const injected = typeof opts.fetch === 'function' && opts.fetch !== NATIVE_FETCH
    ? opts.fetch
    : (globalThis.fetch !== NATIVE_FETCH ? globalThis.fetch : null)
  const maxRedirects = Number.isFinite(Number(opts.maxRedirects)) ? Math.max(0, Number(opts.maxRedirects)) : 10
  let current = String(rawUrl == null ? '' : rawUrl).trim()
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const safe = await assertSafeRemoteUrlResolved(current, opts)
    const res = injected
      ? await injected(safe.href, { ...init, redirect: 'manual' })
      : await nodeFetchWithGuard(safe, init, opts)
    const status = Number(res && res.status)
    if (!REDIRECT_CODES.has(status)) return res
    let location = ''
    try { location = String(res.headers && typeof res.headers.get === 'function' ? (res.headers.get('location') || '') : '') } catch { location = '' }
    if (!location) return res
    try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel() } catch { /* 释放连接 */ }
    if (hop === maxRedirects) throw new Error('重定向次数过多（超过 ' + maxRedirects + ' 跳），已拒绝下载：' + safe.href)
    let next
    try { next = new URL(location, safe).href } catch { throw new Error('下载重定向 Location 不合法：' + location.slice(0, 120)) }
    current = next
  }
  throw new Error('重定向次数过多，已拒绝下载：' + String(rawUrl || '').slice(0, 120))
}

export default fetchSafeUrl
