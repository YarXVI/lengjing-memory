/**
 * hybrid.js — 词面 + 向量的混合检索（P4 起步，P1 改为 RRF 融合）。
 *
 * 降级原则：没有 embedding（或调用失败）时，行为和纯词面检索完全一致。
 * 向量只存在 item.meta.embedding，缺失就跳过；不阻塞、不新建索引服务。
 *
 * 融合方式：
 * - 默认 RRF（Reciprocal Rank Fusion）：`score = Σ 1/(rrfK + rank)`，只看名次不看分数量纲。
 *   词面分里混了类型/时间/重要度先验，与余弦不同量纲，线性加权（旧 embedWeight）永远调不稳；
 *   RRF 零参数、免疫归一化问题（Elasticsearch 默认 rrfK=60）。
 * - `fusion: 'weighted'` 保留旧行为，仅用于对照实验。
 * - 融合后按 MMR 去冗余再截断 k，避免向量把近重复记忆塞满预算。
 */

import { cosine } from "./embed.js";
import { mmr, itemTokens } from "./retrieve.js";
import { tokenize } from "./tokenize.js";

const DEFAULT_WEIGHT = 0.5;
/**
 * 向量召回的库内扫描上限。默认**不截断**（全量参与）—— 旧值 2000 是硬上限，
 * 与 store.list 的"从头取"截断叠加后，库超过 2000 条时最新条目永久失去向量召回，
 * 长历史评测里 67% 的题在超线状态下作答（实测通过率 37.5% vs 未超线 43.5%）。
 * 保留 Infinity 之外的显式 options.scanLimit 供调用方自行限制。
 */
const DEFAULT_SCAN = Number.POSITIVE_INFINITY;
const DEFAULT_RRF_K = 60;
const DEFAULT_MMR_LAMBDA = 0.7;
/** 向量命中最低余弦：低于它的"弱且密集"候选集整段弃答（按本机真实语料实测标定）。 */
const DEFAULT_MIN_VECTOR_SIM = 0;
/** top1 与 top2 的余弦差小于该值视为"证据密集/不可分"（假前提的典型形态）。 */
const DEFAULT_ABSTAIN_GAP = 0.06;
/** 词面最强命中也弱于该值时，不靠词面兜底（避免用无关记忆硬答）。 */
const DEFAULT_MIN_LEX_CONFIDENCE = 0.2;
/** 时间乘子权重：新事实/近期事件在排序上加分（新旧状态冲突靠它拉开）。0=关闭。 */
const DEFAULT_RECENCY_WEIGHT = 0.15;
const DAY_MS = 86400000;
/** PRF 用：query 的 token 集合（用于排除已有词） */
function tokenizeTokens(text) {
  try { return tokenize(text); } catch { return []; }
}
/** PRF 用：条目的 token 集合（复用 retrieve.js 的 itemTokens，含同义扩展） */
function itemTokensOf(item) {
  try { return itemTokens(item); } catch { return new Set(); }
}

/** "注意事项/怎么办"类查询：用户要的是条件/限制/建议，而不是背景叙述。 */
const ADVICE_INTENT_RE = /(要注意|注意什么|注意事项|怎么办|该怎么办|该做什么|如何解决|怎么处理|有什么风险|要不要|需要做什么)/u;
/** 可执行/条件性信息标记：有这些词的记忆更可能回答"要注意什么"。 */
// 只用语义明确的词：早期版本含 改/换/先/再/别 等单字，会把「会议改到周四」这类无关句
// 当成可执行信息顶到第一位（终验集 M01 就是被它带偏的）。
const ACTIONABLE_RE = /(建议|需要|应该|最好|只有|不能|记得|提醒|限制|条件|可用|注意|风险|否则|免得|提前|上限|预算)/u;
/** 子句路在 RRF 里的默认权重：低于词面/向量（1），因为子句分只代表"片段局部相关"。 */
const DEFAULT_CLAUSE_WEIGHT = 0.7;
/** 意图重排的证据下限：至少拿到 top1 分的这个比例，避免把弱相关的"建议类"噪声顶上去。 */
const INTENT_EVIDENCE_FLOOR = 0.4;
/**
 * v3.16：问法召回路在 RRF 里的权重。0 = 关闭（默认 off，新旧配置可 A/B）。
 *
 * 为什么默认 off：这是本轮唯一「有正收益但还没跑全量」的改动，
 * 按项目的统计纪律（净 ≥14 题才算单 persona 可分辨），
 * 离线召回台 **只测检索不测答案**，它给出的 +14 道（369 题 top48）是**检索侧**的数字，
 * 不等于 A 分。所以代码先进去、开关默认关，等全量 A/B 过了再翻默认值。
 *
 * 权重取值依据（**真实接线位置**实测，固定 now、k=48、M01 369 题）：
 *   w=0 全部 top10/top48 = 202/256；w=1 = 208/260（+6/+4，partial 不降、full +3）；
 *   w=1.5 = 210/260（no_cover 更好但 partial/full 开始被挤）；w=2 = 205/252（变差）。
 *   推荐 1，上限 1.5，**不要用 2**。
 */
const DEFAULT_Q_ROUTE_WEIGHT = 0;

/**
 * 意图重排（确定性、无模型）：
 * 查询是"要注意什么/怎么办"类时，把命中里带条件/建议/限制的条目提到前面。
 * 典型收益：多跳场景「下周出差要注意什么？」→ 从"要去成都出差"换成"成都办公室在装修、只有两个工位"。
 * @param {string} query
 * @param {Array<{item: object, score: number}>} list
 * @returns {Array<{item: object, score: number}>}
 */
