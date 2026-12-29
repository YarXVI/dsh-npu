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
import net from 'node:net'
import { Readable } from 'node:stream'
import { assertSafeRemoteUrlResolved, isForbiddenRemoteAddress, parseIPv6Bytes } from './mirrors.mjs'

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308])
const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization'])
const BODY_REDIRECT_HEADERS = new Set(['content-length', 'content-type'])
/** 模块加载时的原生 fetch：用于区分「测试注入的替身 fetch」与环境自带实现 */
const NATIVE_FETCH = globalThis.fetch

function cloneHeadersMap(rawHeaders) {
  const out = {}
  if (!rawHeaders) return out
  if (typeof rawHeaders.forEach === 'function' && typeof rawHeaders.get === 'function') {
    rawHeaders.forEach((v, k) => { out[k] = v })
  } else if (Array.isArray(rawHeaders)) {
    for (const entry of rawHeaders) {
      if (Array.isArray(entry) && entry.length >= 2) out[String(entry[0])] = String(entry[1])
    }
  } else if (typeof rawHeaders === 'object') {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
      if (v !== undefined) out[k] = v
    }
  }
  return out
}

function stripHeaderKeys(headersObj, lowerNamesSet) {
  for (const k of Object.keys(headersObj)) {
    if (lowerNamesSet.has(k.toLowerCase())) delete headersObj[k]
  }
}

/**
 * 给 http(s).request 用的 lookup：在真正要建连的这一刻解析，并逐地址过禁止段校验。
 * 只要答案中有任何一个回环/私网/链路本地/保留地址就整次拒绝（不挑一个公网地址蒙混过关）。
 */
function guardedLookup(allowLoopback, customLookup) {
  const lookupFn = typeof customLookup === 'function' ? customLookup : dns.lookup
  return function lookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {} }
    const opts = typeof options === 'number' ? { family: options } : { ...(options || {}) }
    const done = (err, addresses) => {
      if (err) { callback(err); return }
      const list = Array.isArray(addresses) ? addresses : (addresses && addresses.address ? [addresses] : [])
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
    }
    if (typeof customLookup === 'function' && customLookup.length < 3) {
      Promise.resolve(customLookup(hostname, { ...opts, all: true }))
        .then((res) => done(null, res), (err) => done(err))
    } else {
      lookupFn(hostname, { ...opts, all: true }, done)
    }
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
      lookup: guardedLookup(allowLoopback, opts.lookup),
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
  let reqInit = { ...init }
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const safe = await assertSafeRemoteUrlResolved(current, opts)
    const res = injected
      ? await injected(safe.href, { ...reqInit, redirect: 'manual' })
      : await nodeFetchWithGuard(safe, reqInit, opts)
    const status = Number(res && res.status)
    if (!REDIRECT_CODES.has(status)) return res
    if (opts.followRedirects === false) return res
    let location = ''
    try { location = String(res.headers && typeof res.headers.get === 'function' ? (res.headers.get('location') || '') : '') } catch { location = '' }
    if (!location) return res
    try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel() } catch { /* 释放连接 */ }
    if (hop === maxRedirects) throw new Error('重定向次数过多（超过 ' + maxRedirects + ' 跳），已拒绝下载：' + safe.href)
    let nextUrl
    try { nextUrl = new URL(location, safe) } catch { throw new Error('下载重定向 Location 不合法：' + location.slice(0, 120)) }
    const nextHeaders = cloneHeadersMap(reqInit.headers)
    let headersChanged = false
    if (nextUrl.origin !== safe.origin) {
      stripHeaderKeys(nextHeaders, SENSITIVE_REDIRECT_HEADERS)
      headersChanged = true
    }
    const curMethod = String(reqInit.method || 'GET').toUpperCase()
    if (status === 303 || ((status === 301 || status === 302) && curMethod === 'POST')) {
      reqInit = { ...reqInit, method: 'GET' }
      delete reqInit.body
      stripHeaderKeys(nextHeaders, BODY_REDIRECT_HEADERS)
      headersChanged = true
    }
    if (headersChanged) reqInit = { ...reqInit, headers: nextHeaders }
    current = nextUrl.href
  }
  throw new Error('重定向次数过多，已拒绝下载：' + String(rawUrl || '').slice(0, 120))
}

