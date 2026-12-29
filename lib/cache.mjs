/**
 * 带失效与「单飞」的 TTL 缓存（1.6.0 性能修复）。
 *
 * 背景：面板每 3 秒轮询 `GET /state`，而 state 里两处重活（`detectHardware()` 一次 PowerShell
 * 约 0.4–4.7s、`flm.exe list` 约 75–90ms + mods 扫盘）每次都要重跑。热路径上必须复用。
 *
 * 语义（面板「刚下载/刚删除模型后第一次 state 必须已反映」依赖以下两条）：
 *   - `invalidate()` 立刻作废旧值，并**丢弃**当时仍在飞的结果：之后第一次 `get()` 一定重新加载；
 *   - 未被失效时，并发调用共享同一个在飞 Promise（3 秒轮询 + 面板手动刷新不会叠加 spawn）。
 *
 * ## 1.9.56：stale-while-revalidate
 *
 * 面板每 3 秒轮询一次，但 `detectHardware()` 一次要 **3.5 秒**（Windows 上一条
 * 很重的 CIM + PnP + 注册表 PowerShell 脚本）。于是出现这个体验问题：
 *
 *   用户点开插件 → `GET state` 同步等 3.5–4 秒 → 才看到面板。
 *
 * 即使有 TTL 缓存也没用，因为**任何一次 `invalidate()` 都会把值扔掉**，
 * 下一次读取必须重新阻塞。而 `invalidateRuntimeCache()` 在 index.js 里有 16 处调用点
 * （保存配置、装/删模型、装/删运行时、重新探测…），几乎每次操作后都会重新阻塞。
 *
 * 现在给 `get()` 加 `swr` 选项：
 *   - **有旧值**（哪怕已过期）→ 立刻返回旧值，同时**后台**重新加载；
 *     下一次轮询（≤3 秒后）自然拿到新值。
 *   - **没有旧值**（进程刚启动）→ 才同步等待。
 *
 * 这样热路径上永远不阻塞，而冷启动仍保持「必须等到真实数据」的语义。
 * 显式要真实值的调用方（用户点「重新探测」）传 `force: true` 即可绕过 SWR。
 *
 * @template T
 * @param {(ctx:{force:boolean}) => Promise<T>|T} loader 真正的加载函数
 * @param {{ttlMs?: number, now?: () => number, label?: string}} [opts] ttlMs=0 表示每次都重新加载
 */
export function createCached(loader, opts = {}) {
  if (typeof loader !== 'function') throw new TypeError('createCached: loader 必须是函数')
  const ttlMs = Number(opts.ttlMs) >= 0 ? Number(opts.ttlMs) : 30000
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const label = String(opts.label || '')
  let value
  let at = 0
  let filled = false
  let generation = 0
  let inflight = null
  let inflightGen = -1
  let inflightForce = false
  let loads = 0

  const isFresh = () => filled && ttlMs > 0 && now() - at < ttlMs

  /**
   * @param {{force?: boolean, swr?: boolean}|boolean} [o]
   * @returns {Promise<T>}
   */
  function get(o = {}) {
    const force = o === true || !!(o && o.force === true)
    const swr = !!(o && o.swr === true)
    if (!force && isFresh()) return Promise.resolve(value)

    /**
     * SWR：有旧值就直接返回它，重新加载丢到后台。
     *
     * 注意顺序 —— 必须在 `isFresh()` 之后判：新鲜时连后台刷新都不用起。
     * 后台失败**吞掉**（旧值仍可用，下一次轮询还会再试），否则会冒出
     * 未处理的 rejection 把进程日志刷满。
     */
    if (swr && filled && !force) {
      refreshInBackground()
      return Promise.resolve(value)
    }

    // 同一代（中间没有 invalidate）的在飞请求可以直接复用，避免轮询叠加；
    // 但 force:true 不能复用 force:false 的普通后台请求。
    if (inflight && inflightGen === generation && (!force || inflightForce)) return inflight
    const gen = generation
    loads += 1
    const pending = Promise.resolve()
      .then(() => loader({ force }))
      .then((next) => {
        // 失效过的结果不再落缓存：调用方拿到的是它自己那次请求的值，但下一次调用会重新加载
        if (gen === generation) {
          value = next
          at = now()
          filled = true
        }
        return next
      })
      .finally(() => {
        if (inflight === pending) {
          inflight = null
          inflightForce = false
        }
      })
    inflight = pending
    inflightGen = gen
    inflightForce = force
    return pending
  }

  /**
   * 后台重新加载（SWR 用）。同一时刻只跑一个，避免 3 秒轮询叠出多个 PowerShell。
   * @returns {Promise<void>}
   */
  function refreshInBackground() {
    if (inflight && inflightGen === generation) {
      inflight.then(() => {}, () => {})
      return
    }
    const gen = generation
    loads += 1
    const raw = Promise.resolve()
      .then(() => loader({ force: false }))
      .then((next) => {
        if (gen === generation) {
          value = next
          at = now()
          filled = true
        }
        return next
      })
    /**
     * 第五轮 R5-CONFIG-03：inflight 必须是「真实结果值 / 真实异常」的 loader Promise。
     * 旧实现把挂了 `.catch(()=>{})` 且 `.then` 无 return 的派生链（永远 resolve undefined）
     * 放进 inflight，随后普通 get() / get({force:true}) 复用它会拿到 undefined 或吞掉错误。
     * 后台发起者自己挂一个吞错观察者即可避免无人加入时的 unhandledRejection（旧值仍可用）；
     * 其它后来加入的调用方等的是 raw，会拿到新值或 loader 的真实 rejection。
     */
    raw.then(() => {}, () => {})
    raw.then(
      () => { if (inflight === raw) { inflight = null; inflightForce = false } },
      () => { if (inflight === raw) { inflight = null; inflightForce = false } },
    )
    inflight = raw
    inflightGen = gen
    inflightForce = false
  }

  /** 作废缓存：清值、清时间戳、丢弃在飞请求（下一次 get 必然重新加载） */
  function invalidate() {
    generation += 1
    inflight = null
    inflightGen = -1
    inflightForce = false
    filled = false
    value = undefined
    at = 0
  }

  /**
   * 1.9.56：**标记过期但保留旧值**（与 `invalidate()` 的区别）。
   *
   * `invalidate()` 是「这个值不可信了，扔掉」——适合配置变了、必须重新算的场景。
   * `stale()` 是「这个值可能旧了，但先给用户看着，后台重算」——适合面板轮询。
   *
   * 两者并存的理由：显式刷新（用户点「重新探测」）需要保证拿到真实新值；
   * 而被动轮询只需要「尽快有东西显示」。混用会把前者变慢、后者变不安全。
   */
  function stale() {
    generation += 1
    inflight = null
    inflightGen = -1
    inflightForce = false
    at = 0
    if (filled) refreshInBackground()
  }

  return {
    get,
    invalidate,
    stale,
    isFresh,
    peek: () => (filled ? value : undefined),
    cachedAt: () => at,
    generation: () => generation,
    loads: () => loads,
    ttlMs,
    label,
  }
}