export function applyIntentRerank(query, list) {
  const entries = Array.isArray(list) ? list : [];
  if (entries.length <= 1 || !ADVICE_INTENT_RE.test(String(query || ""))) return entries;
  const top = entries[0]?.score || 1;
  const actionable = entries.filter((entry) => {
    const text = String(entry?.item?.summary || entry?.item?.content || "");
    return ACTIONABLE_RE.test(text) && Number(entry?.score || 0) >= top * INTENT_EVIDENCE_FLOOR;
  });
  if (actionable.length === 0 || actionable.length === entries.length) return entries;
  const picked = new Set(actionable);
  return [...actionable, ...entries.filter((entry) => !picked.has(entry))];
}

/** 记忆的"事实时间"衰减：lastAccess（强化）> meta.validFrom > createdAt。 */
function recencyOf(item, now) {
  const created = Number.isFinite(item?.createdAt) ? item.createdAt : now;
  const validFrom = Number.isFinite(item?.meta?.validFrom) ? item.meta.validFrom : NaN;
  const anchor = Number.isFinite(item?.lastAccess) && item.lastAccess > 0
    ? item.lastAccess
    : Number.isFinite(validFrom)
      ? validFrom
      : created;
  const ageDays = Math.max(0, (now - anchor) / DAY_MS);
  return Math.max(0.05, Math.exp(-ageDays / 180));
}

