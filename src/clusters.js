/**
 * clusters.js — 事件簇（改进 2a：影子簇，只读聚合，不落盘）。
 *
 * 为什么需要：诊断显示「问题的粒度是事件，存储的粒度是句子」。
 * 实测：失败题的证据覆盖率中位 0.75（碎片都在库），但「分散的线索」只有 58.9%、
 * 「约定和欠账」60.0% —— 答案散在 5 条碎片里，任何一条单看都不相关。
 * top-k 是逐条独立打分的，没有「合力」机制。
 *
 * 硬约束：不落盘、不改 store、不用模型、不硬过滤（只改顺序与呈现）。
 *
 * ── 聚类键的选型（第一版用错了，这是实测纠正后的版本）──────────────────
 * 第一版用「共享实体 + 时间邻近 + crossTypeSimilarity」，在真实库上**簇数为 0**：
 *   entities 覆盖 46.8% 但真实体只有 24.7%，factKey 覆盖 0.1%，
 *   且抽出来的「实体」是「闻袋子」「工位上啃泡面」这类短语，不是主体。
 * 两两 similarity 的分位是 p50=0、p99=0.03 —— 这条路径在现有数据上根本走不通。
 *
 * 改用实测有区分度的三个信号：
 *   · 会话连续性（source.ref 相同）—— 3021 个会话，最大 52 条
 *   · 时间邻近 —— 同会话相邻条目 87.8% 间隔 ≤30 分钟
 *   · 语义连续（cosine）—— 同会话相邻 p50=0.563，随机跨会话 p50=0.465（有区分但重叠）
 * 三者**同时**满足才算同簇：单靠 cosine 会把 59.7% 的跨会话对也放进来。
 */

import { cosine } from "./embed.js";

const MINUTE_MS = 60000;
const DAY_MS = 86400000;

/** 取条目向量（没有就返回 null）。 */
function vectorOf(item) {
  const emb = item?.meta?.embedding;
  return Array.isArray(emb) && emb.length > 0 ? emb : null;
}

/** 会话标识：优先 source.ref，退化到「无会话」。 */
function sessionOf(item) {
  const ref = item?.source && typeof item.source.ref === "string" ? item.source.ref : "";
  return ref || "";
}

/**
 * 把一个条目序列（已按检索分/时间排好）聚成事件簇。
 *
 * 判据（与门）：
 *   ① 同一会话（source.ref 相同；任一方没有会话标识时，退化为「必须时间邻近 ≤ maxGapMinutes」）
 *   ② createdAt 间隔 ≤ maxGapMinutes（默认 90 分钟）
 *   ③ cosine(代表, 条目) ≥ minCosine（默认 0.45）—— 向量缺失时跳过这条，不让缺向量条目聚不起来
 *
 * 为什么用 90 分钟而不是清单建议的 7 天：实测同会话相邻间隔 p90=233 分钟、
 * 87.8% 在 30 分钟内。7 天会把整周的不同事混成一簇。
 *
 * @param {object[]} items
 * @param {{ maxGapMinutes?: number, minCosine?: number, maxClusterSize?: number, requireSameSession?: boolean }} [options]
 * @returns {{ clusters: Array<{rep: object, members: object[], score: number, startAt: number, endAt: number}>, singles: object[] }}
 */
