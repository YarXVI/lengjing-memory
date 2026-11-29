/**
 * dedupe.js — 检索时语义去重（Retrieval-Time Semantic Deduplication）。
 *
 * 业界依据（HeyNEO 2026 实践报告，实测 token 少 30–50% 且答案更好）：
 *   "top-K chunks from a typical document corpus are not diverse, they cluster around
 *    the same few paragraphs. The LLM sees the same information three times, compressed
 *    differently. It doesn't get three times as much signal; it gets one signal buried in noise."
 *
 * 五步流水线（来自该报告）：
 *   1. 检索 top-K
 *   2. 本地 embed（我们库里每条已有 bge-small 向量，零额外成本）
 *   3. 两两算余弦相似度
 *   4. 贪心过滤：按相关性排序遍历，与已保留的任一条相似度超阈值就丢
 *   5. 只把多样的一组给 LLM
 *
 * **和 blockClean 的区别（重要，别搞混）**：
 *   · blockClean 删的是「与 query 无关」的行（词面重合度判据）→ 实测 +2，无法判断
 *   · 本模块删的是「彼此重复」的行（向量余弦判据）→ **已抽测**（116 题）
 *   两者判据正交，可能叠加。
 *
 * 抽测结果（2026-11-19，reorder + 去重 vs reorder）：
 *   required 满足率 0.6972 → 0.6990（+0.18pt）
 *   编造题数 23 → 20（单看去重贡献 −3）
 * 配合 LongContextReorder 一起开时才拿到完整的 points +2.77pt / 编造 −6。
 * v3.25 起由 index.js 默认开启（无向量时自动退化，不会误删）。
 *
 * 阈值语义（原文）：
 *   0.95 = 只去近重复；0.70 = 同主题的都去。
 *   我们默认 0.92（偏保守：去近重复，保留同主题不同事实的）。
 */

import { cosine } from './embed.js'

export const DEDUPE_DEFAULTS = Object.freeze({
  /**
   * 相似度阈值：两条余弦 > 此值视为重复，丢后者。
   *
   * **实测校准（2026-11-19）**：用 M01 真实库 48 条候选算两两余弦，
   *   max = 0.768，p1 = 0.692，p5 = 0.614，p50 = 0.482。
   * bge-small-zh-v1.5 的分数分布整体偏低（日常不相关约 0.4-0.5），
   * 业界说的「0.95 只去近重复 / 0.70 同主题都去」是**别的 embedding 模型**的语义。
   *
   * 真实检索候选（不是库前 48 条）的实测最大相似度约 0.735（同题两条讲豆腐砂的）。
   * 所以校准到 **0.75** —— 只去「真正近重复」的，不碰「同主题但不同事实」的。
   * 太保守（0.85+）会一条都不丢，等于没开；太激进（0.60）会把「相关但不同」的也丢掉。
   */
  threshold: 0.75,
  /** 最多保留几条（0 = 不限）。 */
  maxKeep: 0,
  /** 是否只对「有向量」的条目生效（无向量的跳过比较，直接保留）。 */
  requireVector: false,
})

/** 取条目的向量（兼容 meta.embedding 与 item.vector 两种存放）。 */
function vectorOf(item) {
  if (!item) return null
  const v = item?.meta?.embedding ?? item?.vector ?? null
  return Array.isArray(v) && v.length > 0 ? v : null
}

/**
 * 语义去重：按给定顺序（应为相关性降序）遍历，与已保留的任一条相似度超阈值就丢。
 *
 * @param {Array<object>} items  候选条目（顺序应已是相关性降序）
 * @param {object} [options]
 * @param {number} [options.threshold=0.92]
 * @param {number} [options.maxKeep=0]
 * @param {boolean} [options.requireVector=false]
 * @returns {{ kept: Array<object>, dropped: Array<object>, stats: object }}
 */
export function dedupeBySemantic(items, options = {}) {
  const list = Array.isArray(items) ? items.filter((x) => x && x.id) : []
  if (list.length <= 1) return { kept: list, dropped: [], stats: { in: list.length, out: list.length, dropped: 0 } }
  const threshold = Number.isFinite(options.threshold) ? options.threshold : DEDUPE_DEFAULTS.threshold
  const maxKeep = Number.isFinite(options.maxKeep) && options.maxKeep > 0 ? Math.floor(options.maxKeep) : 0
  const requireVector = options.requireVector === true
  // 阈值有效范围：太小的阈值会把不相关的都当成重复，太大会完全不去重
  const th = Math.min(0.999, Math.max(0.5, threshold))

  const kept = []
  const dropped = []
  const keptVecs = []
  for (const item of list) {
    if (maxKeep > 0 && kept.length >= maxKeep) break
    const v = vectorOf(item)
    if (!v) {
      // 无向量：requireVector=false 时直接保留（不能拿没向量的条目做比较）
      if (requireVector) { dropped.push(item); continue }
      kept.push(item)
      continue
    }
    let dup = false
    for (const kv of keptVecs) {
      if (cosine(v, kv) > th) { dup = true; break }
    }
    if (dup) { dropped.push(item); continue }
    kept.push(item)
    keptVecs.push(v)
  }
  return {
    kept,
    dropped,
    stats: { in: list.length, out: kept.length, dropped: dropped.length, threshold: th },
  }
}

export default { dedupeBySemantic, DEDUPE_DEFAULTS }