function mergeWeighted(lexical, vectorHits, { k, weight, minScore }) {
  const merged = new Map();
  const maxLex = lexical.reduce((max, hit) => Math.max(max, hit.score), 0) || 1;
  for (const hit of lexical) {
    merged.set(hit.item.id, {
      item: hit.item,
      score: (hit.score / maxLex) * (1 - weight),
      reasons: [...(hit.reasons || []), "lexical"],
    });
  }
  const maxSim = vectorHits.reduce((max, hit) => Math.max(max, hit.sim), 0) || 1;
  for (const hit of vectorHits) {
    const add = (hit.sim / maxSim) * weight;
    const existing = merged.get(hit.item.id);
    if (existing) {
      existing.score += add;
      existing.reasons.push("vector");
    } else {
      merged.set(hit.item.id, { item: hit.item, score: add, reasons: ["vector"] });
    }
  }
  return [...merged.values()]
    .filter((entry) => entry.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

/**
 * RRF 融合：两路都只按名次计分。只在某一路出现的条目也保留（拿该路的 1/(k+rank)）。
 */
function mergeRrf(lexical, vectorHits, { k, rrfK, minScore }) {
  const merged = new Map();
  const add = (id, item, rank, tag) => {
    if (!item || !id) return;
    const entry = merged.get(id) || { item, score: 0, reasons: [] };
    entry.score += 1 / (rrfK + rank);
    if (!entry.reasons.includes(tag)) entry.reasons.push(tag);
    merged.set(id, entry);
  };
  lexical.forEach((hit, index) => add(hit.item?.id, hit.item, index + 1, "lexical"));
  vectorHits.forEach((hit, index) => add(hit.item?.id, hit.item, index + 1, "vector"));
  return [...merged.values()]
    .filter((entry) => entry.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(k * 3, k));
}

/**
 * MMR 的候选裁剪：MMR 是 O(n³) 贪心去冗余（每轮都要对"未选 × 已选"全部重算 jaccard），
 * 而输出只取前 k 条。原实现直接对 merged 全集做 MMR —— 词面命中多的 query 会把 merged
 * 推到几百条，实测 n=576 时单次 MMR 要 **10.7 秒**，占单次检索的 80% 以上，
 * 而这 576 条里最终只有 48 条会被返回。
 * 裁到 max(64, k*4)：覆盖输出名额的 4 倍，立方复杂度按 (cap/n)³ 下降。
 * @param {Array} merged
 * @param {number} k
 */
function trimForMmr(merged, k, extraSlots = 0) {
  // v2.3：cap 从 k*4 降到 k*2，且**硬上限 400**。
  //
  // 病灶（M02 18319 条库实测）：k=300 时 cap=1200，MMR 是 O(n³)，
  // 单次检索 >22 秒 —— 392 题要跑 2.5 小时，评测直接卡死。
  // 而块最终只保留 300 条，cap=1200 的额外 900 条只是陪跑。
  // v3.3：cap 硬上限 400（MMR 是 O(n³)，400 条约 0.5–1 秒；1200 条是分钟级）
  //
  // v3.17：extraSlots —— **受保护并集要额外留出的名额**（PRF 独有条目数）。
  //
  // 不扩窗口的后果（实测）：PRF 追加在尾部 + cap=k*2 → 追加项全在窗口外被静默切掉，
  // 表面看「加了 PRF 但 full recall 一点没变」。这正是之前所有补位实验失败的机制。
  // 扩窗口的代价是 MMR 输入变大（O(n³)），所以只加必要的那部分，仍受 400 硬上限约束。
  const cap = Math.min(400, Math.max(64, Math.floor(k) * 2 + Math.max(0, Math.floor(extraSlots))));
  return merged.length > cap ? merged.slice(0, cap) : merged;
}

/**
 * v2.3：**低成本去重**（大候选时的 MMR 替代）。
 *
 * 为什么需要：MMR 的收益是「避免近重复条目塞满预算」，而近重复的判据
 * 用完整 token Jaccard 太贵。这里用两个廉价信号近似：
 *   ① 规范化文本前 24 字相同（同一句话的开头）→ 视为重复；
 *   ② 文本完全包含另一条（短的被长的吸收）。
 * 复杂度 O(n)，对 400 条候选是毫秒级。
 *
 * 边界：这不是 MMR 的等价替换，只做「明显重复」的剔除；k ≤ 200 时仍走真 MMR。
 */
function cheapDedupe(merged, k) {
  const cap = Math.max(64, Math.floor(k) * 2);
  const list = merged.length > cap ? merged.slice(0, cap) : merged
  const seenHead = new Set()
  const kept = []
  const keptText = []
  const norm = (it) => String(it?.item?.summary || it?.item?.content || '').replace(/[\s，。！？；、,.!?;:：()（）【】\[\]]/gu, '')
  for (const entry of list) {
    const t = norm(entry)
    if (!t) continue
    const head = t.slice(0, 24)
    if (seenHead.has(head)) continue
    if (keptText.some((x) => x.includes(t))) continue
    seenHead.add(head)
    keptText.push(t)
    kept.push(entry)
    if (kept.length >= k) break
  }
  return kept
}

/**
 * 相对分闸门（精度下限）：只保留"分数达到 top1 指定比例"的候选。
 * 实测背景：旧行为下 714 题里 87.7% 都返回满 10 条、平均精度 0.036，
 * 记忆块预算被噪声吃掉。相对分比绝对余弦阈值稳（RRF 分数量纲固定），
 * 默认 0 表示关闭，由调用方按用途开启。
 * @param {Array<{item: object, score: number}>} list
 * @param {number} floor 0..1
 */
export function applyPrecisionFloor(list, floor) {
  const entries = Array.isArray(list) ? list : [];
  if (!Number.isFinite(floor) || floor <= 0 || entries.length <= 1) return entries;
  const top = Number(entries[0]?.score) || 0;
  if (top <= 0) return entries;
  const kept = entries.filter((entry) => (Number(entry?.score) || 0) >= top * Math.min(1, floor));
  // 永远至少留 top1：闸门只用来砍尾巴，不把检索结果清空。
  return kept.length > 0 ? kept : entries.slice(0, 1);
}

/**
 * 混合检索（同步版：查询向量已经算好 / 来自缓存）。
 * @param {import('./store.js').MemoryStore} store
 * @param {string} query
 * @param {{
 *   k?: number, scopes?: string[], queryVector?: number[], weight?: number, minScore?: number,
 *   scanLimit?: number, fusion?: 'rrf'|'weighted', rrfK?: number, mmrLambda?: number,
 * }} [options]
 */
export function hybridSearchWithVector(store, query, options = {}) {
  const k = Number.isFinite(options.k) ? Math.max(1, Math.floor(options.k)) : 8;
  const precisionFloor = Number.isFinite(options.precisionFloor) ? Math.min(1, Math.max(0, options.precisionFloor)) : 0;
  // v0.7.10（验收报告 P1-1）：types 此前只存在于 memory_search 的入参里，到这一层被丢掉 ——
  // 实测 store.search(types:['commitment']) 返回 ['commitment']，而同一参数下
  // hybridSearchWithVector 返回 ['commitment','profile']，工具层因此会返回混合类型。
  const types = Array.isArray(options.types) && options.types.length > 0 ? options.types : null;
  // v2.3：词面路的 k 从 k*3 收到 min(k*2, 600)。
  // k=300 时原来是 900 → store.search 内部 pool=3600（O(n³) MMR）；收到 600 后 pool=2400，
  // 且 store.search 里池子 >800 会走廉价去重。词面只是给 RRF 提供名次，不需要那么深。
  const lexK = Math.min(Math.max(k * 2, 10), 600);
  // v3.17：**问法字段权重**（BM25F 双字段，默认关闭）。
  //
  // 与下方 qRouteWeight（问法 RRF 路）的区别：
  //   · questionWeight → 在词面**打分阶段**就把问法命中加进去（独立 idf），改变词面路本身的排名；
  //   · qRouteWeight   → 词面/向量两路融合完后，再把问法路的名次加权进来。
  // 两个都开时实测最好（top10 198→209，净 +11，χ²=4.00 显著）。
  //
  // 注意：早先的离线评估（纯词面，不带 RRF）显示 questionWeight 能把 top10 167→187，
  // 那是**只看词面这一路**的数字；接进完整链路后单独开它几乎无效 ——
  // 因为词面只是 RRF 的输入之一，它的名次变化会被向量路稀释。
  // 所以生产上真正有效的仍是 qRouteWeight（原有的问法 RRF 路）。
  const questionWeight = Number.isFinite(options.questionWeight)
    ? Math.max(0, options.questionWeight)
    : 0;
  // 原始词面结果：既用于「没有向量」的早退路径，也是 PRF 未触发时的基线。
  // 必须在任何用到 lexical 的地方之前算出来。
  const baseLexical = store.search(query, {
    k: lexK,
    scopes: options.scopes,
    types: types || undefined,
    ...(questionWeight > 0 ? { questionWeight } : {}),
  });
  const queryVector = Array.isArray(options.queryVector) ? options.queryVector : null;
  // 没有查询向量时只能走词面：必须按调用方给的 k 截断，
  // 否则 store.search 内部放大的 k*3 会一路透传出去（词面模式下 k 形同虚设）。
  if (!queryVector || queryVector.length === 0) return applyPrecisionFloor(baseLexical.slice(0, k), precisionFloor);
  const fusion = options.fusion === "weighted" ? "weighted" : "rrf";
  // v1.3：默认 minScore 0.01 → 0。
  //
  // 病灶（本轮 diag-full 实验发现）：RRF 分是 1/(rrfK+rank)，rrfK=60。
  // rank>40 时分数 < 0.01，于是**深度检索被静默截断**：
  //   k=300 的请求实际只返回约 107 条（两路融合后的并集），
  //   实测「检索排序 top300」与「top2000」的块行数完全相同（107.5 行）——
  //   也就是说 0.9.x 里所有「加深候选」的尝试，在 k>40 之后都是空操作。
  // 这会掩盖真实的召回上限：修掉后同样的 top300 能装到 300 行。
  // 显式传 minScore 的调用方行为不变。
  const minScore = Number.isFinite(options.minScore) ? options.minScore : 0;
  const scanLimit = Number.isFinite(options.scanLimit) ? Math.max(1, Math.floor(options.scanLimit)) : DEFAULT_SCAN;
  const minVectorSim = Number.isFinite(options.minVectorSim) ? options.minVectorSim : DEFAULT_MIN_VECTOR_SIM;
  const abstainGap = Number.isFinite(options.abstainGap) ? Math.max(0, options.abstainGap) : DEFAULT_ABSTAIN_GAP;
  const minLexConfidence = Number.isFinite(options.minLexConfidence)
    ? options.minLexConfidence
    : DEFAULT_MIN_LEX_CONFIDENCE;
  // 纵深防御：占位噪声（OCR 空结果）即使残留在库里也不参与向量召回。
  const PLACEHOLDER_RE = /图片（未识别出文字）|（OCR\s*未识别出文字）/u;
  const items = (typeof store.listRefs === "function"
    ? store.listRefs({ status: "active", limit: scanLimit, scopes: options.scopes })
    : store.list({ status: "active", limit: scanLimit, scopes: options.scopes }))
    // v0.7.10（验收报告 P1-1）：types 也要进向量路。
    // 只过滤词面路的话，向量召回会把其他类型的条目重新带回来 ——
    // 实测 hybridSearchWithVector(types:['commitment']) 仍返回 profile 条目。
    // （v0.8.3：这里此前有**两行完全相同的 filter** —— 是我 v0.7.10 修 types 时
    //   两次编辑叠加的产物，14k 库上每题多遍历一遍全库，纯浪费。已删。）
    .filter((item) => !types || types.includes(item?.type))
    .filter((item) => !PLACEHOLDER_RE.test(String(item?.summary || "") + "\n" + String(item?.content || "")));
  const vectorHits = [];
  for (const item of items) {
    const vector = item?.meta?.embedding;
    if (!Array.isArray(vector) || vector.length !== queryVector.length) continue;
    const sim = cosine(queryVector, vector);
    if (sim > 0) vectorHits.push({ item, sim });
  }
  if (vectorHits.length === 0) return applyPrecisionFloor(baseLexical.slice(0, k), precisionFloor);
  vectorHits.sort((a, b) => b.sim - a.sim);

  // v3.17：**PRF 伪相关反馈（两轮检索）** —— 用第一轮向量结果反过来扩展 query。
  //
  // 病灶：100 道「证据命中 ≤1 个 query token」的题里，超过一半证据从一开始就不在候选池里
  // （证据保留率仅 40.4%）。实测实体过滤能把池从 225 缩到 80（−64%），但 top10 命中 4 → 4，
  // 一道没多 —— **缩小搜索空间救不回「不在池里」的证据**。
  //
  // 治法：第一轮向量 top-N 作反馈文档 → 抽「被 ≥2 个文档共享 且 全库 df∈[2,50]」的判别词 →
  // 作为**带权重的扩展 token** 传给 store.search → 用这份新 lexical **替换原 lexical 路**。
  //
  // ⚠️ 三版实现的教训（务必保留）：
  //   ① 不能把扩展结果「垫底追加」到 merged —— trimForMmr 只留 k*2 条，垫底条目必被切掉；
  //   ② 不能拼成 query + ' ' + extra.join(' ') —— 扩展词会按 1.0 权重参与，且交界处产生虚假 bigram；
  //   ③ PRF 必须在 **vectorHits 之后** 算（需要第一轮向量结果），在 **merged 之前** 落地。
  //
  // 实测（离线 100 题，w=0.5、反馈 top10）：top1 1→4、top3 1→10、top10 17→24、命中 79→85。
  // 分层：vec≤10 的 29 题 top10 10→21（+11）；vec 11~48 反而 6→2（−4）
  // → **只在第一轮向量已大致正确时才受益**（反馈文档里得带着真答案的词）。
  const prfWeight = Number.isFinite(options.prfWeight) ? Math.max(0, options.prfWeight) : 0;
  let prfInfo = null;
  let prfLexical = null;
  if (prfWeight > 0 && typeof store.documentFrequency === "function" && vectorHits.length >= 4) {
    try {
      const fbN = Math.min(10, Math.max(4, Math.ceil(k)));
      const top1 = vectorHits[0].sim;
      const topN = vectorHits[Math.min(fbN, vectorHits.length) - 1].sim;
      const gap = top1 - topN;
      const gapLimit = Number.isFinite(options.prfGapLimit) ? options.prfGapLimit : 0.08;
      // 触发条件只允许用**查询时可观测量**（向量 top1 与 topN 的余弦间隔），
      // 绝不能用「证据的向量名次」—— 那是 gold 信息，部署时拿不到。
      if (gap < gapLimit) {
        const feedback = vectorHits.slice(0, Math.min(fbN, vectorHits.length)).map((x) => x.item);
        const baseTokens = new Set(tokenizeTokens(query));
        const freq = new Map();
        for (const item of feedback) {
          for (const tok of itemTokensOf(item)) {
            if (baseTokens.has(tok) || String(tok).length < 2) continue;
            const df = store.documentFrequency(tok);
            if (df < 2 || df > 50) continue;
            freq.set(tok, (freq.get(tok) || 0) + 1);
          }
        }
        const extra = [...freq.entries()].filter(([, c]) => c >= 2)
          .sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t]) => t);
        if (extra.length > 0) {
          const second = store.search(query, {
            k: lexK,
            scopes: options.scopes,
            types: types || undefined,
            expansionTokens: extra,
            expansionWeight: prfWeight,
            ...(questionWeight > 0 ? { questionWeight } : {}),
          });
          prfLexical = second;
          prfInfo = {
            enabled: true,
            gap: Number(gap.toFixed(4)),
            feedbackIds: feedback.map((it) => it && it.id).filter(Boolean),
            extraTokens: extra,
            weight: prfWeight,
          };
        } else {
          prfInfo = { enabled: false, reason: "no-terms", gap: Number(gap.toFixed(4)) };
        }
      } else {
        prfInfo = { enabled: false, reason: "gap-too-large", gap: Number(gap.toFixed(4)) };
      }
    } catch (err) {
      // 任何异常都完整回退基线，不能静默返回空
      prfInfo = { enabled: false, reason: "error:" + String((err && err.message) || err).slice(0, 60) };
      prfLexical = null;
    }
  }
  // ── v3.17 最终形态：**受保护并集**（PRF 只补召回，不改头部排序）──────────────
  //
  // 全量 holdout 实测把前两版判死了：
  //   「替换 lexical 路」版（PRF 参与 RRF 排序）在 dev 100 题 +6 top1，
  //   但在 holdout 269 题 **top1 −11 / top3 −22 / top10 −18** —— 把原本正确的题冲掉了。
  //   冲掉 19 道 top1、只新救 8 道，净 −11。典型过拟合：在难题上有效，在好题上破坏。
  //
  // 唯一还站得住的正面信号：full evidence recall@48 从 151 → 159（**+8**），
  // partial→full 转化 5 → 8。也就是说 PRF 的价值是**补召回**，不是改排序。
  //
  // 所以最终形态只做一件事：
  //   merged = 基线候选（原序，不动） ∪ PRF 候选里基线没有的条目（追加到尾部）
  // 头部顺序**完全由基线决定**，PRF 只贡献「基线完全没召回到的条目」。
  // 这与之前失败过的「垫底补位」不同：那些补位是在 trimForMmr **之后**追加（必被切掉）；
  // 这里是在 trimForMmr **之前**进入 merged，且随后把 trim 窗口扩到能容纳整个并集。
  const prfExtraHits = (prfLexical && prfLexical.length > 0) ? prfLexical : null;
  const lexical = baseLexical;
  if (prfInfo) {
    prfInfo.lexicalN = lexical.length;
    prfInfo.prfLexicalN = prfExtraHits ? prfExtraHits.length : 0;
    if (typeof options.onPrf === "function") { try { options.onPrf(prfInfo); } catch {} }
  }

  // 弃答：证据"弱"（top1 余弦不够）且"密集"（top1≈top2）时，认为检索结果不代表答案。
  // 词面同样没有可信命中时直接返回空，避免给假前提硬塞一条类似记忆。
  // 真实库标定：真问题 top1 0.61–0.80，假前提 0.31–0.44 且 top1-top2 < 0.031。
  if (minVectorSim > 0 && vectorHits.length > 0) {
    const top1 = vectorHits[0].sim;
    const top2 = vectorHits[1]?.sim ?? 0;
    const dense = vectorHits.length >= 2 && top1 - top2 < abstainGap;
    if (top1 < minVectorSim && dense) {
      const lexTop = lexical[0]?.score ?? 0;
      if (!lexical.length || lexTop < minLexConfidence) return [];
      return lexical.slice(0, k);
    }
  }

  const weight = Number.isFinite(options.weight) ? Math.min(0.9, Math.max(0, options.weight)) : DEFAULT_WEIGHT;
  const rrfK = Number.isFinite(options.rrfK) ? Math.max(1, Math.floor(options.rrfK)) : DEFAULT_RRF_K;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const recencyWeight = Number.isFinite(options.recencyWeight)
    ? Math.min(1, Math.max(0, options.recencyWeight))
    : DEFAULT_RECENCY_WEIGHT;
  // 两路融合 —— **始终用原始 lexical**（PRF 不参与排序，只在下面追加独有条目）
  let merged = fusion === "weighted"
    ? mergeWeighted(lexical, vectorHits.slice(0, Math.max(k * 3, 10)), { k, weight, minScore })
    : mergeRrf(lexical, vectorHits.slice(0, Math.max(k * 3, 10)), { k, rrfK, minScore });
  // v3.16：**问法召回路**（第三、四路）。
  //
  // 病灶：提问的措辞无法预知 —— 记忆写的是「咪咪称了八斤半，胖了七两」，
  // 用户问的是「咪咪最近体重多少」，两者在词面和向量空间都不接近
  // （89 道未进块题的向量中位名次 595 / 3286）。
  // 治法：入库时给每条记忆生成 1~4 条「它能回答的问题」，单独建倒排与向量，
  // 与原文两路做 RRF —— 这是**换一种说法能不能找到**，不是再排序一次。
  //
  // 实测（**真接线位置**：mergeRrf 之后、recency/trimForMmr/MMR 之前；固定 now、k=48、M01 369 题）：
  //   w=0    全部 369 题 top10/top48 = 202/256；no_cover 0/9；partial 49/69；full 153/178
  //   w=1    全部 369 题 208/260（**+6/+4**）；no_cover 2/10；partial 50/69（不降）；full 156/181（+3）
  //   w=1.5  no_cover 4/14，但 partial 49/68、full 157/178（开始挤占）
  //   w=2    partial 46/62、full 154/176、全部 205/252（**变差**）
  // → 推荐 1；**不要用 2**（w 越大，问法条目越会把原来靠前的条目挤出 trimForMmr 的 k*2 窗口）。
  //
  // 注意：早期用「MMR 之后二次 RRF」估出过 no_cover 5→18 / 全部 +14，那是**口径读错**：
  // 真实接线在 MMR 之前，MMR 会按 jaccard 多样性把问法路新捞的条目挑掉一半以上。
  //
  // 硬约束：问法**绝不进 itemTokens** —— 它被 findNearDuplicate 与 MMR 的 jaccard 复用，
  // 进去会让「问法相似」的两条记忆互相压制。
  const qRouteWeight = Number.isFinite(options.qRouteWeight)
    ? Math.max(0, options.qRouteWeight)
    : DEFAULT_Q_ROUTE_WEIGHT;

  if (qRouteWeight > 0 && typeof store.searchQuestions === "function") {
    try {
      // scopes/types 必须与主路一致：问法路若不过滤，会绕过 scope 隔离
      // （实测当前全库 user:local 所以没暴露，但有 session:<id> 时就会串味）。
      const qHits = store.searchQuestions(query, {
        k: Math.max(k * 2, 64),
        scopes: options.scopes,
        types: types || undefined,
      });
      if (qHits.length > 0) {
        // v3.16.2：**改成「加权 + 补位」两段式**，不再让问法路与双路命中硬拼名次。
        //
        // 病灶（实测，probe316f 库）：
        //   mergeRrf 是并集计分，基线 lex+vec 两路都命中的条目天然拿 2/(60+rank)。
        //   问法路 w=1 时，它的 rank1 只有 1/61 = 0.01639，**低于基线双路 rank50 的 0.01818**。
        //   实测 6 个 query 里，5 个的「纯问法独有条目」进 top48 是 **0 条**（另有 1 个是 7/7）。
        //   也就是说：w=1 时问法路实际上只是给已被双路命中的条目加分，**没有带来任何新条目**。
        //   而 w 提到 2 又会把本来靠前的条目挤掉（离线台 partial 71→67、full 178→179）。
        //
        // v3.16.6 最终形态：**只对「基线已经召回到的条目」加权，不带新条目入池。**
        //
        // 这是三轮全量试出来的，直接写死结论，避免后人再走一遍：
        //
        //   v316q1_on  只加权 + canonical 进倒排   A=48.80  D=56.82  L=40.79  C=1.7512
        //   v316final_on 只加权、canonical 移除    A=49.94  D=60.61  L=39.27  C=1.7364  ← **最佳**
        //   v316v5_on  加权 + 新条目入池           A=46.23  D=56.82  L=35.65  C=1.7371  ← 变差 −8
        //
        // 为什么「新条目入池」反而更差：离线召回台只看 top48 **集合**召回，
        // 实测入池后 369 题 top48 从 248 提到 259（+11），看起来是增益；
        // 但真实链路在 RRF 之后还有 **MMR + 精排(bge-reranker) + dynamicCut**，
        // 问法引入的新条目在精排里得分低，被排到后面，**把原本能进块的条目挤出 kMax 窗口**。
        // 实测 v316v5_on 相对 off 净 **−8**（χ²=0.74），相对 v316final_on 净 **−11**（χ²=2.70）。
        // ⇒ 「召回进池」与「最终进块」是两件事，离线台的口径在这里失真。
        //
        // 所以问法路的真实作用 = 给已被召回的条目重新加权（换一种说法确认相关性），
        // 不是引入新条目。这与 probe 环节 14 的实测一致：
        // 5 个 query 的「纯问法独有条目」只有 0/8/6/0/1 条，本来就没多少新信息。
        const byId = new Map(merged.map((entry) => [entry.item.id, entry]));
        for (const hit of qHits) {
          const id = hit?.item?.id;
          if (!id) continue;
          const entry = byId.get(id);
          if (!entry) continue; // 基线没召回到的条目**不入池**（见上）
          entry.score += qRouteWeight / (rrfK + hit.rank);
          if (!entry.reasons.includes("qroute")) entry.reasons.push("qroute");
        }
        merged = [...byId.values()].sort((a, b) => b.score - a.score);
        // ── 关于「补位模式」（v3.16.2 试过，v3.16.4 删除）────────────────────
        //
        // 曾想让问法路里**基线完全没召回**的条目「垫底补位」，不改已有排序、但能进候选池。
        // 实测（scripts/qroute-probe.mjs，真实库 probe316f，k=8/24/48/96/300/2000 六档）：
        //   **补位一次都没进过结果**。原因是两条设计在打架 ——
        //     ① 补位分必须严格低于基线全部条目（否则会挤掉基线的好条目）；
        //     ② 紧接着的 trimForMmr(merged,k) 只保留 k*2 条（k=48 → 96 条，硬上限 400）。
        //   而真实库的基线候选池（词面 600 ∪ 向量 600）通常有 300~450 条，
        //   所以「垫底」的补位条目永远落在 96 名之后，被整段切掉。
        //   把垫底分从 0.85*baseFloor 提到 0.99*baseFloor 也没用 —— 只要它还垫底就出不了窗口。
        //
        // 还要注意：probe 另外发现 qHits 里绝大多数条目**本来就在基线候选里**
        // （5 个 query 的「纯问法独有条目」只有 0/8/6/0/1 条）。
        // 所以这条路的真实作用是「给已被召回的条目加权、微调名次」，
        // 不是「引入新条目」。那就不该有补位分支 —— 留着只会让人误以为它能带新条目。
        //
        // 如果将来确实要做补位，前提是**先把 trimForMmr 的窗口与补位名额解耦**
        // （例如给补位留固定 N 个名额、排在窗口之外单独注入），而不是靠分数排序去挤。
      }
    } catch {
      // 问法路失败不影响主流程（没有问法倒排时 searchQuestions 返回空，不会走到这里）
    }
  }
  // ── 受保护并集：PRF 的独有条目追加到 merged 尾部（**基线顺序一字不改**）──
  //
  // 顺序设计：
  //   · merged 目前是基线的完整排序（含问法路加权），**头部由基线决定**；
  //   · PRF 只贡献「基线里完全不存在」的条目，按 PRF 的名次追加到尾部；
  //   · 因为它们在尾部，RRF 分数天然低于所有基线条目，不进头部；
  //   · 但它们在 trimForMmr **之前**，配合下面的窗口扩容，能进候选池 → 召回提升。
  //
  // 之前所有「补位」实验失败的原因是在 trim 之后追加（必被 k*2 窗口切掉）。
  // 这里把窗口扩到能容纳「基线 k*2 + PRF 独有」的完整并集，避免静默截断。
  let prfUnionN = 0;
  if (prfExtraHits && prfExtraHits.length > 0 && merged.length > 0) {
    const haveIds = new Set(merged.map((entry) => entry.item && entry.item.id).filter(Boolean));
    // 基线尾部分数（用于给追加项定一个「严格低于全部基线」的量级）
    const baseTail = Number(merged[merged.length - 1].score);
    const baseCeil = Math.min(...merged.map((e) => Number(e.score) || 0));
    const floor = Number.isFinite(baseCeil) ? Math.min(baseCeil, baseTail) : 1 / (rrfK + 1);
    const added = [];
    for (const hit of prfExtraHits) {
      const id = hit && hit.item && hit.item.id;
      if (!id || haveIds.has(id)) continue;
      haveIds.add(id);
      added.push({
        item: hit.item,
        // 严格低于基线的最低分：保证不参与头部竞争，只补成员
        score: floor * 0.5 * (1 - added.length / (prfExtraHits.length + 1)),
        reasons: ["prf-union"],
      });
    }
    if (added.length > 0) {
      merged = [...merged, ...added];
      prfUnionN = added.length;
    }
    if (prfInfo) {
      prfInfo.unionAdded = prfUnionN;
      prfInfo.baseN = merged.length - prfUnionN;
      if (typeof options.onPrf === "function") { try { options.onPrf(prfInfo); } catch {} }
    }
  }
  if (recencyWeight > 0 && merged.length > 1) {
    merged = merged
      .map((entry) => ({
        ...entry,
        score: entry.score * (1 - recencyWeight + recencyWeight * recencyOf(entry.item, now)),
      }))
      .sort((a, b) => b.score - a.score);
  }
  if (merged.length <= 1) return merged;

  // MMR：向量召回的近重复条目在 400 token 预算下很贵，先降冗余再截断。
  const lambda = Number.isFinite(options.mmrLambda) ? Math.min(1, Math.max(0, options.mmrLambda)) : DEFAULT_MMR_LAMBDA;
  const intentRerank = options.intentRerank !== false;
  // v3.3：**保留 MMR**，只缩小它的输入规模。
  //
  // 教训：v2.3 在 k>150 时直接跳过 MMR 走廉价去重，性能是快了 20 倍，
  // 但 final1 全量实测 M01 从 49.4% 掉到 46.8% —— **去冗余被换成了「同开头去重」，
  // 近重复条目重新挤进块，把有价值的条目挤掉了**。性能不能拿分数换。
  // 正确做法：MMR 的输入截到 trimForMmr 的 cap（k*2，硬上限 400），
  // 复杂度从 O(3600³) 降到 O(400³)，仍保留多样性收益。
  const limited = lambda >= 1
    ? merged.slice(0, k)
    : mmr(trimForMmr(merged, k, prfUnionN), lambda).slice(0, k);
  // 修复（第三轮 P0-2）：**先过精度闸门，再做意图重排**。
  //
  // 病灶：旧顺序是 rerank → floor，而 applyIntentRerank 会把「命中建议词且分数 ≥ 0.4·top」
  // 的条目**整体提到数组首位**，于是 applyPrecisionFloor 拿到的 entries[0] 不再是真正的 top1 ——
  // 有效阈值从 0.45·top 掉到 0.4×0.45·top = 0.18·top，**闸门放松 2.5 倍**。
  // 实测同一批候选：
  //   [1.00][0.45][0.44][0.30]，query=「下周出差要注意什么」，floor=0.45
  //   旧顺序 → [0.45, 1.00, 0.44, 0.30]（4 条全留）
  //   新顺序 → [1.00, 0.45]（2 条）
  // 生产默认全中：embedIntentRerank=true + blockPrecisionFloor=0.45。
  //
  // 职责分离：重排只改**顺序**，闸门只改**成员**。
  const gated = applyPrecisionFloor(limited, precisionFloor);
  return intentRerank ? applyIntentRerank(query, gated) : gated;
}