export function clusterItems(items, options = {}) {
  const maxGapMinutes = Number.isFinite(options.maxGapMinutes) ? Math.max(1, options.maxGapMinutes) : 90;
  const minCosine = Number.isFinite(options.minCosine) ? Math.min(1, Math.max(0, options.minCosine)) : 0.45;
  const maxClusterSize = Number.isFinite(options.maxClusterSize) ? Math.max(2, options.maxClusterSize) : 6;
  const requireSameSession = options.requireSameSession !== false;
  const maxGapMs = maxGapMinutes * MINUTE_MS;
  const list = (Array.isArray(items) ? items : []).filter(
    (item) => item && typeof item === "object" && typeof item.id === "string",
  );
  if (list.length < 2) return { clusters: [], singles: list.slice() };

  const clusters = [];
  for (const item of list) {
    let target = null;
    for (const cluster of clusters) {
      if (cluster.members.length >= maxClusterSize) continue;
      const rep = cluster.rep;
      // ① 会话
      const sa = sessionOf(rep);
      const sb = sessionOf(item);
      if (requireSameSession && sa && sb && sa !== sb) continue;
      // ② 时间
      const ta = Number.isFinite(rep.createdAt) ? rep.createdAt : null;
      const tb = Number.isFinite(item.createdAt) ? item.createdAt : null;
      if (ta !== null && tb !== null && Math.abs(ta - tb) > maxGapMs) continue;
      // ③ 语义（向量缺失就跳过这一条，不让它成为硬门槛）
      const va = vectorOf(rep);
      const vb = vectorOf(item);
      if (va && vb && cosine(va, vb) < minCosine) continue;
      target = cluster;
      break;
    }
    if (target) {
      target.members.push(item);
      if (Number.isFinite(item.createdAt)) {
        target.startAt = Math.min(target.startAt, item.createdAt);
        target.endAt = Math.max(target.endAt, item.createdAt);
      }
    } else {
      clusters.push({
        rep: item,
        members: [item],
        startAt: Number.isFinite(item.createdAt) ? item.createdAt : 0,
        endAt: Number.isFinite(item.createdAt) ? item.createdAt : 0,
      });
    }
  }

  const out = [];
  const singles = [];
  for (const cluster of clusters) {
    if (cluster.members.length < 2) {
      singles.push(cluster.rep);
      continue;
    }
    out.push({
      rep: cluster.rep,
      members: cluster.members.slice(),
      // 簇的排序分用成员里最好的那个 —— 单条分高的簇理应先渲染
      score: Math.max(...cluster.members.map((m) => Number(m.relevanceScore ?? m.score ?? 0))),
      startAt: cluster.startAt,
      endAt: cluster.endAt,
    });
  }
  return { clusters: out, singles };
}

/** 簇的时间跨度（分钟）。 */
export function clusterSpanMinutes(cluster) {
  const start = Number.isFinite(cluster?.startAt) ? cluster.startAt : null;
  const end = Number.isFinite(cluster?.endAt) ? cluster.endAt : null;
  if (start === null || end === null) return 0;
  return Math.round((end - start) / MINUTE_MS);
}

/**
 * 把簇渲染成「一条摘要行 + 最多 maxDetail 条明细行」。
 * 明细保留原文（碎片是证据，摘要只是入口）。
 * @param {{rep: object, members: object[]}} cluster
 * @param {{ maxDetail?: number, summaryMaxChars?: number }} [options]
 * @returns {{ summary: string, details: object[] }}
 */
export function describeCluster(cluster, options = {}) {
  const maxDetail = Number.isFinite(options.maxDetail) ? Math.max(0, options.maxDetail) : 2;
  const summaryMaxChars = Number.isFinite(options.summaryMaxChars) ? Math.max(40, options.summaryMaxChars) : 160;
  const members = Array.isArray(cluster?.members) ? cluster.members : [];
  if (members.length === 0) return { summary: "", details: [] };
  const pieces = [];
  for (const member of members) {
    const text = String(member.summary || member.content || "").trim().replace(/\s+/gu, " ");
    if (!text) continue;
    if (!pieces.includes(text)) pieces.push(text);
  }
  const span = clusterSpanMinutes(cluster);
  const head = span > 0 ? `同一段对话的 ${members.length} 条记录（跨度 ${span} 分钟）：` : `相关的 ${members.length} 条记录：`;
  let summary = head + pieces.join("；");
  if (summary.length > summaryMaxChars) summary = summary.slice(0, summaryMaxChars) + "…";
  const details = maxDetail > 0 ? members.slice(0, maxDetail) : [];
  return { summary, details };
}