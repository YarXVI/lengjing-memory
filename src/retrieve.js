/**
 * retrieve.js — 记忆评分与 MMR 去冗余（纯 ESM，零依赖）。
 * 契约：M0-CONTRACT.md retrieve.js 一节。
 *
 * M1 增强：索引侧与查询侧都做同义/关系词扩展（src/synonyms.js）。
 * - 精确命中原权重（summary/entities 2x、content 1x）；
 * - 仅同义/关系词命中最多拿 SYNONYM_WEIGHT 的部分权重，避免过度召回。
 */

import { tokenize } from "./tokenize.js";
import {
  isWeakQueryToken,
  normalizeQueryTokens,
  splitTokenSets,
  synonymsFor,
  RAW_SYNONYM_WEIGHT,
  SYNONYM_WEIGHT,
  WEAK_QUERY_WEIGHT,
} from "./synonyms.js";

/** 类型先验：commitment/profile/relationship 1.15，affective 1.05，episodic/其余 1.0。 */
const TYPE_PRIOR = Object.freeze({
  commitment: 1.15,
  profile: 1.15,
  relationship: 1.15,
  affective: 1.05,
  episodic: 1.0,
  semantic: 1.0,
  procedural: 1.0,
});

const DAY_MS = 86400000;

/** 精确命中权重：summary/entities 2x、content 1x。 */
const FIELD_WEIGHT = Object.freeze({ summary: 2, entities: 2, content: 1 });

function clamp01(value, fallback = 0.5) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/** 取一条记忆用于去重/倒排的全部 token（summary + content + entities + keywords，含同义扩展）。 */
function tokenSetOfText(text) {
  // 直接用 splitTokenSets 的结果：它内部已经调了 tokenize，raw 就是原始 token 集合，
  // 不需要再单独 tokenize 一次（原实现分词两遍，raw 重复计算）。
  const { raw, syn } = splitTokenSets(typeof text === "string" ? text : "");
  const set = new Set(raw);
  for (const token of syn) set.add(token);
  return set;
}

/**
 * 取一条记忆用于去重/倒排的全部 token（summary + content + entities + keywords）。
 * 索引侧扩展：同义词 + 少量关系词（如 猫叫），让换说法也能进入倒排候选。
 * @param {object} item
 * @returns {Set<string>}
 */
export function itemTokens(item) {
  const set = new Set();
  if (!item || typeof item !== "object") return set;
  // ⚠️ v3.16：**indexText 与 questions 明确不进 itemTokens**（此前它们在这里被并进原文倒排）。
  //
  // 为什么撤回（实测，见 D:/工作区/棱镜文档/问法路评测_20261116.md 与 事实核查_20261116.md）：
  //   ① 语义层：itemTokens 同时被 store.findNearDuplicate 与 MMR 的 jaccard 复用。
  //      问法进去后，「问法相似」的两条记忆会被判成近似重复/互相压制 —— 那是两种文本
  //      目的不同（一条是事实，一条是可能的提问），不该按同一个相似度合并。
  //   ② 检索层：把问法并进同一份倒排，posting 从 63,496 涨到 244,843（3.86x），
  //      最长 posting 从「今天:345」变「什么:2776」，idf 谱系被压扁 —— 反而掉分。
  //   ③ 现在的正确做法：问法单独建倒排（store._qTokens/_qPostings，由 _indexQuestions 建），
  //      检索时作为**独立召回路**（store.searchQuestions），只拿名次去做 RRF。
  //      hybrid.js 的 qRouteWeight 控制它的权重（默认 0 = 关闭）。
  //
  // itemTokens 的职责收回到「这条记忆自己的正文 + 实体」，语义单一。
  for (const text of [item.summary, item.content]) {
    for (const token of tokenSetOfText(text)) set.add(token);
  }
  for (const extra of [...(item.entities || []), ...(item.keywords || [])]) {
    for (const token of tokenSetOfText(String(extra))) set.add(token);
  }
  return set;
}