/**
 * 混合检索（异步版：需要先把 query 向量化）。
 * @param {import('./store.js').MemoryStore} store
 * @param {string} query
 * @param {{ k?: number, scopes?: string[], embed?: (texts: string[]) => Promise<number[][]>, weight?: number, minScore?: number, fusion?: 'rrf'|'weighted', rrfK?: number, mmrLambda?: number }} [options]
 */
export async function hybridSearch(store, query, options = {}) {
  if (typeof options.embed !== "function") {
    return hybridSearchWithVector(store, query, options);
  }
  let queryVector = Array.isArray(options.queryVector) ? options.queryVector : null;
  if (!queryVector) {
    try {
      const vectors = await options.embed([query]);
      queryVector = Array.isArray(vectors?.[0]) ? vectors[0] : null;
    } catch {
      queryVector = null;
    }
  }
  return hybridSearchWithVector(store, query, { ...options, queryVector });
}
/**
 * 双路检索（S1）：短期路 + 长期路，各取 topK 后按 RRF 名次融合。
 *
 * 为什么按「条目性质」而不是单纯按时间切：
 * - 短期路只看近 N 天 + 未完成承诺，保证「明晚提醒我」这类近期约定不丢、不被久远噪声挤掉；
 * - 长期路全库扫描但去掉近期加权，专供跨度大的旧事实；摘要类条目也在这里纳入候选；
 * - 两路由调用方传入 already-scored 列表（沿用同一次向量计算），本函数只负责分组与融合。
 *
 * @param {{ recent?: Array, archive?: Array, weightRecent?: number, weightArchive?: number, rrfK?: number, k?: number }} input
 * @returns {Array<{item: object, score: number, reasons: string[]}>}
 */