const FORBIDDEN_COMPAT_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'instance-data',
])

function parseIpv4MappedV6(ip) {
  const mDot = ip.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/)
  if (mDot) return mDot[1]
  const mHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (mHex) {
    const hi = parseInt(mHex[1], 16)
    const lo = parseInt(mHex[2], 16)
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`
  }
  return ''
}

/**
 * 外部兼容端点（生图/生视频）地址检查：允许本机回环与局域网私网，
 * 但严格拦截未指定地址（0.0.0.0/8、::）、链路本地与云元数据地址（169.254.0.0/16、fe80::/10、fd00:ec2::254 及 IPv4 映射形态）。
 */
export function isForbiddenCompatAddress(rawIp) {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()
  if (!ip) return true
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number)
    if (parts[0] === 0) return true
    if (parts[0] === 169 && parts[1] === 254) return true
    return false
  }
  const b = parseIPv6Bytes(ip)
  if (b) {
    // ::/128
    if (b.every((x) => x === 0)) return true
    // ::ffff:0:0/96 IPv4-mapped
    let isMapped = true
    for (let i = 0; i < 10; i += 1) if (b[i] !== 0) { isMapped = false; break }
    if (isMapped && b[10] === 0xff && b[11] === 0xff) {
      return isForbiddenCompatAddress(`${b[12]}.${b[13]}.${b[14]}.${b[15]}`)
    }
    // fe80::/10 link-local
    if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true
    // fd00:ec2::254 (AWS IPv6 IMDS)
    if (b[0] === 0xfd && b[1] === 0x00 && b[2] === 0x0e && b[3] === 0xc2
      && b[4] === 0 && b[5] === 0 && b[6] === 0 && b[7] === 0
      && b[8] === 0 && b[9] === 0 && b[10] === 0 && b[11] === 0
      && b[12] === 0 && b[13] === 0 && b[14] === 0x02 && b[15] === 0x54) return true
    return false
  }
  return false
}

export function assertSafeCompatUrl(rawUrl, label = '外部兼容服务') {
  let u
  try { u = new URL(String(rawUrl || '').trim()) } catch {
    const e = new Error(`${label}地址不是合法 URL`)
    e.status = 400
    throw e
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    const e = new Error(`${label}仅支持 http/https 协议`)
    e.status = 400
    throw e
  }
  const host = String(u.hostname || '').replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!host || FORBIDDEN_COMPAT_HOSTS.has(host) || isForbiddenCompatAddress(host)) {
    const e = new Error('拒绝访问云元数据或链路本地地址：' + (host || rawUrl))
    e.status = 403
    throw e
  }
  return u
}

async function assertSafeCompatUrlResolved(rawUrl, opts = {}) {
  const u = assertSafeCompatUrl(rawUrl, opts.label || '外部兼容服务')
  const host = String(u.hostname || '').replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (net.isIP(host)) return u
  if (opts.skipDnsLookup === true) return u
  const lookupFn = typeof opts.lookup === 'function'
    ? opts.lookup
    : (h) => dns.promises.lookup(h, { all: true })
  let records = []
  try {
    let res
    if (lookupFn.length >= 3) {
      res = await new Promise((resolve, reject) => {
        lookupFn(host, { all: true }, (err, addresses) => {
          if (err) reject(err)
          else resolve(addresses)
        })
      })
    } else {
      res = await lookupFn(host, { all: true })
    }
    records = Array.isArray(res) ? res : (res && res.address ? [res] : [])
  } catch (err) {
    const e = new Error(`无法解析外部服务域名 ${host}：${(err && err.message) || err}`)
    e.status = 502
    throw e
  }
  for (const entry of records) {
    const ip = String((entry && entry.address) || '')
    if (isForbiddenCompatAddress(ip)) {
      const e = new Error(`域名 ${host} 解析到云元数据或链路本地地址（${ip}），已拒绝访问`)
      e.status = 403
      throw e
    }
  }
  return u
}

function guardedCompatLookup(customLookup) {
  const lookupFn = typeof customLookup === 'function' ? customLookup : dns.lookup
  return function lookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {} }
    const opts = typeof options === 'number' ? { family: options } : { ...(options || {}) }
    const finish = (err, addresses) => {
      if (err) { callback(err); return }
      const list = Array.isArray(addresses) ? addresses : (addresses && addresses.address ? [addresses] : [])
      if (!list.length) { callback(new Error(`无法解析域名 ${hostname}：没有可用地址`)); return }
      for (const entry of list) {
        const ip = String((entry && entry.address) || '')
        if (isForbiddenCompatAddress(ip)) {
          const e = new Error(`域名 ${hostname} 解析到云元数据或链路本地地址（${ip}），已拒绝访问`)
          e.status = 403
          callback(e)
          return
        }
      }
      if (opts.all) { callback(null, list); return }
      callback(null, list[0].address, list[0].family)
    }
    if (typeof customLookup === 'function' && customLookup.length < 3) {
      Promise.resolve().then(() => customLookup(hostname, { ...opts, all: true })).then((res) => finish(null, res), (err) => finish(err))
    } else {
      lookupFn(hostname, { ...opts, all: true }, finish)
    }
  }
}

function nodeFetchCompatWithGuard(url, init = {}, opts = {}) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http
    const method = String(init.method || 'GET').toUpperCase()
    const headers = cloneHeadersMap(init.headers)
    const req = transport.request(url, {
      method,
      headers,
      lookup: guardedCompatLookup(opts.lookup),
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
        else { req.destroy(new Error('safe compat fetch 不支持这种请求体类型')); return }
      }
      req.end()
    } catch (e) {
      try { req.destroy(e) } catch { /* ignore */ }
      reject(e)
    }
  })
}

/**
 * 外部兼容 API（生图/生视频）专用安全 fetch：
 * 逐跳校验云元数据/链路本地/未指定地址，并在跨源重定向时剥离 Authorization 等敏感头。
 */
export async function fetchSafeCompatUrl(rawUrl, init = {}, opts = {}) {
  const injected = typeof opts.fetch === 'function' && opts.fetch !== NATIVE_FETCH
    ? opts.fetch
    : (globalThis.fetch !== NATIVE_FETCH ? globalThis.fetch : null)
  const maxRedirects = Number.isFinite(Number(opts.maxRedirects)) ? Math.max(0, Number(opts.maxRedirects)) : 5
  const skipDnsLookup = !!injected && typeof opts.lookup !== 'function'
  let current = String(rawUrl == null ? '' : rawUrl).trim()
  let reqInit = { ...init }
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const safe = await assertSafeCompatUrlResolved(current, { ...opts, skipDnsLookup })
    const res = injected
      ? await injected(safe.href, { ...reqInit, redirect: 'manual' })
      : await nodeFetchCompatWithGuard(safe, reqInit, opts)
    const status = Number(res && res.status)
    if (!REDIRECT_CODES.has(status)) return res
    if (opts.followRedirects === false) return res
    let location = ''
    try { location = String(res.headers && typeof res.headers.get === 'function' ? (res.headers.get('location') || '') : '') } catch { location = '' }
    if (!location) return res
    try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel() } catch { /* 释放连接 */ }
    if (hop === maxRedirects) {
      const e = new Error('外部兼容服务重定向次数过多（超过 ' + maxRedirects + ' 跳），已拒绝请求')
      e.status = 502
      throw e
    }
    let nextUrl
    try { nextUrl = new URL(location, safe) } catch {
      const e = new Error('外部兼容服务重定向 Location 不合法：' + location.slice(0, 120))
      e.status = 502
      throw e
    }
    const nextHeaders = cloneHeadersMap(reqInit.headers)
    let headersChanged = false
    if (nextUrl.origin !== safe.origin) {
      stripHeaderKeys(nextHeaders, SENSITIVE_REDIRECT_HEADERS)
      headersChanged = true
    }
    const curMethod = String(reqInit.method || 'GET').toUpperCase()
    if (status === 303 || ((status === 301 || status === 302) && curMethod === 'POST')) {
      reqInit = { ...reqInit, method: 'GET' }
      delete reqInit.body
      stripHeaderKeys(nextHeaders, BODY_REDIRECT_HEADERS)
      headersChanged = true
    }
    if (headersChanged) reqInit = { ...reqInit, headers: nextHeaders }
    current = nextUrl.href
  }
  const e = new Error('外部兼容服务重定向次数过多，已拒绝请求')
  e.status = 502
  throw e
}

export default fetchSafeUrl