function resolveIdf(idf, token) {
  if (idf instanceof Map) {
    const value = idf.get(token);
    return typeof value === "number" && Number.isFinite(value) ? value : 1;
  }
  if (idf && typeof idf === "object") {
    const value = idf[token];
    return typeof value === "number" && Number.isFinite(value) ? value : 1;
  }
  return 1;
}

/** 合并多段文本的 { raw, syn } 集合（entities/keywords 用）。 */
function mergeFieldSets(texts) {
  const raw = new Set();
  const syn = new Set();
  for (const text of texts) {
    const split = splitTokenSets(String(text));
    for (const token of split.raw) raw.add(token);
    for (const token of split.syn) syn.add(token);
  }
  return { raw, syn };
}

/**
 * 一个查询 token 在一条记忆里的最佳命中权重（0 表示未命中）。
 * 精确命中优先（summary/entities 2x、content 1x）；仅同义/关系命中乘 SYNONYM_WEIGHT。
 * @param {string} key
 * @param {{raw: Set<string>, syn: Set<string>}[]} fields 依次为 summary/entities/content
 * @returns {{ weight: number, where: string|null }}
 */
function bestMatchWeight(key, origin, fields) {
  const whereOf = (i) => (i === 0 ? "summary" : i === 1 ? "entities" : "content");
  for (let i = 0; i < fields.length; i += 1) {
    if (fields[i].raw.has(key)) {
      const where = whereOf(i);
      return { weight: FIELD_WEIGHT[where] * (key === origin ? 1 : RAW_SYNONYM_WEIGHT), where };
    }
  }
  for (let i = 0; i < fields.length; i += 1) {
    if (fields[i].syn.has(key)) {
      const where = whereOf(i);
      return { weight: FIELD_WEIGHT[where] * SYNONYM_WEIGHT, where };
    }
  }
  return { weight: 0, where: null };
}

/** 打分用的字段分词缓存（v0.8.5）：条目对象稳定引用 → WeakMap 天然随 GC 释放。 */
const FIELDS_CACHE = new WeakMap();

/**
 * 取（并缓存）一条记忆的打分字段。
 * @param {object} item
 * @returns {Array<{tokens: Set<string>, syn: Set<string>, field: string}>}
 */
function scoredFieldsOf(item) {
  const cached = FIELDS_CACHE.get(item);
  if (cached) return cached;
  const computed = [
    splitTokenSets(item.summary),
    mergeFieldSets([...(item.entities || []), ...(item.keywords || [])]),
    splitTokenSets(item.content),
  ];
  FIELDS_CACHE.set(item, computed);
  return computed;
}

/**
 * 对单条记忆打分：token 命中（idf 加权，summary/entities 2x、content 1x；同义命中打折）
 * × 类型先验 × 时间衰减 × importance/confidence × 未完成承诺加成。
 * @param {object} item
 * @param {string[]} queryTokens
 * @param {{ now?: number, idf?: Map<string, number>|Record<string, number>, total?: number }} [options]
 * @returns {{ score: number, reasons: string[] }}
 */