export function fuseDualRoutes(input = {}) {
  const recent = Array.isArray(input.recent) ? input.recent : [];
  const archive = Array.isArray(input.archive) ? input.archive : [];
  const k = Number.isFinite(input.k) ? Math.max(1, Math.floor(input.k)) : 8;
  const rrfK = Number.isFinite(input.rrfK) ? Math.max(1, Math.floor(input.rrfK)) : DEFAULT_RRF_K;
  const wRecent = Number.isFinite(input.weightRecent) ? Math.max(0, input.weightRecent) : 0.6;
  const wArchive = Number.isFinite(input.weightArchive) ? Math.max(0, input.weightArchive) : 0.4;
  if (recent.length === 0 && archive.length === 0) return [];
  const merged = new Map();
  const add = (hit, rank, weight, tag) => {
    const id = hit?.item?.id;
    if (!id) return;
    const entry = merged.get(id) || { item: hit.item, score: 0, reasons: [] };
    entry.score += weight / (rrfK + rank);
    if (!entry.reasons.includes(tag)) entry.reasons.push(tag);
    merged.set(id, entry);
  };
  recent.forEach((hit, index) => add(hit, index + 1, wRecent, "recent"));
  archive.forEach((hit, index) => add(hit, index + 1, wArchive, "archive"));
  return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, k);
}

