/**
 * retrieval-cache.js — 检索结果缓存（v0.9.0 P4）。
 *
 * 为什么需要：缓存命中时链路从 ~630ms 降到 ~35ms（跳过召回/精排/截断）。
 * 评测里每题 query 唯一，命中率≈0，**所以评测分数不受影响** ——
 * 它的价值在真实使用（同一句话反复问、页面刷新、重试）。
 *
 * 为什么 key 必须含 identity：
 *   若只按 query 缓存，A 用户的检索结果会被 B 用户命中 —— 这是**跨用户泄露通道**。
 *   评测是单用户看看不出问题，但这是设计红线，不能留。
 *
 * LRU 淘汰 + TTL 双保险：TTL 保证陈旧数据不会长期存在，LRU 保证内存有界。
 */

/** 默认参数。 */
export const CACHE_DEFAULTS = Object.freeze({
  maxEntries: 1000,
  ttlMs: 10 * 60 * 1000,
})

/**
 * 创建检索缓存。
 *
 * @param {{ maxEntries?: number, ttlMs?: number, now?: () => number }} [options]
 */
export function createRetrievalCache(options = {}) {
  const maxEntries = Number.isFinite(options.maxEntries) && options.maxEntries > 0
    ? Math.floor(options.maxEntries)
    : CACHE_DEFAULTS.maxEntries
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0
    ? Math.floor(options.ttlMs)
    : CACHE_DEFAULTS.ttlMs
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  /** @type {Map<string, { at: number, value: any }>} */
  const store = new Map()
  let hits = 0
  let misses = 0

  /**
   * 构造缓存 key。
   *
   * identity 为空时退回 'anonymous' —— **不同 anonymous 请求之间仍会互相命中**，
   * 所以真实部署必须传 owner 标识（如 sessionId 或 userId）。
   * 插件里传的是 sessionId：同一会话内复用安全，跨会话不共享。
   */
  const keyOf = (query, identity) => {
    const q = String(query || '').trim().replace(/\s+/gu, ' ')
    const who = String(identity || '').trim() || 'anonymous'
    return who + '\u0000' + q
  }

  /** 取缓存；过期或不存在返回 undefined（并把过期项删掉）。 */
  const get = (query, identity) => {
    const k = keyOf(query, identity)
    const entry = store.get(k)
    if (!entry) { misses += 1; return undefined }
    if (now() - entry.at > ttlMs) {
      store.delete(k)
      misses += 1
      return undefined
    }
    // LRU：命中后移到队尾
    store.delete(k)
    store.set(k, entry)
    hits += 1
    return entry.value
  }

  /** 写缓存；超容量时淘汰最旧的（Map 迭代序 = 插入序，命中会搬到队尾）。 */
  const set = (query, identity, value) => {
    const k = keyOf(query, identity)
    store.delete(k)
    store.set(k, { at: now(), value })
    while (store.size > maxEntries) {
      const oldest = store.keys().next()
      if (oldest.done) break
      store.delete(oldest.value)
    }
  }

  /** 任何写入都应让**该身份的**缓存失效（否则会返回陈旧检索结果）。 */
  const invalidate = (identity) => {
    // 先记条数再清空：store.clear() 之后 store.size 恒为 0，后读会永远返回 0
    if (!identity) { const removed = store.size; store.clear(); return removed }
    const who = String(identity).trim() || 'anonymous'
    const prefix = who + '\u0000'
    let removed = 0
    for (const k of [...store.keys()]) {
      if (k.startsWith(prefix)) { store.delete(k); removed += 1 }
    }
    return removed
  }

  return {
    get,
    set,
    invalidate,
    keyOf,
    size: () => store.size,
    stats: () => ({ hits, misses, size: store.size, maxEntries, ttlMs }),
    resetStats: () => { hits = 0; misses = 0 },
  }
}

export default { createRetrievalCache, CACHE_DEFAULTS }