export function scoreItem(item, queryTokens, options = {}) {
  const { now = Date.now(), idf = null, lengthNorm = 0, avgLength = 200,
          synonymMap = null } = options;
  if (!item || typeof item !== "object" || !Array.isArray(queryTokens) || queryTokens.length === 0) {
    return { score: 0, reasons: ["no_query_tokens"] };
  }

  const origins = normalizeQueryTokens(queryTokens);
  if (origins.length === 0) return { score: 0, reasons: ["no_query_tokens"] };

  // v0.8.5（CPU 减负）：字段分词结果缓存到条目对象上（WeakMap）。
  //
  // 实测：16k 候选 × 2 次 splitTokenSets ≈ 224 ms，正好等于词面检索的 178–252 ms ——
  // **词面检索的耗时几乎全在这里**，而这些字段在条目不变时永远不变。
  // 缓存后单候选只算一次，后续检索直接命中。
  const fields = scoredFieldsOf(item);

  let hitWeighted = 0;
  let maxWeighted = 0;
  let matchedOrigins = 0;
  const hits = [];
  for (const token of origins) {
    const weight = resolveIdf(idf, token) * (isWeakQueryToken(token) ? WEAK_QUERY_WEIGHT : 1);
    maxWeighted += weight * 2;
    let best = null;
    // synonymMap 由调用方在候选循环外预先算好（每次 search 调用只算一次），
    // 避免对每条候选重复调用 synonymsFor(token)（原实现 N 候选 × M token 次调用）。
    const synList = synonymMap instanceof Map ? (synonymMap.get(token) ?? synonymsFor(token)) : synonymsFor(token);
    for (const key of [token, ...synList]) {
      const found = bestMatchWeight(key, token, fields);
      if (found.weight > 0) {
        best = { key, ...found };
        break;
      }
    }
    if (best === null) continue;
    hitWeighted += weight * best.weight;
    matchedOrigins += 1;
    hits.push({ token: best.key === token ? token : token + "~" + best.key, where: best.where, matchedWeight: best.weight });
  }
  if (hits.length === 0 || maxWeighted <= 0) {
    return { score: 0, reasons: ["no_match"] };
  }

  const coverage = matchedOrigins / origins.length;
  const weightedMatch = hitWeighted / maxWeighted;
  // ── v3.17（噪声方向 2）：coverage 权重可调 ──
  //
  // 病灶：coverage（命中词数/总词数）只贡献 40%，单个高 idf 词命中仍能拿到
  // 60% × FIELD_WEIGHT 的分 —— 轻松过 minScore=0.01 门槛，靠「命中一个词」进排序结果。
  //
  // 治法：把 coverage 权重从 0.4 提到 0.55~0.6，让「命中词多的候选」相对更强。
  // **默认仍是 0.4**：交接文档的实测教训是任何「让模型看得更多/更少」的改动都要先 A/B，
  // 而这是直接改词面排序的权重，风险比块装配侧更大。通过 coverageWeight 显式开启。
  const coverageWeight = Number.isFinite(options.coverageWeight)
    ? Math.min(1, Math.max(0, options.coverageWeight))
    : 0.4;
  const matchScore = weightedMatch * (1 - coverageWeight + coverageWeight * coverage);

  const reasons = hits.slice(0, 5).map((hit) => "hit:" + hit.token + "@" + hit.where);

  const typePrior = TYPE_PRIOR[item.type] ?? 1.0;
  if (typePrior !== 1.0) reasons.push("type:" + item.type + " x" + typePrior);

  // 时间锚点：最近访问 > 显式有效起点(validFrom) > 事实写入时间(createdAt)。
  // 不用 updatedAt：补向量/改 importance 都会刷新它，会把旧事实伪装成新事实。
  const created = Number.isFinite(item.createdAt) ? item.createdAt : now;
  const validFrom = Number.isFinite(item?.meta?.validFrom) ? item.meta.validFrom : NaN;
  const anchor = Number.isFinite(item.lastAccess) && item.lastAccess > 0
    ? item.lastAccess
    : Number.isFinite(validFrom)
      ? validFrom
      : created;
  const ageDays = Math.max(0, (now - anchor) / DAY_MS);
  const recency = Math.max(0.3, Math.exp(-ageDays / 180));
  reasons.push("recency:x" + recency.toFixed(3));

  const importance = clamp01(item.importance, 0.5);
  const confidence = clamp01(item.confidence, 0.7);
  const importanceMult = 0.7 + 0.3 * importance;
  const confidenceMult = 0.7 + 0.3 * confidence;
  reasons.push("importance:x" + importanceMult.toFixed(3) + ",confidence:x" + confidenceMult.toFixed(3));

  let commitmentBoost = 1;
  if (item.type === "commitment") {
    const status = item.meta && typeof item.meta === "object" ? item.meta.status : undefined;
    if (status !== "done" && status !== "cancelled") {
      commitmentBoost = 1.2;
      reasons.push("commitment:open x1.2");
    }
  }

  // 长度归一化（v0.5.1，默认关闭）：长条目命中同样的 token，加权匹配度会被稀释，
  // 实测 250-440 字的长摘要因此排在很后面（P0 瓶颈）。这里按 sqrt(长度/均值) 反向补偿，
  // 形态与 BM25 的文档长度惩罚一致，但用平方根（比线性温和，避免短噪声条目霸榜）。
  let lengthMult = 1;
  if (lengthNorm > 0) {
    const docLen = String(item.summary || "").length + String(item.content || "").length;
    const ratio = Math.max(0.25, docLen / Math.max(40, avgLength));
    lengthMult = Math.pow(ratio, -0.5 * Math.min(1, lengthNorm));
    reasons.push("len:x" + lengthMult.toFixed(3));
  }
  const score = matchScore * typePrior * recency * importanceMult * confidenceMult * commitmentBoost * lengthMult;
  return { score, reasons: reasons.slice(0, 8) };
}