/** 近期路的时间窗：只保留 createdAt >= now - windowMs 的条目（原子条目），承诺类总是保留。 */
export function filterRecentHits(hits, now, windowMs) {
  const list = Array.isArray(hits) ? hits : [];
  if (!Number.isFinite(windowMs) || windowMs <= 0) return list;
  const floor = (Number.isFinite(now) ? now : Date.now()) - windowMs;
  return list.filter((hit) => {
    const item = hit?.item || {};
    const meta = item.meta && typeof item.meta === "object" ? item.meta : {};
    if (item.type === "commitment" && (!meta.status || meta.status === "open")) return true;
    if (Number.isFinite(meta.validFrom) && meta.validFrom >= floor) return true;
    return Number.isFinite(item.createdAt) ? item.createdAt >= floor : true;
  });
}
/**
 * 把子句级检索作为第三条路并入 RRF。
 *
 * 为什么用 RRF 而不是线性加权：子句路的分是 BM25 量纲，词面路混了类型/时间先验，
 * 向量路是余弦 —— 三者无法用同一套权重调稳。RRF 只看名次，天然免疫量纲差异
 * （与 fuseDualRoutes 同一套做法），接线时只要给对权重即可。
 *
 * @param {Array<{item: object, score: number}>} base 现有词面+向量（或双路融合后）结果
 * @param {Array<{item: object, score: number, bestClause?: string, matchedClauses?: string[]}>} clauseHits searchClauses 的结果
 * @param {{ k?: number, rrfK?: number, weight?: number, clauseWeight?: number }} [options]
 * @returns {Array<{item: object, score: number, reasons: string[], clause?: string, clauses?: string[]}>}
 */
export function fuseClauseRoute(base, clauseHits, options = {}) {
  const baseEntries = Array.isArray(base) ? base : [];
  const clauseEntries = Array.isArray(clauseHits) ? clauseHits : [];
  const k = Number.isFinite(options.k) ? Math.max(1, Math.floor(options.k)) : 8;
  const rrfK = Number.isFinite(options.rrfK) ? Math.max(1, Math.floor(options.rrfK)) : DEFAULT_RRF_K;
  const weight = Number.isFinite(options.weight) ? Math.max(0, options.weight) : 1;
  const clauseWeight = Number.isFinite(options.clauseWeight) ? Math.max(0, options.clauseWeight) : DEFAULT_CLAUSE_WEIGHT;
  if (baseEntries.length === 0 && clauseEntries.length === 0) return [];

  const merged = new Map();
  const add = (hit, rank, routeWeight, tag) => {
    const id = hit?.item?.id;
    if (!id) return;
    const entry = merged.get(id) || { item: hit.item, score: 0, reasons: [] };
    entry.score += routeWeight / (rrfK + rank);
    if (!entry.reasons.includes(tag)) entry.reasons.push(tag);
    merged.set(id, entry);
  };
  baseEntries.forEach((hit, index) => add(hit, index + 1, weight, "base"));
  clauseEntries.forEach((hit, index) => {
    add(hit, index + 1, clauseWeight, "clause");
    // clause 字段透传给渲染层：同一父条目可能被两路同时命中，
    // 取子句路里名次最靠前的那个片段作为"最佳片段"（第一次写入即最靠前）。
    const entry = merged.get(hit?.item?.id);
    if (!entry) return;
    if (typeof hit.bestClause === "string" && hit.bestClause && entry.clause === undefined) {
      entry.clause = hit.bestClause;
    }
    if (Array.isArray(hit.matchedClauses) && hit.matchedClauses.length > 0 && !entry.clauses) {
      entry.clauses = [...hit.matchedClauses];
    }
  });
  return [...merged.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map((entry) => {
      const out = { item: entry.item, score: entry.score, reasons: entry.reasons };
      if (typeof entry.clause === "string") out.clause = entry.clause;
      if (Array.isArray(entry.clauses)) out.clauses = entry.clauses;
      return out;
    });
}