function jaccard(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of small) if (large.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

/**
 * MMR 去冗余：lambda*相关度 - (1-lambda)*与已选集合的最大 Jaccard 相似度，贪心选满。
 * @param {Array<{item?: object, score?: number}>|object[]} items 评分结果（{item,score,reasons}）或裸 item
 * @param {number} [lambda=0.7]
 * @returns {Array} 与输入同构的数组（wrapper 保持 wrapper）
 */
export function mmr(items, lambda = 0.7) {
  const input = Array.isArray(items) ? items : [];
  if (input.length <= 1) return input.slice();
  const ratio = clamp01(lambda, 0.7);
  const entries = input.map((entry) => {
    const isWrapper = entry && typeof entry === "object" && entry.item && typeof entry.score === "number";
    const item = isWrapper ? entry.item : entry;
    // score 兜底：上游包装对象的 score 可能是 NaN（或 ±Infinity）。若让它参与归一化，
    // maxRel 会变成 NaN，下面的 value > bestValue 恒为 false，bestIndex 一直是 -1，
    // 随后访问 entries[-1].tokens 抛 TypeError。这里统一压成有限值（无效按 0）。
    const relevance = isWrapper ? (Number.isFinite(entry.score) ? entry.score : 0) : 0;
    return { entry, item, relevance, tokens: itemTokens(item) };
  });
  let maxRel = 0;
  for (const entry of entries) maxRel = Math.max(maxRel, entry.relevance);
  if (maxRel <= 0) maxRel = 1;

  // 相似度对缓存：原实现每轮都对同一对 (i, chosen) 重算 jaccard —— 共 n³/8 次，
  // 而去重后只有 n(n-1)/2 对需要用。n=85 时相差 21 倍（实测 jaccard 占单次检索 44% CPU）。
  // 缓存只是省重复，取到的仍是同一个 jaccard 值，**排序结果逐位相同**。
  // n 过大时内存 n²×8B 会吃不消（n=4096 即 134MB），超过阈值退回原逻辑。
  // 实测 store.search 的 pool 会到 576（limit*4，limit=144），必须覆盖到这一档。
  const n = entries.length;
  let simAt = null;
  if (n <= 1024) {
    const cache = new Float64Array(n * n).fill(-1);
    simAt = (i, j) => {
      const key = i * n + j;
      const hit = cache[key];
      if (hit >= 0) return hit;
      const value = jaccard(entries[i].tokens, entries[j].tokens);
      cache[key] = value;
      cache[j * n + i] = value;
      return value;
    };
  } else {
    simAt = (i, j) => jaccard(entries[i].tokens, entries[j].tokens);
  }

  const remaining = new Set(entries.map((_, index) => index));
  const selected = [];
  while (remaining.size > 0) {
    let bestIndex = -1;
    let bestValue = -Infinity;
    for (const index of remaining) {
      const relevance = entries[index].relevance / maxRel;
      let maxSimilarity = 0;
      for (const chosen of selected) {
        const similarity = simAt(index, chosen);
        if (similarity > maxSimilarity) maxSimilarity = similarity;
      }
      const value = ratio * relevance - (1 - ratio) * maxSimilarity;
      if (value > bestValue) {
        bestValue = value;
        bestIndex = index;
      }
    }
    selected.push(bestIndex);
    remaining.delete(bestIndex);
  }
  return selected.map((index) => entries[index].entry);
}