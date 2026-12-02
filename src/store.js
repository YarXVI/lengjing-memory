/**
 * store.js — JSONL 持久化 + 内存倒排索引的记忆仓库（纯 ESM，零依赖）。
 * 契约：M0-CONTRACT.md store.js 一节。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { tokenize } from "./tokenize.js";
import { scoreItem, mmr, itemTokens } from "./retrieve.js";
import { synonymsFor } from "./synonyms.js";
import { normalizeQueryTokens } from "./synonyms.js";
// v3.17（噪声方向 1）：候选共现门槛要区分「实词」与「弱词」，弱词不计入共现。
import { isWeakQueryToken } from "./synonyms.js";
import { CLAUSE_DEFAULTS, clauseEntriesOf, shouldIndexClauses } from "./clause-index.js";

const MEMORY_TYPES = Object.freeze([
  "profile",
  "relationship",
  "episodic",
  "semantic",
  "affective",
  "procedural",
  "commitment",
]);
const TYPE_SET = new Set(MEMORY_TYPES);

/**
 * Date 的有效上限（毫秒）。超出后 `new Date(v).toISOString()` 抛 RangeError。
 * @see https://tc39.es/ecma262/#sec-time-values-and-time-range （±8.64e15）
 */
const MAX_DATE_MS = 8.64e15;
const STATUSES = new Set(["active", "superseded", "forgotten"]);
const MAX_SUMMARY_CHARS = 120;
const DEFAULT_MAX_LINES = 20000;
/** 滞回倍数：行数超过 maxLines × 该倍数才压缩，避免“一超线就整库重写”的写放大。 */
const DEFAULT_COMPACT_THRESHOLD = 1.5;
/** access 计数合并落盘延迟：同一 id 在窗口内多次访问只写一行（默认 30s）。 */
const DEFAULT_ACCESS_WRITE_DELAY_MS = 30000;
/**
 * 遗忘后「延迟合并 compact」的去抖窗口（毫秒）。
 *
 * 为什么可以延迟 —— 隐私不靠这一步：
 *   forget() 里 **同步**做了两件事：① 把 tombstone 追加进 items.jsonl（append-only 日志的最后一行
 *   就是最新状态）；② _applyUpsert 把内存条目原地换成不含正文的 tombstone（content 清空、
 *   倒排/问法/子句索引全部摘除）。所以 get() / search() / list() / searchClauses() 这些读路径
 *   从 forget() 返回的那一刻起就**再也取不到原文**。compact 只负责把磁盘上历史 append 行里的
 *   原文重写掉 —— 那是「还没清理」，不是「还能读到」。因此迟几百毫秒做，不改变隐私语义。
 *
 * 为什么必须去抖 —— 否则批量删除是 O(K×N) 磁盘 IO：
 *   addCandidate 的 cross-type promote（index.js 每条候选都可能 forget 掉一个 twin）、
 *   consolidate 的批量清理、rollup 溢出裁剪，都会在**一个循环里连续 forget 几十上百条**。
 *   每条 forget 都同步 compact 的话，每次都要把 items.jsonl + access.jsonl + vectors.jsonl
 *   **三份全量文件**重写一遍。实测（5000 条库、100 次 forget）：逐条 compact = 5.4s、
 *   RSS 峰值 +183MB、100 次整库重写；合并成 1 次后同样的操作只花几十毫秒、1 次重写。
 *
 * 200ms 的取值：覆盖一次「候选循环 / 一批整理」的连续 forget（实测单条 forget 约 0.2ms，
 * 100 条不到 50ms），同时短到「人感觉不出磁盘清理被推迟」。
 */
const DEFAULT_FORGET_COMPACT_DELAY_MS = 200;

function clamp01(value, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/**
 * 子句索引的"文本签名"：用来判断一条记忆的正文是否变过。
 * 用 summary+content 的原文而不是长度/哈希，是因为它最直接、且比较成本与切分比可忽略。
 * @param {object} item
 */
function clauseSignatureOf(item) {
  return String(item?.summary ?? "") + "\u0000" + String(item?.content ?? "");
}

/** 子句切分参数的归一化：非法值一律回落到契约默认值，避免把 NaN 传进切分器。 */
function normalizeClauseOptions(options) {
  const value = options && typeof options === "object" ? options : {};
  const pick = (key, fallback) => (Number.isFinite(value[key]) ? Math.max(1, Math.floor(value[key])) : fallback);
  return {
    maxChars: pick("maxChars", CLAUSE_DEFAULTS.maxChars),
    maxClauses: pick("maxClauses", CLAUSE_DEFAULTS.maxClauses),
    minChars: pick("minChars", CLAUSE_DEFAULTS.minChars),
    indexMinChars: Number.isFinite(value.indexMinChars)
      ? Math.max(0, Math.floor(value.indexMinChars))
      : CLAUSE_DEFAULTS.indexMinChars,
  };
}

function clipSummary(text) {
  const value = String(text).replace(/\s+/gu, " ").trim();
  if (value.length <= MAX_SUMMARY_CHARS) return value;
  return value.slice(0, MAX_SUMMARY_CHARS - 1) + "…";
}

function normalizeSource(source) {
  const src = source && typeof source === "object" ? source : {};
  return {
    kind: typeof src.kind === "string" ? src.kind : "user",
    ref: typeof src.ref === "string" ? src.ref : "",
  };
}

function cloneItem(item) {
  return {
    ...item,
    entities: [...(item.entities || [])],
    keywords: [...(item.keywords || [])],
    source: { ...(item.source || {}) },
    meta: { ...(item.meta || {}) },
  };
}

/**
 * 文本规范化（v0.8.0，D1）：trim + 折叠空白 + 全角转半角 + 去结尾标点。
 *
 * 只用于「判断两条是不是同一句话」，不用于检索 —— 所以不折大小写、
 * 不做同义词替换（那会改变用户原话）。
 * @param {string} text
 * @returns {string}
 */
export function normalizeText(text) {
  let value = String(text || "");
  if (!value) return "";
  // 全角 → 半角（仅 ASCII 区间，中文全角标点单独处理）
  value = value.replace(/[\uFF01-\uFF5E]/gu, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  value = value.replace(/\u3000/gu, " ");
  value = value.replace(/\s+/gu, " ").trim();
  // 空白归一（I4）：中文没有词边界，所以**仅空白不同**必须判为同一句——
  // 但英文/数字之间的空格是语义的一部分（"hello world" 抹成 "helloworld" 会误判），
  // 所以只删「两侧都不是拉丁字母/数字」的空格。
  value = value.replace(/\s/gu, (ch, offset) => {
    const prev = value[offset - 1] || "";
    const next = value[offset + 1] || "";
    const latin = /[A-Za-z0-9]/u;
    return latin.test(prev) && latin.test(next) ? " " : "";
  });
  // 去结尾标点（中英文都算）：只去**结尾**，句子中间的标点保留
  value = value.replace(/[。！？，、；：…\.,!?;:]+$/gu, "").trim();
  return value;
}

/**
 * 内容决定的确定性 id 后缀（8 位十六进制）。
 *
 * 动机（评测实测）：旧实现用 crypto.randomBytes，id 会被渲染进 prompt，
 * 同配置重跑 417 题 prompt_sha256 0/417 相同、pass/fail 翻转 13.2%。
 * 现在 hash = sha256(source.ref \0 规范化 summary \0 规范化 content \0 [碰撞序号])。
 * 同输入序列 → 同 id 序列；真实宿主里 ts 部分本就不同，几乎不会碰撞。
 * @param {object} partial
 * @param {number} [seq] 碰撞序号；0 表示首次尝试（不入 hash，保持最常见路径的 id 只由内容决定）
 */
function contentHash8(partial, seq = 0) {
  const ref = typeof partial?.source?.ref === "string" ? partial.source.ref : "";
  const parts = [ref, normalizeText(partial?.summary ?? ""), normalizeText(partial?.content ?? "")];
  if (seq > 0) parts.push(String(seq));
  return crypto.createHash("sha256").update(parts.join("\u0000"), "utf8").digest("hex").slice(0, 8);
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.id !== "string" || raw.id.length === 0) return null;
  const content = typeof raw.content === "string" ? raw.content : "";
  if (!content.trim()) return null;
  // 修复 23：负时间戳（时间回拨/损坏）不合法，回退 now，否则污染时间排序与衰减路径。
  // 修复（第三轮）：同时要有**上界** —— Date 的有效范围是 ±8.64e15 毫秒，
  // 超出后 new Date(v).toISOString() 会抛 RangeError: Invalid time value。
  // 走同步/导入进来的记录可以带任意大数（sync 只校验顶层 updatedAt/createdAt 的有限性）。
  const createdAt = Number.isFinite(raw.createdAt) && raw.createdAt > 0 && Math.abs(raw.createdAt) <= MAX_DATE_MS
    ? raw.createdAt
    : Date.now();
  const summary =
    typeof raw.summary === "string" && raw.summary.trim() ? clipSummary(raw.summary) : clipSummary(content);
  return {
    id: raw.id,
    type: TYPE_SET.has(raw.type) ? raw.type : "semantic",
    content,
    summary,
    entities: Array.isArray(raw.entities) ? raw.entities.map(String).slice(0, 32) : [],
    keywords: Array.isArray(raw.keywords) ? raw.keywords.map(String).slice(0, 32) : [],
    importance: clamp01(raw.importance, 0.5),
    confidence: clamp01(raw.confidence, 0.7),
    source: normalizeSource(raw.source),
    status: STATUSES.has(raw.status) ? raw.status : "active",
    createdAt,
    updatedAt: Number.isFinite(raw.updatedAt) && raw.updatedAt > 0 && Math.abs(raw.updatedAt) <= MAX_DATE_MS
      ? raw.updatedAt
      : createdAt,
    lastAccess: Number.isFinite(raw.lastAccess) ? raw.lastAccess : 0,
    accessCount: Number.isFinite(raw.accessCount) ? Math.max(0, Math.floor(raw.accessCount)) : 0,
    // v3.16：**doc2query 问法要落库**。
    //
    // 病灶（本轮实测）：此前 index.js 把问法挂到 candidate.indexText 上，
    // 但 normalizeItem 是字段白名单，indexText/questions 在这里被丢掉，
    // 于是 retrieve.js 里读 item.indexText / item.questions 的两段是**死分支**，
    // 离线库 3312 条 upsert 里这两个字段 0 条 —— 「v3.14 的 doc2query 沉默无效」
    // 的真正原因是它从未存在过，而不是实现不好。
    //
    // 这里只做**持久化**，不做倒排融合：问法单独放字段，供检索层建独立召回路
    // （src/hybrid.js 的 qRoute），**不并进 itemTokens** —— 并进原文倒排实测 posting
    // 涨 3.86x、最长 posting 345→2776、idf 谱系被压扁，得不偿失。
    //
    // 上限放在这里而不是调用方：问法从 LLM 来，长度不可控，落库前一律截断。
    questions: Array.isArray(raw.questions)
      ? raw.questions.map((q) => String(q || "").trim()).filter(Boolean).slice(0, 4).map((q) => (q.length > 40 ? q.slice(0, 40) : q))
      : [],
    indexText: typeof raw.indexText === "string" ? raw.indexText.slice(0, 512) : "",
    meta: raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta) ? { ...raw.meta } : {},
  };
}

/**
 * 记忆作用域：默认 user:local（跨入口共享的个人记忆），
 * session:<id> 只给会话摘要用，group:<gid> 给 QQ 群隔离用。
 */
export const DEFAULT_SCOPE = "user:local";

/** @param {object} item @returns {string} */
export function scopeOf(item) {
  const scope = item?.meta?.scope;
  return typeof scope === "string" && scope.trim() ? scope : DEFAULT_SCOPE;
}

const SHARED_STORES = new Map();

/**
 * 同一进程里按目录复用同一个 MemoryStore：DSH 插件与 QQbot 插件共享索引，
 * 否则两个实例各持一份内存索引，写入互相看不见。
 * @param {{ dir: string, maxLines?: number, compactThreshold?: number }} options
 * @returns {MemoryStore}
 */
export function sharedStore(options = {}) {
  const dir = options?.dir;
  if (typeof dir !== "string" || !dir) throw new TypeError("sharedStore requires { dir }");
  /**
   * 修复 N5：key 只在 **Windows** 折叠大小写。
   *
   * 病灶（原写法 path.resolve(dir).toLowerCase()）：Linux/macOS 是大小写敏感的文件系统，
   * /data/Memory 与 /data/memory 是两个**不同**的库。一律 toLowerCase 会把它们合并成同一个
   * 共享实例 —— 两个库的内容在内存里串在一起，写盘却各写各的，数据错乱级别。
   * Windows 上折叠是正确的：NTFS 默认大小写不敏感，同一目录的不同写法必须命中同一实例。
   */
  const resolved = path.resolve(dir);
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  let store = SHARED_STORES.get(key);
  if (!store) {
    store = new MemoryStore(options);
    SHARED_STORES.set(key, store);
    return store;
  }
  /**
   * 修复 N4：**后加载实例的构造选项此前被静默忽略**。
   *
   * 场景：DSH 插件与 QQbot 插件指向同一个 dataDir，但 maxLines / compactThreshold /
   * clauseOptions 可能不同（各自配置）。旧写法直接返回已有实例，后者的配置被无声丢弃 ——
   * 用户改了面板里的最大行数，实际却按第一个加载者的值在跑，而且没有任何日志。
   * 现在：**明确冲突时报出来**（不改变谁赢，只让「谁先加载谁生效」这件事可见）。
   *
   * 为什么不直接重建实例：store 已 init、持有打开的文件与索引，重建会丢掉内存态。
   */
  try {
    const conflicts = [];
    if (Number.isFinite(options?.maxLines) && Number.isFinite(store.maxLines) && options.maxLines !== store.maxLines) {
      conflicts.push("maxLines " + options.maxLines + " (in use: " + store.maxLines + ")");
    }
    if (Number.isFinite(options?.compactThreshold) && Number.isFinite(store.compactThreshold)
        && options.compactThreshold !== store.compactThreshold) {
      conflicts.push("compactThreshold " + options.compactThreshold + " (in use: " + store.compactThreshold + ")");
    }
    const wanted = options?.clauseOptions;
    if (wanted && typeof wanted === "object" && store._clauseOptions) {
      for (const clauseKey of ["maxChars", "maxClauses", "minChars", "indexMinChars"]) {
        if (Number.isFinite(wanted[clauseKey]) && Number.isFinite(store._clauseOptions[clauseKey])
            && wanted[clauseKey] !== store._clauseOptions[clauseKey]) {
          conflicts.push("clauseOptions." + clauseKey + " " + wanted[clauseKey] + " (in use: " + store._clauseOptions[clauseKey] + ")");
        }
      }
    }
    if (conflicts.length > 0) {
      const warnLog = options?.logger;
      if (warnLog && typeof warnLog.warn === "function") {
        warnLog.warn("[companion-memory] sharedStore: 复用已存在的实例，本次传入的构造选项被忽略（谁先加载谁生效）：" + conflicts.join("; "), {
          dir: resolved,
          conflicts,
        });
      }
      store._sharedOptionConflicts = conflicts;
    }
  } catch {}
  return store;
}

/** 关闭并清空共享实例（测试用）。 */
export function closeSharedStores() {
  for (const store of SHARED_STORES.values()) {
    try { store.close(); } catch {}
  }
  SHARED_STORES.clear();
}

/**
 * 记忆仓库：内存 Map + 倒排索引，items.jsonl 追加写入并支持 replay/压缩。
 */
export class MemoryStore {
  /**
   * @param {{ dir: string, maxLines?: number, compactThreshold?: number, accessWriteDelayMs?: number,
   *   compactOnForget?: boolean, forgetCompactDelayMs?: number }} options
   *   dir 为数据目录；maxLines 为目标行数（默认 20000）；compactThreshold 为滞回倍数（默认 1.5）；
   *   accessWriteDelayMs 为访问计数的合并落盘延迟（默认 30s，0=立即落盘）；
   *   compactOnForget 为遗忘后是否清理磁盘（默认 true：延迟合并；false：完全不管，调用方自己 compact）；
   *   forgetCompactDelayMs 为遗忘清理的去抖窗口（默认 200ms，0=遗忘时立即同步 compact）。
   */
  constructor(options = {}) {
    const { dir, maxLines = DEFAULT_MAX_LINES, compactThreshold = DEFAULT_COMPACT_THRESHOLD } = options;
    if (typeof dir !== "string" || dir.length === 0) {
      throw new TypeError("MemoryStore requires { dir }");
    }
    this.dir = dir;
    // 只读闸门（评测规则 3：retrieve 必须只读）。
    // 由桥在 retrieve 前后 setReadOnly(true/false) 切换；见 _append / flushAccess 的检查。
    this._readOnly = false;
    // 落盘写序号（见 _afterWrite）。
    this.writeSerial = 0;
    // v0.8.3：目录在构造时就建好，_append 不再逐条 mkdir。
    // 失败不抛 —— 有些调用方传的是「稍后才创建」的路径，init() 会再兜一次。
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    this.filePath = path.join(dir, "items.jsonl");
    // 改进 1（架构计划）：访问计数拆到独立文件。
    // 实测：flushAccess 每次合并都把「完整 item（含 512 个 float）」追加一遍 ——
    // 200 次访问写 878 KB（单条 4498 字节），是写放大最大的来源（m01p13-s1 实测 6.5×）。
    // 而 accessCount/lastAccess 是软状态：丢了只影响排序权重，不影响任何事实。
    // 让可丢数据拖着不可丢数据一起写，是纯粹的浪费。
    this.accessPath = path.join(dir, "access.jsonl");
    /**
     * 向量独立落盘（v0.8.3，性能审计 P1-2）。
     *
     * 病灶：向量回填走 store.update，每条记忆**被完整重写一遍**（含 512 float 的整条 item），
     * 于是 ① 每条写盘 2 次（内容一次、向量一次）；② 每次都重建倒排/规范化/子句索引（这些字段没变）；
     * ③ lineCount 翻倍 → 14,420 条 + 14,420 次回填 = 28,840 行，**必然触发 compact 全库重写**。
     *
     * 现在：向量只写 vectors.jsonl（一行 {id, v}），init 时按 id 挂回。
     * items.jsonl 不再因为「补向量」而多出一行。
     */
    this.vectorsPath = path.join(dir, "vectors.jsonl");
    this.maxLines = Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : DEFAULT_MAX_LINES;
    this.compactThreshold = Number.isFinite(compactThreshold) && compactThreshold >= 1 ? compactThreshold : DEFAULT_COMPACT_THRESHOLD;
    this.accessWriteDelayMs = Number.isFinite(options.accessWriteDelayMs) && options.accessWriteDelayMs >= 0
      ? Math.floor(options.accessWriteDelayMs)
      : DEFAULT_ACCESS_WRITE_DELAY_MS;
    /**
     * 遗忘后是否 compact（v0.7.4 P1-2；v0.8.15 由「立即」改为「延迟合并」）。
     *
     * false：**完全不** compact，只追加 tombstone（既有语义，批量遗忘的调用方自己最后统一 compact）。
     * true（默认）：不再在 forget() 里同步整库重写，而是置 _compactDue + 起一个去抖定时器，
     *   窗口内连续的 forget 合并成**一次** compact（见 _scheduleForgetCompaction / flushCompaction）。
     *   隐私语义不变：tombstone 同步追加、内存正文同步清空，读路径立即看不到原文。
     */
    this.compactOnForget = options.compactOnForget !== false;
    /** 遗忘后 compact 的去抖窗口（毫秒；0 = 立即同步 compact，等价于 v0.7.x 的旧行为）。 */
    this.forgetCompactDelayMs = Number.isFinite(options.forgetCompactDelayMs) && options.forgetCompactDelayMs >= 0
      ? Math.floor(options.forgetCompactDelayMs)
      : DEFAULT_FORGET_COMPACT_DELAY_MS;
    /** 是否还有「已经遗忘、但磁盘还没重写」的挂起清理任务（flushCompaction 的判据，也进 stats）。 */
    this._compactDue = false;
    /** 去抖定时器句柄：非 null 表示窗口内已有一次排期，后续 forget 直接合并进去。 */
    this._compactTimer = null;
    /** 最近一次 compact 失败的结构化信息 {message, code, tmpPath, targetPath, at}；成功即清空。 */
    this._lastCompactError = null;
    /** compact 实际成功执行次数（面板/实测用：验证「N 次 forget 只 compact ≤3 次」）。 */
    this.compactCount = 0;
    /**
     * 诊断日志出口（v3.17，Cloud 报告缺陷 2/3）。
     * 宿主把 `ctx.logger` 包成 { info, warn, error } 传进来；缺省为 null（静默）。
     * 为什么必须有：init 的坏行跳过、compact 的三文件重写失败，此前都是**完全无信号**的
     * —— 面板只显示总条数，坏行进去了没人看得见。
     */
    this.logger = options.logger && typeof options.logger === "object" ? options.logger : null;
    /**
     * tombstone 的校验密钥（v0.7.7，KIMI v0.7.5 体检对 contentSha256 的批评）。
     *
     * 为什么不用裸 SHA-256：6 位数字密码只有 10^6 种可能，一次 sha256 约 1 μs，
     * **全表 1 秒内可还原**；手机号号段前缀固定，实际搜索空间约 10^9，GPU 分钟级。
     * 裸哈希对低熵秘密等于明文。
     *
     * 用 HMAC 而不是换更强哈希：这里要的是「本机内部一致性标记」，
     * 密钥只在本机、绝不上传、不进同步 —— 正是 HMAC 的语义（message authentication，
     * 不是 password hashing）。对端拿着 tombstone 也无法验证或还原。
     *
     * 密钥文件失败（只读盘/权限）时降级为「不写哈希字段」，而不是退回裸 sha256。
     */
    this.tombstoneKey = null;
    /**
     * 规范化文本索引（v0.8.0，开发计划 D1）。
     * 用途：让「完全相同」不依赖任何剪枝 —— 精确重复必须稳定命中，
     * 而不是靠倒排交集碰运气。
     * 键 = normalizeText(content)，值 = 该文本的 id 列表（active 才有意义，但保留全部以便复用）。
     */
    this._normById = new Map();
    /** normalizeText -> Set<id> */
    this._byNormalized = new Map();
    /**
     * type -> Set<id>：按类型的 id 集合索引（性能，v3.2x）。
     *
     * 病灶：`list({ type, ... })` 是**全表枚举**再 filter。几处热点因此把 limit 抬到
     * 500/2000/20000 来「保证不漏」：pin 段、实体扩展、到期事项扫描 —— 库越大越慢，
     * 而且它们的本意只是「某类型的最近 N 条」。
     *
     * 顺序契约：桶内 id 的迭代顺序必须与 `this.items` 的插入顺序一致，
     * 这样 `listByType(type, { limit })` 截断后的结果与 `list({ type, limit })` **完全相同**
     * （两者都是「保留最新的 limit 条」）。做法是：
     *   · 新 id 第一次进 items 时同时进桶（_applyUpsert 的顺序与 items.set 一致）；
     *   · 同类型的 update 不重排（容器是 Set，删了再加会跑到末尾，所以同类型时**什么都不做**）；
     *   · 类型变了 → 顺序不再可靠，置脏，下次查询/compact 时整表重建（类型变更极少）。
     *
     * 为什么不索引 status：status 会随 forget/supersede 变化，而 tombstone 仍要能被
     * `list({ status: null })` 列出 —— 把 status 拆成第二维索引只会增加维护面，
     * 而状态过滤本身是 O(1) 的字段比较。时间索引同理不做，见 list() 的注释。
     */
    this._byType = new Map();
    /** id -> type（摘除旧桶时不必回查 items，且能识别「类型变了」）。 */
    this._typeById = new Map();
    /** 增量维护失效标记（类型变更后置真），由 _ensureTypeIndex() 一次性重建。 */
    this._typeIndexDirty = false;
    this.items = new Map();
    this.lineCount = 0;
    /** init 阶段跳过的坏行数（v3.17 起进日志与面板，不再静默）。 */
    this.skippedLines = 0;
    /** _buildAccessPayload / _buildVectorsPayload 最近一次生成的行数（返回值用）。 */
    this._accessLineCount = 0;
    this._vectorLineCount = 0;
    this.closed = false;
    this.ready = false;
    /**
     * 修复 5：初始化失败状态。
     *
     * 病灶：index.js 的 `store.init().catch(...)` 只打一行 error，`ready` 照样 resolve，
     * 于是插件带着一个**半初始化的 store** 继续跑；如果失败发生在 `_rebuildClauseIndex()`
     * 之前，整个进程生命周期内子句检索都会静默失效（没有报错、没有信号）。
     * 现在：失败时置 this.initError，且 **绝不把 ready 置为 true**；
     * 子句/类型索引入口按「未就绪」返回空，而不是抛错把整条检索链路带崩。
     */
    this.initError = null;
    /**
     * 修复 5：子句索引是否可用。只有 `_rebuildClauseIndex()` 成功跑完才置真；
     * 构造后与 init 失败后都是 false。检索入口据此降级（返回空）而不是抛错。
     */
    this.clauseIndexReady = false;
    /** 修复 1：init 修复日志时丢弃的坏行数 / 是否补过结尾换行（stats 可观测，不静默）。 */
    this.repairedLines = 0;
    this.repairedTail = false;
    /** 修复 1：写入前末尾检查的廉价缓存（上一次落盘后的文件大小）。 */
    this._knownFileSize = -1;
    /** 修复 3：replay 遇到旧格式 `{op:"forget"}` 行时置真 → init 末尾 compact 把原文从磁盘清掉。 */
    this._legacyForgetReplayed = false;
    /** 修复 5：类型索引不可用的告警只打一次（检索热路径上不能刷日志）。 */
    this._warnedIndexUnavailable = false;
    this._tokens = new Map();
    this._postings = new Map();
    // v3.16：**问法倒排（独立于原文倒排）**。
    //
    // 为什么独立：问法天生是疑问句，高频虚词（什么/怎么/为什么/时候）会出现几千次。
    // 实测把问法并进 _postings 会让 posting 从 63,496 涨到 244,843（3.86x），
    // 最长 posting 从 "今天:345" 变 "什么:2776"，idf 谱系被压扁，反而掉分。
    // 独立倒排后两路各自算 idf、各自出名次，再用 RRF 融合 —— 实测（真实链路）
    // 89 道未进块题 top48 从 5 提到 18，全部 369 题 +14，全覆盖组一分不降。
    this._qTokens = new Map();
    this._qPostings = new Map();
    // 子句级二级索引（内存态）：只给长条目建，不落盘、不进 items.jsonl。
    // 为什么不复用 _postings：一级倒排是"条目 → token"，子句检索要的是"片段 → token"，
    // 两者粒度不同；混在一起会让 list()/search() 的候选集发生变化。
    this._clauseById = new Map();
    this._clausePostings = new Map();
    this._clauseDf = new Map();
    this._clauseCount = 0;
    /** 全部片段的 token 数之和，供 BM25 的 avgdl 与 stats 使用。 */
    this._clauseLenSum = 0;
    /** 子句切分参数：随 store 配置，避免每次检索都传一遍。 */
    this._clauseOptions = normalizeClauseOptions(options.clauseOptions);
    /** replay 阶段置真：期间不做增量建索引，init() 末尾一次性重建，避免"边读边建"重复分词。 */
    this._loading = false;
    this._pendingAccess = new Set();
    this._accessTimer = null;
  }

  /** 读取 items.jsonl 并按行 replay 重建状态；损坏行跳过，行数超阈值时压缩重写。 */
  async init() {
    // 修复 4（重复 init 不清零）：插件重载会对**同一个 store 实例**再调一次 init()。
    // lineCount / skippedLines 是累加量，不清零就会 200 → 400：
    //   · _shouldCompactBloat() 把「同一份日志读了两遍的行数」当成真实膨胀
    //     → init 期间直接整库 compact（实测每次重载写 9MB 条目 + 72MB 向量）；
    //   · stats().lineCount 也从 200 变成 400，面板数字直接骗人。
    // 清零放在读文件之前，且只影响本次统计 —— 「init 内部触发 compact」的既有逻辑不变。
    this.lineCount = 0;
    this.skippedLines = 0;
    this.repairedLines = 0;
    this.repairedTail = false;
    this._knownFileSize = -1;
    // 修复 3：重放标记每次 init 从零开始 —— 上次 compact 已把 forget 行从日志里清掉的话，
    // 这次不该再为它整库重写一次。
    this._legacyForgetReplayed = false;
    // 修复 5：允许本次 init 失败时重新打一次「索引不可用」告警。
    this._warnedIndexUnavailable = false;
    // 修复 5：init 开始就复位就绪态 —— 上次 init 失败后 ready 不能残留为真。
    this.ready = false;
    this.initError = null;
    this._loading = true;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      let raw = "";
      try {
        raw = fs.readFileSync(this.filePath, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      // replay 期间只建一级索引；子句索引在末尾用一次全量重建完成（同一份文本只分词一次）。
      /** 能 parse 且 _replay 认账的行原文（修复 1 重写文件时按它们重建，顺序不变）。 */
      const validLines = [];
      // 修复 11：所有 JSON.parse **成功**的行（含 _replay 返回 false 的未知 op / 空 content）。
      // 慢路径重写必须按它重建，而不是 validLines —— 否则「合法 JSON 但 replay 失败」的行
      // 会被整行删除（静默数据丢失），与「只剔除 parse 失败、不剔除未知 op」的前向兼容设计矛盾。
      const parsedLines = [];
      /** JSON.parse 失败的行数（真正的「坏行」；只剔除这些，不剔除未知 op 的合法 JSON）。 */
      let corruptLines = 0;
      try {
        if (raw) {
          for (const line of raw.split(/\r?\n/u)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            this.lineCount += 1;
            let record;
            try {
              record = JSON.parse(trimmed);
            } catch {
              this.skippedLines += 1;
              corruptLines += 1;
              continue;
            }
            // 修复 11：parse 成功的行无论 _replay 是否认账，都保留原样供慢路径重写。
            parsedLines.push(trimmed);
            if (!this._replay(record)) {
              this.skippedLines += 1;
              continue;
            }
            validLines.push(trimmed);
          }
        }
        // 修复 1（最高优先）：文件末尾半行会让**后续每一次写入永久损坏**。
        // 详见 _repairTrailingLine 的注释：必须在这里先修一次文件，而不是只跳过坏行。
        this._repairTrailingLine({ raw, corruptLines, validLines, parsedLines });
        // 修复 3 配套：旧日志里的 {op:"forget"} 已被 replay 成 tombstone，但磁盘上旧的
        // upsert 行仍留着被遗忘的原文 —— 必须 compact 一次才算真的「删掉」。
        // 这次 compact 是「隐私兜底」而非启动必需：失败只告警（磁盘上可能仍有原文），
        // 不阻断启动 —— 内存态已是 tombstone，检索/渲染看不到正文。
        if (this._legacyForgetReplayed) {
          this._info("init: legacy forget line(s) replayed; compacting to drop plaintext from log", {
            file: this.filePath,
          });
          try {
            this.compact();
          } catch (error) {
            this._warn("init: compact after replay-forget failed; plaintext may remain on disk", {
              file: this.filePath,
              error: String((error && error.message) || error),
            });
          }
        }
        if (this._shouldCompact() || this._shouldCompactBloat()) this.compact();
        // v3.17（Cloud 报告缺陷 2/3）：坏行此前只累加计数、**没有任何输出**，
        // 面板也看不到 —— 库静默丢条目而没人知道。现在至少进日志。
        if (this.skippedLines > 0) {
          this._warn("init skipped " + this.skippedLines + " unusable line(s)", {
            file: this.filePath,
            skippedLines: this.skippedLines,
            totalLines: this.lineCount,
            repairedLines: this.repairedLines,
          });
        }
      } finally {
        // 用 finally 复位：replay/compact 抛错时也必须退出"加载中"状态，
        // 否则之后所有 upsert 都会跳过子句索引，库会静默失去子句检索能力。
        this._loading = false;
      }
      this._attachAccess();
      // v0.8.3 P1-2：向量从独立文件挂回（顺序必须在 items replay 之后，否则找不到 id）。
      this._attachVectors();
      // 老库迁移：items.jsonl 里内嵌的向量搬到 vectors.jsonl，避免「外置只对新写入生效」。
      this._migrateInlineVectors();
      // 类型索引在 replay 期间是增量维护的；这里整表重建一次，恢复「桶序 = items 插入顺序」
      // 的截断契约（日志里只要出现过类型变更，增量状态就会被置脏）。
      this._rebuildTypeIndex();
      this._rebuildClauseIndex();
      this.ready = true;
      // v0.8.15：同一实例被重新 init（插件重载）时，可能还留着上一次生命周期里
      // 「已遗忘但磁盘没重写」的挂起清理（尤其是延迟 compact 失败过、flag 留在 true 的情形）。
      // init 是重载后唯一确定会发生的时机，趁它再排一次，别让清理只等到下一次 forget/close。
      if (this._compactDue && !this._compactTimer) this._scheduleForgetCompaction();
      return this;
    } catch (error) {
      // 修复 5：初始化失败 → 记录明确的失败状态，并保持 ready=false。
      // 调用方（index.js）只 catch 一行 error 也不至于让插件以为「store 可用」：
      // ready 为假 + initError 有值 + clauseIndexReady 为假，检索入口降级为空结果。
      this.initError = error;
      this.ready = false;
      this.clauseIndexReady = false;
      this._warn("init failed: store left uninitialized (ready=false)", {
        file: this.filePath,
        error: String((error && error.stack) || error).slice(0, 600),
      });
      throw error;
    } finally {
      this._loading = false;
    }
  }

  /**
   * 修复 1：修复 items.jsonl 的尾部/坏行（半行问题）。
   *
   * 病灶（实测）：append-only 日志如果最后一行只写了一半（断电 / 进程被杀 / 磁盘满），
   * init 只是「跳过坏行」而不修文件，而 `_append` 又是裸 `appendFileSync` ——
   * 下一条 add() 会**直接拼在半行后面**，两条合成一个坏 JSON；重启后同一个
   * `JSON.parse` 把它整条吞掉 → **新记录永久丢失**。
   * 这个缺陷只在「未触发 compact 的库」（小库/新库最常见）持续存在。
   *
   * 修复策略（两种都做，见 _append 的写入侧防御）：
   *   · 末尾缺换行、且最后一行其实是**完整 JSON**（只是没写结尾换行）→ 补一个 "\n"，
   *     一条记录都不丢；
   *   · 存在 JSON.parse 失败的行（含真正的半行）→ 按「合法行 + 换行」整库重写
   *     （tmp + 原子 rename），坏行被剔除，能 parse 的历史行原样保留、顺序不变。
   *
   * @param {{ raw?: string, corruptLines?: number, validLines?: string[] }} context
   * @returns {{ mode: string, dropped: number }|null} null 表示无需修复
   */
  _repairTrailingLine({ raw, corruptLines = 0, validLines = [], parsedLines = [] } = {}) {
    const tailBroken = typeof raw === "string" && raw.length > 0 && !raw.endsWith("\n");
    if (!tailBroken && !(corruptLines > 0)) return null;
    // 快速路径：只有「最后一条完整记录少写了换行」。补一个字节即可，零重写。
    if (tailBroken && corruptLines === 0) {
      try {
        fs.appendFileSync(this.filePath, "\n", "utf8");
        this.repairedTail = true;
        this._knownFileSize = -1;
        this._info("init repaired missing trailing newline (appended 1 byte)", {
          file: this.filePath,
          lines: this.lineCount,
        });
        return { mode: "append-newline", dropped: 0 };
      } catch (error) {
        // 补不上不阻断启动：写入侧（_ensureTrailingNewline）会在每次 append 前兜底。
        this._warn("init could not append trailing newline; append-side guard will handle it", {
          file: this.filePath,
          error: String((error && error.message) || error),
        });
        return { mode: "failed", dropped: 0 };
      }
    }
    // 慢路径：剔除 parse 失败的行，重写为「合法行 + 换行」。
    // 修复 11：按 parsedLines（所有 parse 成功的行）重建，而不是 validLines（只含 replay 成功的行）——
    // 未知 op / 空 content 的合法 JSON 会被 _replay 判 false，但它们不该被删。
    const rebuildLines = parsedLines.length > 0 ? parsedLines : validLines;
    const payload = rebuildLines.length > 0 ? rebuildLines.join("\n") + "\n" : "";
    const tmpPath = `${this.filePath}.repair.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmpPath, payload, "utf8");
      this._replaceFile(tmpPath, this.filePath);
    } catch (error) {
      // 修复失败不能静默，但也不能让整个库起不来：
      // 坏行/半行留着只会被 replay 继续跳过，而写入侧已有换行防御，不会再产生新坏行。
      // 例外：_replaceFile 保留了 tmp（error.tmpPath）时它是完整副本，不能删。
      if (!(error && error.tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
      this._warn("init failed to repair corrupt log; keeping original file", {
        file: this.filePath,
        tmp: tmpPath,
        corruptLines,
        error: String((error && error.message) || error),
      });
      return { mode: "failed", dropped: 0 };
    }
    this.repairedLines = Math.max(0, corruptLines | 0);
    this.repairedTail = true;
    // 文件已被重写为「合法行」：行数以磁盘为准，否则 _shouldCompact 会拿旧行数误判。
    this.lineCount = rebuildLines.length;
    this._knownFileSize = -1;
    this._info("init repaired corrupt log (rewrote valid lines)", {
      file: this.filePath,
      droppedLines: this.repairedLines,
      keptLines: validLines.length,
    });
    return { mode: "rewrite", dropped: this.repairedLines };
  }

  /**
   * 老库迁移（v0.8.3 P1-2）：把 items.jsonl 里内嵌的 `meta.embedding` 搬到 vectors.jsonl。
   *
   * 只做一次：迁移后 `vectors.jsonl` 里就有了这些 id，下次启动 _attachVectors 会挂回；
   * 而 items.jsonl 里的内嵌向量要等下一次 compact 才会真正消失（不影响正确性）。
   * @returns {number} 迁移条数
   */
  _migrateInlineVectors() {
    const rows = [];
    for (const item of this.items.values()) {
      const vector = item?.meta?.embedding;
      if (!Array.isArray(vector) || vector.length === 0) continue;
      // 已经在 vectors 文件里挂回来的（_attachVectors 只挂不回写的）也要补写一次，
      // 但如果这个 id 已经在 vectors.jsonl 里存在，重写无害（append + 最后一行生效）。
      rows.push({ id: item.id, v: vector });
    }
    if (rows.length === 0) return 0;
    try {
      const existed = fs.existsSync(this.vectorsPath);
      // 已有独立文件的库说明已经迁移过 —— 不做重复追加（避免每次启动都长一遍文件）
      if (existed && fs.statSync(this.vectorsPath).size > 0) return 0;
      fs.appendFileSync(this.vectorsPath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
      return rows.length;
    } catch { return 0; }
  }

  /**
   * 把 vectors.jsonl 里的向量挂回条目（v0.8.3 P1-2）。
   *
   * 顺序约束：必须在 items replay 之后调用（否则找不到 id）。
   * 容错：文件不存在（老库）直接返回；坏行跳过；同 id 多行取**最后一行**（与 append 语义一致）。
   * @returns {number} 挂回的条目数
   */
  _attachVectors() {
    let raw = "";
    try {
      raw = fs.readFileSync(this.vectorsPath, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return 0;
    }
    const last = new Map();
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec = null;
      try { rec = JSON.parse(trimmed); } catch { continue; }
      if (!rec || typeof rec.id !== "string" || !Array.isArray(rec.v) || rec.v.length === 0) continue;
      last.set(rec.id, rec.v);
    }
    let attached = 0;
    for (const [id, vector] of last) {
      const item = this.items.get(id);
      if (!item) continue;   // 条目已被删除/压缩掉：向量自然作废
      item.meta = { ...(item.meta || {}), embedding: vector };
      attached += 1;
    }
    return attached;
  }

  /**
   * 把 access.jsonl 里的访问计数挂回条目（改进 1）。
   * 顺序必须严格：先 replay items、再 attach access —— 反了就找不到 id。
   * 旧库没有这个文件时直接返回（计数仍内嵌在 items.jsonl 里，兼容）。
   * @returns {number} 挂回的条目数
   */
  _attachAccess() {
    let raw = "";
    try {
      raw = fs.readFileSync(this.accessPath, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return 0;
    }
    if (!raw) return 0;
    // 修复 24：access.jsonl 是 append 日志，同一 id 可能有多行（多次 flushAccess）。
    // 返回的「挂回条目数」应去重统计，而不是按行累加（否则被高估）。
    const attachedIds = new Set();
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec;
      try {
        rec = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!rec || typeof rec.id !== "string") continue;
      const item = this.items.get(rec.id);
      if (!item) continue;
      if (Number.isFinite(rec.accessCount)) item.accessCount = rec.accessCount;
      if (Number.isFinite(rec.lastAccess)) item.lastAccess = rec.lastAccess;
      attachedIds.add(rec.id);
    }
    return attachedIds.size;
  }

  _replay(record) {
    if (!record || typeof record !== "object") return false;
    if (record.op === "upsert") {
      const item = normalizeItem(record.item);
      if (!item) return false;
      this._applyUpsert(item);
      return true;
    }
    if (record.op === "forget") {
      if (typeof record.id !== "string") return false;
      this._applyForget(record.id, Number.isFinite(record.at) ? record.at : Date.now());
      return true;
    }
    return false;
  }

  _assertOpen() {
    if (this.closed) throw new Error("MemoryStore is closed");
  }

  /**
   * 维护规范化文本索引（D1）。同一条 id 的旧键必须先摘掉，否则文本被改写后会留下悬挂键。
   * @param {object} item
   */
  _indexNormalized(item) {
    if (!item || typeof item.id !== "string") return;
    const prev = this._normById.get(item.id);
    if (prev) {
      const set = this._byNormalized.get(prev);
      if (set) {
        set.delete(item.id);
        if (set.size === 0) this._byNormalized.delete(prev);
      }
      this._normById.delete(item.id);
    }
    const key = normalizeText(item.content);
    if (!key) return;
    this._normById.set(item.id, key);
    let set = this._byNormalized.get(key);
    if (!set) { set = new Set(); this._byNormalized.set(key, set); }
    set.add(item.id);
  }

  // ------------------------------------------------------------ 类型索引（性能）

  /**
   * 增量维护类型索引：id 第一次出现时入桶；同类型更新不重排；类型变更置脏。
   * @param {object} item
   */
  _indexType(item) {
    if (!item || typeof item.id !== "string") return;
    // 已经脏了就不再逐条维护（增量状态不可信），等 _ensureTypeIndex() 整表重建。
    if (this._typeIndexDirty) return;
    const prev = this._typeById.get(item.id);
    if (prev === item.type) return;
    if (prev !== undefined) {
      // 类型变更：items 里该 id 的位置没变，但新桶只能追加到末尾 → 顺序契约被破坏。
      // 类型变更极罕见（update/adopt 改 type），整表重建比维护「有序重插」简单且安全。
      this._typeIndexDirty = true;
      return;
    }
    this._typeById.set(item.id, item.type);
    let bucket = this._byType.get(item.type);
    if (!bucket) {
      bucket = new Set();
      this._byType.set(item.type, bucket);
    }
    bucket.add(item.id);
  }

  /**
   * 整表重建类型索引（按 items 的插入顺序，恢复顺序契约）。
   * @returns {{types: number, ids: number}}
   */
  _rebuildTypeIndex() {
    this._byType.clear();
    this._typeById.clear();
    for (const item of this.items.values()) {
      if (!item || typeof item.id !== "string") continue;
      this._typeById.set(item.id, item.type);
      let bucket = this._byType.get(item.type);
      if (!bucket) {
        bucket = new Set();
        this._byType.set(item.type, bucket);
      }
      bucket.add(item.id);
    }
    this._typeIndexDirty = false;
    return { types: this._byType.size, ids: this._typeById.size };
  }

  /** 查询前确保索引可用（脏则重建一次）。 */
  _ensureTypeIndex() {
    if (this._typeIndexDirty) this._rebuildTypeIndex();
    return this._byType;
  }

  /**
   * 按类型列出记忆并返回**内部引用**（不 clone），语义与 `listRefs({ type, ... })` 完全一致，
   * 但走类型索引，不做全表枚举。
   *
   * 等价性契约（重要）：返回的条目集合、顺序、截断规则与 `listRefs({ type, ...options })` 相同 ——
   * 都是「按 items 插入顺序匹配，超限时保留最新的 limit 条」。任何调用方都可以安全替换，
   * 检索结果不会因此改变。
   *
   * 用法（供 index.js 等调用点）：
   *   · 原 `store.list({ type: 'commitment', status: 'active', limit: 3000 }).filter(...)`
   *     → `store.listByType('commitment', { status: 'active', limit: 3000 }).filter(...)`
   *   · 原 `store.list({ status: 'active', limit: 500 }).filter((x) => x.type === 'profile')`
   *     → `store.listByType('profile', { status: 'active', limit: 500 })`
   *
   * @param {string} type
   * @param {{ status?: string|null, limit?: number, scopes?: string[] }} [options]
   *   status=null/"*" 表示不过滤（与 list/listRefs 一致）。
   * @returns {object[]}
   */
  listRefsByType(type, options = {}) {
    if (typeof type !== "string" || !type) return [];
    // 修复 5：init 失败（或从未成功跑完）时，类型索引/内存条目可能只建了一半 ——
    // 这里返回空数组而不是抛错：插件会带着半初始化的 store 继续跑，
    // 检索热路径（pin 段、实体扩展、到期扫描）宁可少几条记忆，也不能把整条链路带崩。
    // 告警只打一次，避免高频检索把日志刷爆。
    if (!this.clauseIndexReady) {
      if (!this._warnedIndexUnavailable) {
        this._warnedIndexUnavailable = true;
        this._warn("type index unavailable (store not fully initialized); returning empty list", {
          type,
          ready: this.ready,
          initError: String((this.initError && this.initError.message) || ""),
        });
      }
      return [];
    }
    const { status = "active", limit = 1000, scopes } = options;
    const buckets = this._ensureTypeIndex();
    const bucket = buckets.get(type);
    if (!bucket || bucket.size === 0) return [];
    const matchAllStatus = status === null || status === undefined || status === "*";
    const scopeFilter = Array.isArray(scopes) && scopes.length > 0 ? new Set(scopes) : null;
    const matched = [];
    for (const id of bucket) {
      const item = this.items.get(id);
      if (!item) continue;
      if (!matchAllStatus && item.status !== status) continue;
      if (scopeFilter && !scopeFilter.has(scopeOf(item))) continue;
      matched.push(item);
    }
    // 截断规则与 listRefs 逐字一致：保留最新的 limit 条（桶序 = items 插入顺序）。
    return matched.length > limit ? matched.slice(matched.length - limit) : matched;
  }

  /**
   * 按类型列出记忆（深拷贝，调用方可安全修改）。语义等价于 `list({ type, ...options })`。
   * @param {string} type
   * @param {{ status?: string|null, limit?: number, scopes?: string[] }} [options]
   * @returns {object[]}
   */
  listByType(type, options = {}) {
    return this.listRefsByType(type, options).map(cloneItem);
  }

  /**
   * 条目自身的**词面原文 token**（不含同义词扩展）。
   *
   * 为什么单独一个方法：itemTokens() 是检索用的（含 synonymsFor 扩展），
   * 用它算 Jaccard 会把 union 撑大 —— 实测两条完全相同的文本只有 16/21 = 0.76，
   * 阈值 0.8 下永远判不成重复。去重的口径必须两边一致。
   * @param {object} item
   * @returns {Set<string>}
   */
  _plainTokensOf(item) {
    const set = new Set();
    if (!item || typeof item !== "object") return set;
    for (const token of tokenize(String(item.summary || "") + " " + String(item.content || ""))) set.add(token);
    for (const extra of [...(item.entities || []), ...(item.keywords || [])]) {
      for (const token of tokenize(String(extra))) set.add(token);
    }
    return set;
  }

  _removeFromIndex(id) {
    const tokens = this._tokens.get(id);
    if (!tokens) return;
    for (const token of tokens) {
      const posting = this._postings.get(token);
      if (!posting) continue;
      posting.delete(id);
      if (posting.size === 0) this._postings.delete(token);
    }
    this._tokens.delete(id);
  }

  /** 移除一条记忆的问法倒排（v3.16）。与 _removeFromIndex 分开调用点，但语义一致。 */
  _removeFromQIndex(id) {
    const tokens = this._qTokens.get(id);
    if (!tokens) {
      this._qTokens.delete(id);
      return;
    }
    for (const token of tokens) {
      const posting = this._qPostings.get(token);
      if (!posting) continue;
      posting.delete(id);
      if (posting.size === 0) this._qPostings.delete(token);
    }
    this._qTokens.delete(id);
  }

  /** 把一条记忆的「问法文本」建进独立倒排（v3.16）。没有问法就什么都不做。 */
  _indexQuestions(item) {
    this._removeFromQIndex(item.id);
    // 4 条问法拼成一份索引文本；canonical/indexText 有的话一并算（它比原文更「规整」）
    // v3.16.3：**只吃 questions，不吃 indexText**。
    //
    // 实测（dqaudit）：indexText 装的是 canonical（模型重写的规整事实），
    // 它含绝对日期 1827/3240 条（questions 只有 878 且真泄漏 0），
    // 而且它的长句会把问法的 idf 谱系压平 —— 删掉后 89 道未进块题 top48 从 13 → 16。
    // 所以问法倒排的语料**只该是「它能回答的问题」**，不该混进另一份重写文本。
    const parts = [];
    if (Array.isArray(item.questions)) for (const q of item.questions) parts.push(String(q || ""));
    const text = parts.join(" ").trim();
    if (!text) return;
    const tokens = new Set(tokenize(text));
    if (tokens.size === 0) return;
    this._qTokens.set(item.id, tokens);
    for (const token of tokens) {
      let posting = this._qPostings.get(token);
      if (!posting) {
        posting = new Set();
        this._qPostings.set(token, posting);
      }
      posting.add(item.id);
    }
  }

  _applyUpsert(item) {
    this._removeFromIndex(item.id);
    this._removeFromQIndex(item.id);
    this._indexNormalized(item);
    // 类型索引：必须在 items.set 之前（新 id 的入桶顺序要与 Map 的插入顺序一致）。
    this._indexType(item);
    this.items.set(item.id, item);
    // 只有 active 进倒排：forgotten / superseded 都不该再被检索到。
    if (item.status !== "active") {
      this._removeClauseIndex(item.id);
      return;
    }
    const tokens = itemTokens(item);
    this._tokens.set(item.id, tokens);
    for (const token of tokens) {
      let posting = this._postings.get(token);
      if (!posting) {
        posting = new Set();
        this._postings.set(token, posting);
      }
      posting.add(item.id);
    }
    // v3.16：问法单独建一份倒排。**不进 itemTokens** ——
    // itemTokens 同时被 store.findNearDuplicate 与 MMR 的 jaccard 复用，
    // 问法进去会让「问法相似」的两条记忆被判成近重复互相压制。
    this._indexQuestions(item);
    // replay 阶段不逐条建子句索引：init() 末尾会一次性重建，避免同一份文本被反复分词。
    if (!this._loading) {
      // recordAccess / 只改 importance 的 update 都会重走这里；文本没变就不必重新切分分词。
      const existing = this._clauseById.get(item.id);
      if (!existing || existing.sig !== clauseSignatureOf(item)) {
        this._removeClauseIndex(item.id);
        this._indexItemClauses(item);
      }
    }
  }

  _applyForget(id, at) {
    const current = this.items.get(id);
    if (!current) return;
    this._removeFromIndex(id);
    this._removeFromQIndex(id);
    this._removeClauseIndex(id);
    // 类型索引**刻意不动**：tombstone 仍属于原类型，而 status 是另一维过滤条件。
    // 从桶里删掉会让 `listByType(type, { status: null })` 少列已遗忘条目（与 list() 不一致），
    // 而重新入桶会排到末尾、破坏「桶序 = items 插入顺序」的截断契约。
    //
    // 修复 3：旧日志里的 {op:"forget"} 行**不能只改 status**。
    // 只置 status 的话：① `get()` 照样返回原文（隐私承诺在重启后被静默撤销）；
    // ② compact 会把这个「status=forgotten 但仍带正文」的条目原样写回 items.jsonl，
    // 于是「遗忘」在磁盘上被彻底撤回。实测：replay 后 get() 能取到原文，
    // compact 之后 items.jsonl 里仍能 grep 到原文。
    //
    // 现在与正式 forget() 生成同一种 tombstone（来源：同仓库另一版本
    // plugin_cur/src/store.js 的 _applyForget 已修过这条路径，这里保持行为一致）。
    const rawContent = String(current.content || "");
    const item = this._buildTombstone(current, at, "legacy-forget", this._contentHmac(rawContent));
    if (!item) {
      // 理论上不会发生（current 来自 normalizeItem，正文非空）。保留原条目并告警，
      // 至少不要把它从内存里「删掉」——那会让 Tombstone 的可追溯性一起消失。
      this._warn("replay forget: could not build tombstone, keeping original item", {
        id,
        file: this.filePath,
      });
      return;
    }
    // Map.set 已有 key 不改变迭代顺序，索引/截断契约与原来一致。
    this.items.set(id, item);
    // 日志里旧的 upsert 行仍含原文：init 末尾据此触发一次 compact，把原文真正从磁盘清掉。
    this._legacyForgetReplayed = true;
  }

  /**
   * 构造 tombstone（修复 3）：遗忘后**只保留可追溯元信息，不保留任何正文**。
   *
   * 为什么抽成一个方法：正式 `forget()` 与旧日志 replay（`{op:"forget"}`）必须产出
   * 同一种记录 —— 此前 replay 分支只把 status 改成 forgotten，正文原样留在内存与磁盘上，
   * 隐私承诺（「说忘掉就不在了」）在进程重启后失效。
   * 实现与同仓库另一版本 `plugin_cur/src/store.js` 的 `_buildTombstone` 对齐
   * （那个版本已经修过 replay 遗忘路径，这里保持行为一致）。
   *
   * 保留：id / type / createdAt / updatedAt / status / forgottenReason / forgottenAt
   *       contentHmac + hmacAlgo + contentLength（校验用，不可反推原文）
   * 清空：content / summary / entities / keywords / questions / indexText / meta.embedding
   *       meta.oldValue（supersede 时旧值正文截断后塞进**新条目**的 meta，
   *       不清它的话被遗忘的旧事实会从存活的新条目漏出来）
   *       meta.replacementSummary（同上，是旧摘要的副本）
   *
   * @param {object} current 现有条目
   * @param {number} at 遗忘时间戳
   * @param {string} [reason] 遗忘理由
   * @param {string|null} [digest] 原文的 HMAC（密钥不可用时为 null：宁可不写，也不写可爆破的裸哈希）
   * @returns {object|null} 规范化后的 tombstone；无法规范化时 null
   */
  _buildTombstone(current, at, reason, digest) {
    // 占位正文：normalizeItem 要求 content 非空，而这里要保证「正文没了」——
    // 用固定占位符而不是原文，占位符本身不含任何原文片段。
    const PLACEHOLDER = "[已遗忘]";
    const rawContent = String(current?.content || "");
    const meta = { ...(current?.meta || {}) };
    delete meta.embedding;
    delete meta.oldValue;
    delete meta.replacementSummary;
    meta.forgottenReason = reason || meta.forgottenReason || "unspecified";
    meta.forgottenAt = at;
    if (digest) {
      meta.contentHmac = digest;
      meta.hmacAlgo = "hmac-sha256";
    }
    meta.contentLength = rawContent.length;
    return normalizeItem({
      ...current,
      content: PLACEHOLDER,
      summary: PLACEHOLDER,
      entities: [],
      keywords: [],
      // 问法/索引文本也是原文的改写体：忘了正文却留着它们，等于半遗忘。
      questions: [],
      indexText: "",
      status: "forgotten",
      updatedAt: at,
      meta,
    });
  }

  _append(record) {
    // 只读闸门（评测规则 3：retrieve 必须只读）。
    // 桥在 retrieve 期间调 store.setReadOnly(true)，任何落盘写在这里直接拒绝，
    // 而不是靠调用方自觉 —— 后者已被证明会漏（memory_search 的 recordAccess）。
    if (this._readOnly) {
      const error = new Error('MemoryStore is read-only: refusing to append');
      error.code = 'READ_ONLY';
      throw error;
    }
    // v0.8.3（性能审计 P1-1）：mkdir 从**每条**移到一次。
    // 实测 2,000 轮 ingest 的 CPU profile：mkdir 占 19.5%（writeFileUtf8 43.7%），
    // 共约 8,600 次调用 —— 目录早就存在，每次仍然走完整路径解析。
    // 目录由构造函数与 init() 各保证一次，这里只 append。
    // v0.8.3 P1-2：主日志不写向量（向量走 vectors.jsonl）。
    // 对 upsert 记录做一次浅剥离；其他 op（如 forget）原样写。
    let payload = record;
    if (record && record.op === "upsert" && record.item && record.item.meta && record.item.meta.embedding) {
      payload = { ...record, item: { ...record.item, meta: { ...record.item.meta } } };
      delete payload.item.meta.embedding;
    }
    // 修复 1（防御侧）：写入前确认文件以换行结尾。
    // init 的修复只发生一次，而「末尾是半行」还可能来自外部（同步/手工编辑/崩溃后未重启）。
    // 此时裸 append 会把新记录**拼在半行后面**，两条合成一个坏 JSON，
    // 重启后被同一个 JSON.parse 吞掉 —— 新记录永久丢失，且没有任何报错。
    //
    // 修复 2（stat 开销）：_ensureTrailingNewline 顺带把「本次写入前的确切字节数」返回，
    // 于是写完之后**不必再 stat 一次**去更新缓存 —— 旧实现每条 add/update 要两次 statSync，
    // 实测 2000 条 add：0.319ms/条 vs 裸 appendFileSync 0.164ms/条，其中约 32µs 就是多出来的两次 stat。
    const line = JSON.stringify(payload) + "\n";
    const baseSize = this._ensureTrailingNewline();
    fs.appendFileSync(this.filePath, line, "utf8");
    this.lineCount += 1;
    // 大小缓存就地推导（不再 stat）：baseSize 是「补好结尾换行之后」的确切字节数；
    // baseSize < 0 表示写入前文件还不存在（ENOENT）——append 会新建它，新文件里只有这一行。
    // 正确性论证：外部进程若并发追加/截断文件，缓存的期望值会与实际不符 —— 那只会让下一次
    // _ensureTrailingNewline 多走一次「读末字节确认」的路径（宁可多查一次，也不会拼坏 JSON）。
    const written = Buffer.byteLength(line, "utf8");
    this._knownFileSize = (baseSize >= 0 ? baseSize : 0) + written;
  }

  /**
   * 修复 1（防御侧）：确认 items.jsonl 以 "\n" 结尾；不是就先补一个。
   *
   * 为什么必须做在写入侧：`init` 的修复是**启动时一次性**的。运行期间文件末尾变成
   * 半行（外部进程截断/同步工具改写/上次崩溃残留）时，裸 append 会把新记录拼进半行，
   * 两条合成一个坏 JSON；重启时 replay 跳过它 → 新记录永久丢失。
   * 补一个空行最多多一行会被 replay 忽略的空白，代价远小于丢记录。
   *
   * @returns {number} 本次写入前的确切字节数（**已补好结尾换行之后**的大小）；
   *   -1 表示文件不存在/大小不可知 —— 调用方此时不应据它推导写入后的大小。
   *   （返回大小而不是布尔，是为了让 _append 写完不必再 stat 一次，见 _append 的注释。）
   */
  _ensureTrailingNewline() {
    let size = 0;
    try {
      size = fs.statSync(this.filePath).size;
    } catch (error) {
      // 文件还不存在：append 会创建新文件，以换行结尾对新文件天然成立。
      if (error && error.code === "ENOENT") return -1;
      throw error;
    }
    if (size === 0) return 0;
    // 廉价路径：上次落盘后没人动过文件（大小一致），末尾必然是我们写的 "\n"。
    // 不这样做的话，每次 append 都要多一对 open/read/close —— 纯开销。
    if (size === this._knownFileSize) return size;
    let fd = null;
    let endsWithNewline = false;
    try {
      fd = fs.openSync(this.filePath, "r");
      const lastByte = Buffer.alloc(1);
      const read = fs.readSync(fd, lastByte, 0, 1, size - 1);
      endsWithNewline = read === 1 && lastByte[0] === 0x0a;
    } catch {
      // 读不出来就无法判断：宁可多补一个空行（会被 replay 忽略），也不要拼坏 JSON。
      endsWithNewline = false;
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    }
    if (endsWithNewline) {
      this._knownFileSize = size;
      return size;
    }
    fs.appendFileSync(this.filePath, "\n", "utf8");
    this.repairedTail = true;
    this._knownFileSize = size + 1;
    this._warn("append repaired missing trailing newline before write", {
      file: this.filePath,
      previousSize: size,
    });
    return size + 1;
  }

  /**
   * 死记录膨胀（P0）：即便没到 maxLines，只要死记录 ≥ max(50, 2×存活条目) 也在 init 时压缩。
   * 真实库里 112 次重复 upsert 就是靠这条规则在下次启动时被清掉的。
   */
  _shouldCompactBloat() {
    const live = this.items.size;
    if (live === 0) return false;
    const dead = this.lineCount - live;
    return dead >= Math.max(50, Math.ceil(live * 2));
  }

  /**
   * 是否该压缩：只有当“死记录”（被覆盖/遗忘的旧行）足够多时才重写，
   * 避免 maxLines 只是目标值时每写一条就整库重写（2000 轮压测里的写放大）。
   */
  _shouldCompact() {
    if (this.lineCount <= this.maxLines) return false;
    const dead = this.lineCount - this.items.size;
    const deadBudget = Math.max(16, Math.ceil(this.maxLines * 0.5));
    return dead >= Math.min(deadBudget, Math.ceil(this.items.size * (this.compactThreshold - 1) + 1));
  }

  _afterWrite() {
    // 写序号（供评测桥检测「retrieve 期间是否发生落盘写」）。
    // 桥在 retrieve 前后各读一次，差值非 0 就说明只读契约被破坏。
    // 此前 plugin_base 里没有这个字段 → 桥那句
    // `Number.isFinite(store?.writeSerial) ? store.writeSerial : 0` 恒取 0 →
    // 「写没写盘」在评测里永远看不出来（缺陷被静默）。
    this.writeSerial = (Number(this.writeSerial) || 0) + 1;
    if (this._shouldCompact()) this.compact();
  }

  _cancelAccessTimer() {
    if (!this._accessTimer) return;
    clearTimeout(this._accessTimer);
    this._accessTimer = null;
  }

  _scheduleAccessFlush() {
    if (this._accessTimer) return;
    if (!(this.accessWriteDelayMs > 0)) {
      this.flushAccess();
      return;
    }
    this._accessTimer = setTimeout(() => {
      this._accessTimer = null;
      try {
        this.flushAccess();
      } catch {
        // 运行时写盘失败不致命：访问计数只是软状态，下次访问/压缩会带上最新值
      }
    }, this.accessWriteDelayMs);
    this._accessTimer.unref?.();
  }

  /**
   * 把挂起的 access 变更合并成一次 upsert 落盘（P0：治写放大）。
   * 返回实际写入条数；store 已关闭时也允许调用（closing 前的 flush）。
   * @returns {number}
   */
  flushAccess() {
    const ids = [...this._pendingAccess];
    this._pendingAccess.clear();
    if (ids.length === 0) return 0;
    // 只读闸门：access.jsonl 也是落盘写。retrieve 期间不允许写（规则 3）。
    if (this._readOnly) return 0;
    // 改进 1：只写计数（约 60 字节/条），不再把完整 item（含 512 float）追加一遍。
    // 实测改前 200 次访问 = 878 KB；改后同样 200 次访问约 12 KB（~73×）。
    const lines = [];
    for (const id of ids) {
      const item = this.items.get(id);
      if (!item) continue;
      lines.push(JSON.stringify({
        id,
        accessCount: Number.isFinite(item.accessCount) ? item.accessCount : 0,
        lastAccess: Number.isFinite(item.lastAccess) ? item.lastAccess : 0,
      }));
    }
    if (lines.length === 0) return 0;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.accessPath, lines.join("\n") + "\n", "utf8");
    // 不调 _afterWrite：access 行不计入 items.jsonl 的 lineCount 与压缩阈值。
    return lines.length;
  }

  /**
   * 词的面文档频（document frequency）：含该词的条目数。
   *
   * v3.17：PRF（伪相关反馈，src/hybrid.js 里默认关闭的 prfWeight 路径）需要一个
   * 「这个词在库里有多常见」的量来筛判别词（df∈[2,50]）。
   * 交接文档记录的「store.js 被误回滚、documentFrequency 缺失」就是指这个方法 ——
   * 当时 hybrid.js 已经在调用它（默认关闭所以不崩，但一旦启用就 TypeError）。
   * 这里按最朴素的语义补回：直接数倒排 posting 的大小，O(1)。
   * @param {string} token
   * @returns {number}
   */
  documentFrequency(token) {
    if (typeof token !== "string" || token.length === 0) return 0;
    const posting = this._postings.get(token);
    return posting ? posting.size : 0;
  }

  /** 诊断告警出口：有 logger 就 warn，没有就静默（绝不因日志失败影响主流程）。 */
  _warn(message, extra) {
    try {
      const target = this.logger && typeof this.logger.warn === "function" ? this.logger : null;
      if (!target && !this.logger) return;
      if (target) target.warn("[companion-memory] " + message, extra || "");
    } catch {}
  }

  /**
   * 诊断信息出口（修复 1 用）：logger.info 优先，其次 debug；没有 logger 就静默。
   * 为什么不走 _warn：启动期的「自动修复」是**预期内的自愈动作**，不是故障告警 ——
   * 混进 warn 会让既有告警计数（skippedLines 告警）失真；同时仍然可观测，不静默。
   */
  _info(message, extra) {
    try {
      if (!this.logger) return;
      const fn = typeof this.logger.info === "function"
        ? this.logger.info.bind(this.logger)
        : (typeof this.logger.debug === "function" ? this.logger.debug.bind(this.logger) : null);
      if (fn) fn("[companion-memory] " + message, extra || "");
    } catch {}
  }

  /**
   * Windows 上 rename 可能被 AV/索引器短暂锁住：重试几次，最后用 copy 兜底。
   *
   * 修复 2（非原子退化路径）：copy 兜底**绝不能直接 copy 到目标文件**。
   *
   * 旧实现是 `copyFileSync(tmp, target)` —— 目标文件被**先截断再写入**：
   * 一旦 copy 写到一半抛错（ENOSPC 磁盘满 / 目标被锁 / 进程被杀），
   * 目标就只剩下半截；随后 catch 里又 `unlinkSync(tmp)`，把**唯一完整的副本删掉**。
   * 实测事故：items.jsonl 1396 字节 → 457 字节，4 条只剩 1 条可解析，整库损坏且无副本可恢复。
   *
   * 现在：copy → `<target>.<pid>.copy.tmp`，校验字节数一致后才 rename 覆盖目标。
   * 这样做之后目标文件在任何失败点上都**没被触碰过**（rename 本来就不会半写），
   * 因此失败时可以放心保留 tmp（`error.tmpPath` 给出路径，供人工恢复），
   * 绝不在「目标已被破坏」的状态下删掉唯一完整副本。
   *
   * @param {string} tmpPath 已写好完整内容的临时文件
   * @param {string} targetPath 目标文件
   */
  _replaceFile(tmpPath, targetPath) {
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, targetPath);
        return;
      } catch (error) {
        lastError = error;
        if (error?.code !== "EPERM" && error?.code !== "EACCES" && error?.code !== "EBUSY") break;
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        } catch {}
      }
    }
    // 退化路径：先复制到独立临时文件，确认完整后再原子替换目标。
    const copyTmpPath = `${targetPath}.${process.pid}.copy.tmp`;
    try {
      fs.copyFileSync(tmpPath, copyTmpPath);
      // 完整性校验：copy 可能「返回成功但内容不全」（ENOSPC 时部分平台上不抛）。
      const sourceSize = fs.statSync(tmpPath).size;
      const copySize = fs.statSync(copyTmpPath).size;
      if (sourceSize !== copySize) {
        const incomplete = new Error(
          "replace file: copy incomplete (" + copySize + "/" + sourceSize + " bytes) for " + targetPath
        );
        incomplete.code = "REPLACE_FILE_INCOMPLETE";
        throw incomplete;
      }
      fs.renameSync(copyTmpPath, targetPath);
      try { fs.unlinkSync(tmpPath); } catch {}
      return;
    } catch (copyError) {
      // 只清理**副本**：它不承载唯一完整数据（目标也没被碰过）。
      // tmp 必须留着 —— 这是本次替换唯一的一份完整新内容。
      try { fs.unlinkSync(copyTmpPath); } catch {}
      const failure = new Error(
        "replace file failed: " + targetPath + " left untouched"
        + "; complete tmp kept at " + tmpPath
        + " (rename: " + String((lastError && lastError.message) || lastError)
        + "; copy: " + String((copyError && copyError.message) || copyError) + ")"
      );
      failure.code = "REPLACE_FILE_FAILED";
      failure.tmpPath = tmpPath;
      failure.copyTmpPath = copyTmpPath;
      failure.targetPath = targetPath;
      failure.renameError = lastError;
      failure.copyError = copyError;
      throw failure;
    }
  }

  /**
   * 删除临时文件（修复 2 配套）：keep 指定的路径跳过 —— 那是唯一完整副本，不能删。
   * @param {string[]} paths
   * @param {string|null} [keep]
   */
  _cleanTmpFiles(paths, keep = null) {
    for (const tmp of paths) {
      if (!tmp) continue;
      if (keep && tmp === keep) continue;
      try { fs.unlinkSync(tmp); } catch {}
    }
  }

  /** 将所有存活条目重写为 items.jsonl（临时文件 + rename 原子替换），用于压缩日志。 */
  compact() {
    // 只读闸门：compact 会重写 items/access/vectors 三个文件，是 retrieve 期间最危险的写。
    if (this._readOnly) return;
    this._cancelAccessTimer();
    this._pendingAccess.clear();
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const lines = [];
    for (const item of this.items.values()) {
      // v0.8.3 P1-2：items.jsonl 不再存向量（向量在 vectors.jsonl）。
      // 否则每次 compact 都把 512 float 写回正文日志，等于把「外置」又抵消了。
      const shallow = { ...item, meta: { ...(item.meta || {}) } };
      delete shallow.meta.embedding;
      lines.push(JSON.stringify({ op: "upsert", item: shallow }));
    }
    const payload = lines.length > 0 ? lines.join("\n") + "\n" : "";
    // 改进 1：compact 必须同时重建 access.jsonl，否则被清掉的重写行里夹带的
    // 中间态计数会残留，而新文件里又没有最新值 —— 计数会「回退」。
    // v0.8.3 P1-2：compact 也要同步重写 vectors.jsonl。
    // 否则：items.jsonl 被重写成「不含向量」的版本，而 vectors.jsonl 还留着已删除条目的行 ——
    // 下次 init 时那些向量会找不到 id（虽被 _attachVectors 跳过，但文件会无限增长）。
    //
    // v3.17（Cloud 报告缺陷 1，P0）：**三文件重写必须在同一事务里**。
    // 原实现把 _rewriteAccessFile() / _rewriteVectorsFile() 写在 try 块【之外】（store.js:753/757），
    // 于是 items.jsonl 写入或替换失败时，另外两个文件已经按新状态重写完毕 ——
    // 留下「一半新一半旧」的库：正文还是旧日志（含死记录），向量表却已经丢掉了对应向量。
    // 现在改为两阶段：① 三份内容全部先落到各自的 .tmp（这一步失败只删临时文件，**原文件一字未动**）；
    // ② 再按 access → vectors → items 依次原子替换。items 放最后，因为 append 日志本身是状态的超集，
    // 它替换失败时旧日志仍能被完整 replay，而不会出现「正文没了向量还在」的半截状态。
    const accessTmp = `${this.accessPath}.${process.pid}.tmp`;
    const vectorsTmp = `${this.vectorsPath}.${process.pid}.tmp`;
    // 阶段 ① 失败：三份内容都还没生效，临时文件可以全部删掉。
    const cleanTmp = () => this._cleanTmpFiles([tmpPath, accessTmp, vectorsTmp]);
    // 阶段 ①：先全部写临时文件（任何一步失败都保证原文件未被触碰）
    try {
      fs.writeFileSync(tmpPath, payload, "utf8");
      fs.writeFileSync(accessTmp, this._buildAccessPayload(), "utf8");
      fs.writeFileSync(vectorsTmp, this._buildVectorsPayload(), "utf8");
    } catch (error) {
      cleanTmp();
      throw error;
    }
    // 阶段 ②：依次替换。前两个是软状态（丢了能重建），正文最后替换。
    try {
      this._replaceFile(accessTmp, this.accessPath);
      this._replaceFile(vectorsTmp, this.vectorsPath);
      this._replaceFile(tmpPath, this.filePath);
    } catch (error) {
      // 修复 2（配套）：_replaceFile 的 copy 兜底失败时，tmp 是**唯一完整的新副本**，
      // 它会把 tmp 路径放在 error.tmpPath 上并要求保留 —— 此时绝不能删（否则又是
      // 「目标可能被破坏 + 唯一副本被删」的同一个事故）。其余临时文件照旧清掉。
      const keep = error && typeof error.tmpPath === "string" ? error.tmpPath : null;
      this._cleanTmpFiles([tmpPath, accessTmp, vectorsTmp], keep);
      throw error;
    }
    this.lineCount = lines.length;
    // 文件已被整体替换：写入侧的「末尾换行」缓存失效，下一次 append 重新确认。
    this._knownFileSize = -1;
    // v0.8.15：本次重写已经把整库按当前内存态落盘，等于「挂起的遗忘清理」已经完成 ——
    // 清掉待办标记、撤掉去抖定时器（窗口内后续 forget 会重新排期），并清掉上次的失败记录。
    // 只在**成功路径**上清：compact 抛错时标记必须留着，下一次 flush/forget 才会重试。
    this._compactDue = false;
    this._lastCompactError = null;
    this.compactCount += 1;
    this._cancelCompactTimer();
    // compact 不改内容、只丢死记录，索引理应仍然有效；这里重建一次是最后兜底：
    // 任何漏调增量维护的路径都会在压缩时被纠正（压缩本身极少发生，代价可接受）。
    // 类型索引一并重建（同时清掉「类型变更」留下的脏标记）。
    if (!this._loading) {
      this._rebuildTypeIndex();
      this._rebuildClauseIndex();
    }
    return { written: lines.length };
  }

  // ───────────────────── v0.8.15：遗忘的延迟合并 compact ─────────────────────
  //
  // 背景（性能）：`forget()` 曾经无条件紧跟一次 `compact()`，而 compact 要把
  // items.jsonl + access.jsonl + vectors.jsonl **三份全量文件**重写一遍。
  // 实测 5000 条库（items.jsonl 2.7MB）单条 forget 约 50ms、RSS +27MB；
  // 而 addCandidate 的 cross-type promote 与 consolidate 的批量清理会在一个循环里
  // 连续 forget 几十上百条 —— 批量删除直接退化成 O(K×N) 磁盘 IO（100 条 = 5.4s / +183MB）。
  //
  // 解法：forget() 只做「立即生效」的部分（追加 tombstone + 换掉内存条目 + 清理悬挂 oldValue），
  // 把「整库重写」推迟到一个 200ms 的去抖窗口末尾，窗口内的多次 forget 合并成一次 compact。
  // 隐私为什么不受影响：读路径（get/search/list/searchClauses）读的是内存，
  // 而内存条目在 forget() 里已经换成不含正文的 tombstone；磁盘上的历史行只是「待清理」，
  // 不是「还能被读到」。真正需要「遗忘返回时磁盘已干净」的调用方用 flushCompaction()。

  /** 撤掉去抖定时器（不改变 _compactDue：还没做过就是还没做过）。 */
  _cancelCompactTimer() {
    if (!this._compactTimer) return;
    try { clearTimeout(this._compactTimer); } catch {}
    this._compactTimer = null;
  }

  /**
   * 排一次「合并后的遗忘清理」：置待办标记 + 起去抖定时器。
   *
   * 合并语义：窗口内已有定时器时**直接复用**（不重置计时）—— 重置换计时会让
   * 「一直在 forget」的场景永远等不到窗口结束，清理被无限推迟；复用则保证
   * 「第一次 forget 后最多 200ms 一定有一次 compact」。
   *
   * 为什么不用 unref()：宁可让进程退出多等这 200ms，也不能因为事件循环空闲
   * （没有其它计时器/句柄）就把「磁盘清理」整件事丢掉 —— 那是隐私承诺的最后一步。
   * 长时间运行的插件里事件循环始终活着，这点差别不存在；只有「脚本里 forget 完就退出」
   * 这种场景才会体现，而那正是最不能丢清理的场景。
   */
  _scheduleForgetCompaction() {
    this._compactDue = true;
    if (this._compactTimer) return; // 窗口内还有 forget → 合并进同一次 compact
    this._compactTimer = setTimeout(() => {
      this._compactTimer = null;
      this._flushDeferredCompaction();
    }, this.forgetCompactDelayMs);
  }

  /**
   * 定时器回调：跑一次延迟的 compact，失败只记状态 + 告警（不能从定时器里抛）。
   *
   * 为什么失败不能抛：此刻 forget() 早已返回，没有任何调用方在等这个错误。
   * 处理方式是「记下来」：`_lastCompactError` 会被下一次 forget()（改为同步重试并抛出）
   * 与 flushCompaction()（原样抛出）接手，最终仍能到达 index.js 的
   * COMPACT_FAILED_AFTER_FORGET → warning: 'plaintext-may-remain-on-disk' 通道。
   * @returns {boolean} 是否真的压了一次
   */
  _flushDeferredCompaction() {
    if (!this._compactDue) return false;
    try {
      this.compact(); // 成功时 compact() 内部会清 _compactDue / _lastCompactError
      return true;
    } catch (error) {
      this._lastCompactError = this._describeCompactFailure(error);
      this._warn("deferred compact after forget failed; plaintext may remain on disk", {
        file: this.filePath,
        code: this._lastCompactError.code,
        tmpPath: this._lastCompactError.tmpPath,
        error: this._lastCompactError.message,
      });
      return false;
    }
  }

  /**
   * 立刻执行「挂起的遗忘清理」（公开方法）。
   *
   * 两个用途：
   *   ① 需要**同步**语义的调用方 —— 例如用户手动点「遗忘」的工具入口：
   *      forget() 之后调一次，等价于旧版「遗忘即 compact」，任何失败都会当场抛出；
   *   ② close()/进程退出前兜底，保证「延迟」不会变成「不做」。
   *
   * @returns {boolean} 是否执行了一次 compact（没有待办时 false，不会白写文件）
   * @throws {Error} code=COMPACT_FAILED_AFTER_FORGET —— tombstone 已落盘但整库重写失败，
   *   `message`/`detail` 里带 `tmpPath`（唯一完整副本的位置，人工恢复的唯一线索）。
   */
  flushCompaction() {
    this._cancelCompactTimer();
    if (!this._compactDue) {
      // 没有待办：若上一次延迟 compact 失败过，仍然要把「磁盘上可能还有原文」报出去
      // （否则那些失败就永远停在日志里，调用方以为一切正常）。
      if (this._lastCompactError) {
        const stale = this._lastCompactError;
        this._lastCompactError = null;
        throw this._compactFailureError(stale);
      }
      return false;
    }
    try {
      this.compact();
      return true;
    } catch (error) {
      const described = this._describeCompactFailure(error);
      this._lastCompactError = described;
      throw this._compactFailureError(described);
    }
  }

  /**
   * 把任意 compact 异常归一成可携带的结构（修复 3：tmpPath 不再被 String(message) 拍平）。
   *
   * 为什么 tmpPath 单独拎出来：compact 的两阶段事务里，`_replaceFile` 的 copy 兜底失败时
   * 会保留 `.tmp` —— 那是**整库新内容的唯一完整副本**（原文件一字未动，仍是旧日志）。
   * 只留下 `String(error.message)` 的话，上层既拿不到错误码也拿不到这个路径，
   * 「原文可能还在磁盘上」就变成一句无从补救的告警。
   *
   * 只有 `_replaceFile` 显式挂了 `error.tmpPath` 才记：阶段①（writeFileSync 到 .tmp）失败时
   * 那个 .tmp 是**半截文件**，把它当「可恢复副本」反而会误导人工恢复。
   *
   * @param {unknown} error
   * @returns {{ message: string, code: string|null, tmpPath: string|null, targetPath: string|null, at: number }}
   */
  _describeCompactFailure(error) {
    const source = error && typeof error === "object" ? error : { message: String(error) };
    return {
      message: String(source.message || error),
      code: typeof source.code === "string" ? source.code : null,
      tmpPath: typeof source.tmpPath === "string" && source.tmpPath ? source.tmpPath : null,
      targetPath: typeof source.targetPath === "string" ? source.targetPath : null,
      at: Date.now(),
    };
  }

  /** 「可恢复信息」的文本形式：tmpPath 放在最前面，因为上层会把 message 截断到 200 字符。 */
  _compactFailureText(info) {
    const code = info.code ? " (" + info.code + ")" : "";
    const kept = info.tmpPath ? "complete copy kept at " + info.tmpPath + "; " : "";
    return "compact failed" + code + ": " + kept + info.message;
  }

  /**
   * 构造 COMPACT_FAILED_AFTER_FORGET（修复 3）。
   *
   * 上层契约（index.js 的 memory_forget）：只识别这个 code，并把 `error.message`
   * 截到 200 字符回 `{ warning: 'plaintext-may-remain-on-disk', detail }`。
   * 所以 **tmpPath 必须进 message 且靠前**；同时把结构挂在 `compactError` / `tmpPath` /
   * `detail` 上，供 index.js 侧直接透传（不必再解析字符串）。
   *
   * @param {{ message: string, code: string|null, tmpPath: string|null }} info
   * @param {string} [id] 触发本次清理的条目 id（来自 forget() 时提供）
   */
  _compactFailureError(info, id) {
    const text = this._compactFailureText(info);
    const failure = new Error(
      "forget: tombstone written but " + text + " — plaintext may remain on disk"
    );
    failure.code = "COMPACT_FAILED_AFTER_FORGET";
    if (typeof id === "string") failure.id = id;
    failure.reason = "compact";
    // 结构化兜底：上层可直接取 error.tmpPath 拼进 detail/user-facing 文案。
    failure.compactError = info;
    failure.tmpPath = info.tmpPath || null;
    failure.targetPath = info.targetPath || null;
    failure.detail = text;
    return failure;
  }

  /**
   * 一次性重建 vectors.jsonl（v0.8.3 P1-2）：只写当前内存里有向量的条目。
   * 与 _rewriteAccessFile 同样的原子替换策略，避免半文件。
   * @returns {number} 写入条数
   */
  _rewriteVectorsFile() {
    const tmpPath = `${this.vectorsPath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmpPath, this._buildVectorsPayload(), "utf8");
      this._replaceFile(tmpPath, this.vectorsPath);
    } catch (error) {
      // 修复 2：_replaceFile 保留了唯一完整副本（error.tmpPath）时不要删它。
      if (!(error && error.tmpPath)) { try { fs.unlinkSync(tmpPath); } catch {} }
      throw error;
    }
    return this._vectorLineCount;
  }

  /** 构造 vectors.jsonl 的新内容（不落盘，供 compact 的两阶段事务使用）。 */
  _buildVectorsPayload() {
    const lines = [];
    for (const item of this.items.values()) {
      const vector = item?.meta?.embedding;
      if (!Array.isArray(vector) || vector.length === 0) continue;
      lines.push(JSON.stringify({ id: item.id, v: vector }));
    }
    this._vectorLineCount = lines.length;
    return lines.length > 0 ? lines.join("\n") + "\n" : "";
  }

  /**
   * 一次性重建 access.jsonl（覆盖写，原子替换）。
   * 只写有计数的条目：accessCount=0 且无 lastAccess 的不写，避免空行堆积。
   * @returns {number} 写入条数
   */
  _rewriteAccessFile() {
    const tmpPath = `${this.accessPath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmpPath, this._buildAccessPayload(), "utf8");
      this._replaceFile(tmpPath, this.accessPath);
    } catch (error) {
      // 修复 2：_replaceFile 保留了唯一完整副本（error.tmpPath）时不要删它。
      if (!(error && error.tmpPath)) { try { fs.unlinkSync(tmpPath); } catch {} }
      throw error;
    }
    return this._accessLineCount;
  }

  /** 构造 access.jsonl 的新内容（不落盘，供 compact 的两阶段事务使用）。 */
  _buildAccessPayload() {
    const lines = [];
    for (const item of this.items.values()) {
      const count = Number.isFinite(item.accessCount) ? item.accessCount : 0;
      const last = Number.isFinite(item.lastAccess) ? item.lastAccess : 0;
      if (count === 0 && last === 0) continue;
      lines.push(JSON.stringify({ id: item.id, accessCount: count, lastAccess: last }));
    }
    this._accessLineCount = lines.length;
    return lines.length > 0 ? lines.join("\n") + "\n" : "";
  }

  /**
   * 分配确定性 id：mem_<ts>_<contentHash8>。
   * 碰撞（同 ts 下同内容重复入库，或库里已有同 id）时按**稳定序号**重算 hash
   * （序号 = 已尝试次数，取决于入库顺序，不含任何随机/时钟差异），保证同输入序列 → 同 id 序列。
   * 已存在的 id（含 forgotten 的 tombstone）一律不覆盖。
   * @param {number} ts
   * @param {object} partial
   * @returns {string}
   */
  _allocateId(ts, partial) {
    for (let seq = 0; ; seq += 1) {
      const id = `mem_${ts}_${contentHash8(partial, seq)}`;
      if (!this.items.has(id)) return id;
    }
  }

  /**
   * 新增一条记忆：补默认值，追加 JSONL，更新索引。
   * @param {object} partial
   * @returns {object} 完整 item（副本）
   */
  add(partial = {}) {
    this._assertOpen();
    const now = Date.now();
    const item = normalizeItem({
      ...partial,
      id: typeof partial.id === "string" && partial.id ? partial.id : this._allocateId(now, partial),
      createdAt: Number.isFinite(partial.createdAt) ? partial.createdAt : now,
      updatedAt: now,
    });
    if (!item) throw new TypeError("MemoryStore.add: content must be a non-empty string");
    this._append({ op: "upsert", item });
    this._applyUpsert(item);
    this._afterWrite();
    return cloneItem(item);
  }

  /**
   * 更新一条记忆（id/createdAt 不可改）；不存在返回 null。
   * `options.touch === false` 时保留原 updatedAt——用于"只补向量/元数据"的写入，
   * 否则给记忆补一次向量就会把它的时间信号刷新成最新，污染时间衰减与新事实判定。
   * @param {string} id
   * @param {object} patch
   * @param {{ touch?: boolean }} [options]
   * @returns {object|null}
   */
  /**
   * 只挂向量（v0.8.3 P1-2）：不动正文、不动时间戳、不重建索引、不写 items.jsonl。
   *
   * 语义边界：**向量是派生数据**（可从正文重算），所以它不该和正文共用同一条写放大路径。
   * 本方法只做三件事：内存 meta.embedding、vectors.jsonl 追加一行、返回是否写入。
   *
   * @param {string} id
   * @param {number[]} vector
   * @returns {boolean}
   */
  attachVector(id, vector) {
    this._assertOpen();
    // 修复（第五轮 P0，回归）：**只读闸门不能拦向量**。
    //
    // 病灶：v0.9.13 在这里加了 `if (this._readOnly) return false`。
    // 而评测桥（adapters/bridge.mjs 的 retrieve 包装）在**整个 retrieve 窗口**把 store
    // 置为只读，向量补算的 pumpEmbed 又恰好跑在 ingest 之后的微任务里 —— 只要 overlap 就必被拒。
    // 实测（官方 adapter，30 轮 ingest + 3 次 retrieve）：
    //   加闸门：withVec 0/31，vectors.jsonl 0 行，每次 retrieve 白等 8 秒（missingRate 恒 1）
    //   放行后：withVec 31/31，vectors.jsonl 32 行，等待 1.29s → 0（与无闸门对照组一致）
    // 后果是**向量检索通道整轮失效**（hybridSearch 对无向量条目静默跳过 → 退化纯词面），
    // 且 waitVectors 的 `missingRate < 0.05` 放行条件永不满足，每题白烧数秒。
    //
    // 为什么可以放行：向量是**派生数据**（可从正文重算，见本方法头注释），
    // 写它不构成「把考题或答案写进记忆」—— 规则 3 的实质是 items.jsonl / access.jsonl 不被污染，
    // 这两者仍由 _append / flushAccess 的闸门挡住（实测 retrieve 期间 wrote_items=false）。
    if (typeof id !== "string" || !id) return false;
    if (!Array.isArray(vector) || vector.length === 0) return false;
    const item = this.items.get(id);
    if (!item) return false;
    // 只改内存引用里的 meta（不经过 normalizeItem，避免整条重算）
    item.meta = { ...(item.meta || {}), embedding: vector };
    fs.appendFileSync(this.vectorsPath, JSON.stringify({ id, v: vector }) + "\n", "utf8");
    return true;
  }

  /**
   * 向量回填的批量收尾（v0.8.3）：一次 fsync 级别落盘多行，而不是每条一次 appendFileSync。
   * @param {Array<{id: string, vector: number[]}>} rows
   * @returns {number} 写入条数
   */
  attachVectors(rows = []) {
    this._assertOpen();
    // 同 attachVector：向量是派生数据，不在只读闸门的覆盖范围内。
    const lines = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row.id !== "string" || !Array.isArray(row.vector) || row.vector.length === 0) continue;
      const item = this.items.get(row.id);
      if (!item) continue;
      item.meta = { ...(item.meta || {}), embedding: row.vector };
      lines.push(JSON.stringify({ id: row.id, v: row.vector }));
    }
    if (lines.length === 0) return 0;
    fs.appendFileSync(this.vectorsPath, lines.join("\n") + "\n", "utf8");
    return lines.length;
  }

  update(id, patch = {}, options = {}) {
    this._assertOpen();
    const current = this.items.get(id);
    if (!current) return null;
    const merged = { ...current };
    for (const [key, value] of Object.entries(patch || {})) {
      if (value !== undefined) merged[key] = value;
    }
    merged.id = current.id;
    merged.createdAt = current.createdAt;
    if (options.touch !== false) merged.updatedAt = Date.now();
    const item = normalizeItem(merged);
    if (!item) throw new TypeError("MemoryStore.update: content must be a non-empty string");
    this._append({ op: "upsert", item });
    this._applyUpsert(item);
    this._afterWrite();
    return cloneItem(item);
  }

  /**
   * 原样采纳一条外部记录（跨设备同步用）：**不改 updatedAt/createdAt**。
   *
   * 为什么不能复用 add()/update()：add() 会把 updatedAt 打成 now，于是「刚同步过来的
   * 老条目」在对端看来变成了最新版本，两端会无限互推。这里写入的是对端给的时间戳。
   * @param {object} record 完整的 item（必须含 id / content）
   * @returns {object|null} 采纳后的条目；非法返回 null
   */
  adopt(record) {
    this._assertOpen();
    const item = normalizeItem(record);
    if (!item) return null;
    this._append({ op: "upsert", item });
    this._applyUpsert(item);
    this._afterWrite();
    return cloneItem(item);
  }

  /**
   * 读取一条记忆（副本）；不存在返回 null。不记录 access。
   * @param {string} id
   * @returns {object|null}
   */
  get(id) {
    const item = this.items.get(id);
    return item ? cloneItem(item) : null;
  }

  /**
   * 遗忘：status=forgotten **并清空正文**（KIMI 体检 P1-2）。
   *
   * 此前 forget 只改 status 并追加**完整 item**，于是「遗忘」之后：
   *   - 正文仍在 items.jsonl（compact 重写时也照写）
   *   - 同步仍会把正文发给对端（transferableOf 含 content）
   *   - 只有手工改文件或全库重建才可能真清掉
   * 实测：用户点「遗忘」后对 items.jsonl 全文 grep 仍能命中原文。
   *
   * 现在的语义：**tombstone** —— 保留可追溯的元信息，不保留任何正文。
   *
   * 保留：id / type / createdAt / updatedAt / status / forgottenReason / forgottenAt
   *       contentSha256 / contentLength（校验用，不可反推原文）
   * 清空：content / summary / entities / keywords / meta.embedding
   *       meta.oldValue（supersede 时旧值正文截 60 字塞进**新条目**的 meta，
   *       不清它的话被遗忘的旧事实会从存活的新条目漏出来）
   *
   * v0.8.15（性能）：磁盘上的「历史行重写」改为**延迟 + 合并**执行（默认 200ms 去抖窗口）。
   * 契约不变的部分：本方法返回时，内存条目已是 tombstone、索引已摘除，任何读路径都取不到原文；
   * 变的部分：items.jsonl 里历史行中的原文会在窗口末尾的一次 compact 里消失（或调
   * flushCompaction() 立即完成）。需要旧版「返回即磁盘干净」语义的调用方用 { flush: true }。
   *
   * @param {string} id
   * @param {string} [reason]
   * @param {{ flush?: boolean }} [options] flush=true：本次遗忘**同步**把磁盘重写完
   *   （等价于 v0.7.x 的「遗忘即 compact」；用户手动遗忘的工具入口建议用这个）
   * @returns {boolean} 成功 true；条目不存在 / 无法规范化为 tombstone 时 false
   * @throws {Error} code=COMPACT_FAILED_AFTER_FORGET —— tombstone 已写入内存，但
   *   compact 或 meta.oldValue 残留清理失败，**磁盘上可能仍有被遗忘的原文**。
   *   抛错而不是返回 false：false 在上层等于「没这条」，会被当成无事发生。
   *   `error.message` / `error.detail` 里带 `tmpPath`（整库完整副本的临时文件位置），
   *   供上层透传与人工恢复（修复 3）。
   */
  forget(id, reason, options) {
    this._assertOpen();
    const current = this.items.get(id);
    if (!current) return false;
    if (current.status === "forgotten") return true;
    const now = Date.now();
    const rawContent = String(current.content || "");
    // v0.7.7：低熵内容用裸 sha256 等于明文（6 位数字密码 1 秒可全表还原）。
    // 改成 HMAC（密钥本机私有、不上传、不进同步）；密钥不可用时宁可不写，也不退回裸哈希。
    const digest = this._contentHmac(rawContent);
    // 修复 3：与 replay 分支共用同一个 tombstone 构造 ——
    // 正式 forget() 与旧日志 replay({op:"forget"}) 必须产出一致的记录，
    // 否则「重启后遗忘被撤销」的缺陷会以另一种形式回来。
    const item = this._buildTombstone(current, now, reason, digest);
    if (!item) return false;
    this._append({ op: "upsert", item });
    this._applyUpsert(item);
    // 清理其他条目里指向本条目的旧值正文（meta.oldValue）。返回失败明细而不是吞掉：
    // 清理失败的条目仍持有被遗忘的原文，磁盘上就没「删干净」，必须让上层知道。
    const scrub = this._scrubDanglingOldValues(id);
    // 关键：items.jsonl 是 append-only 日志，历史行里仍然留着被遗忘的原文。
    // 只追加一条 tombstone 行**不能让「磁盘上找不到原文」成立**——实测遗忘后
    // 对文件全文 grep 仍能命中 2 次（写入行 + 旧 upsert 行）。
    // 所以遗忘最终必须整库重写一次：compact 会把整个文件按当前内存状态重写，历史行全丢。
    //
    // v0.8.15（性能修复）：这次重写**默认不再同步执行**，改为去抖合并（见 _scheduleForgetCompaction）。
    //   · 隐私不延迟：内存条目已在上面 _applyUpsert 里换成不含正文的 tombstone，索引也已摘除，
    //     所以 get()/search()/list()/searchClauses() 从本方法返回起就取不到原文；
    //   · 磁盘清理最多晚 forgetCompactDelayMs：一次 promote/整理里的连续 forget 合并成一次重写，
    //     否则 100 条就是 100 次三文件全量重写（实测 5.4s / RSS +183MB）。
    // 需要「forget 返回时磁盘也已干净」的调用方（用户手动点遗忘的工具入口）：
    // 调 flushCompaction()，或 forget(id, reason, { flush: true })，语义与旧版完全等价。
    let compactError = null;
    if (this.compactOnForget !== false) {
      if (this._lastCompactError || this.forgetCompactDelayMs === 0) {
        // 两种「不能延迟」的情形：
        //   ① 上一次延迟 compact 已经失败过（磁盘上仍有原文）。这时继续延迟只会把窗口拉更长，
        //      而且那个错误没有任何调用方接得住 —— 改为立刻同步重试一次：成功即清账；
        //      失败就把错误当场抛给本次调用方（index.js → warning: 'plaintext-may-remain-on-disk'）。
        //   ② forgetCompactDelayMs === 0：调用方显式要求旧版「遗忘即 compact」的同步语义。
        try {
          this.compact();
        } catch (error) {
          // v0.7.6（KIMI v0.7.5 体检 P1-3）：compact 失败不能静默吞掉。
          // 原本是 `try { compact() } catch {}` —— 磁盘满/文件锁定时 forget 仍返回成功，
          // 但历史行里的原文还在，**隐私保证失效且无信号**。
          compactError = this._describeCompactFailure(error);
          this._lastCompactError = compactError;
        }
      } else {
        // 默认路径：只排期，不写盘（窗口内的连续 forget 会合并到同一次 compact）。
        this._scheduleForgetCompaction();
      }
    }
    if (options && options.flush === true) {
      // 调用方要求同步语义：把刚排的那次立刻做完（或抛错）。
      this._cancelCompactTimer();
      if (this._compactDue) {
        try {
          this.compact();
        } catch (error) {
          compactError = this._describeCompactFailure(error);
          this._lastCompactError = compactError;
        }
      }
    }
    // 已有待执行的合并 compact 时，_afterWrite 的阈值压缩纯属重复劳动（同一份状态会被重写两遍）。
    // compactOnForget: false 时 _compactDue 保持原值，行为与旧版一致。
    if (!this._compactDue) this._afterWrite();
    if (compactError || scrub.failures.length > 0) {
      // 内存态已是 tombstone（检索/渲染看不到正文），但**磁盘上仍有被遗忘的原文**：
      //   · compact 失败 → 历史 append 行里的原文没被重写掉；
      //   · meta.oldValue 清理失败 → 其他条目里的被遗忘正文仍在内存态中，
      //     compact 会把它原样写回 items.jsonl（库文件里有明文，隐私承诺失效）。
      // 两种都必须让调用方感知，而不是假装成功。沿用同一个错误码：
      // 上层（index.js 的 memory_forget 工具）只识别 COMPACT_FAILED_AFTER_FORGET
      // 并回 `warning: 'plaintext-may-remain-on-disk'`，道理完全一样 —— 所以不需要
      // 新错误码，也不会破坏调用方。`reason`/`scrubFailures` 只是补充定位信息。
      const details = [];
      // 修复 3：compact 的失败信息放在最前面，且**带上 tmpPath** ——
      // index.js 会把 message 截到 200 字符，「唯一完整副本在哪」是人工恢复的唯一线索，不能排在后面被截掉。
      if (compactError) details.push(this._compactFailureText(compactError));
      if (scrub.failures.length > 0) {
        details.push(
          "dangling oldValue scrub failed for " + scrub.failures.length + " item(s): " +
          scrub.failures.map((entry) => entry.id + "=" + entry.error).join("; ").slice(0, 300)
        );
      }
      const failure = new Error("forget: tombstone written but " + details.join("; ") + " — plaintext may remain on disk");
      failure.code = "COMPACT_FAILED_AFTER_FORGET";
      failure.id = id;
      failure.reason = compactError ? "compact" : "scrub-dangling-old-values";
      failure.scrubFailures = scrub.failures.map((entry) => entry.id);
      if (compactError) {
        // 修复 3：保留结构（code / tmpPath / targetPath），不再只留一句 message。
        failure.compactError = compactError;
        failure.tmpPath = compactError.tmpPath || null;
        failure.targetPath = compactError.targetPath || null;
        failure.detail = this._compactFailureText(compactError);
      }
      throw failure;
    }
    return true;
  }

  /**
   * 取本机 tombstone 密钥（惰性创建，失败返回 null）。
   * 存 `<dataDir>/tombstone-key`（32 字节随机，权限尽量收紧），**不上传、不进同步**。
   * @returns {Buffer|null}
   */
  _tombstoneKey() {
    if (this.tombstoneKey !== null) return this.tombstoneKey;
    try {
      const keyPath = path.join(this.dir, "tombstone-key");
      if (fs.existsSync(keyPath)) {
        const raw = fs.readFileSync(keyPath);
        if (raw.length >= 16) { this.tombstoneKey = raw; return this.tombstoneKey; }
      }
      fs.mkdirSync(this.dir, { recursive: true });
      const key = crypto.randomBytes(32);
      fs.writeFileSync(keyPath, key, { mode: 0o600 });
      this.tombstoneKey = key;
      return key;
    } catch {
      // 只读盘 / 权限不足：降级为「不写哈希」，绝不退回裸 sha256。
      this.tombstoneKey = false;
      return null;
    }
  }

  /**
   * 遗忘内容的本机校验标记（HMAC-SHA256，密钥本机私有）。
   * 用途只有一个：跨设备同步时判断「这个 tombstone 对应的是不是我本地那条」。
   * 对端拿不到密钥，因此既无法验证也无法还原原文。
   * @param {string} text
   * @returns {string|null} 十六进制；密钥不可用时返回 null（宁可不写，也不写可爆破的裸哈希）
   */
  _contentHmac(text) {
    const key = this._tombstoneKey();
    if (!key) return null;
    try {
      return crypto.createHmac("sha256", key).update(String(text || "")).digest("hex");
    } catch {
      return null;
    }
  }

  /**
   * 清理其他条目里指向被遗忘条目的正文残留（P1-2 的第二个出口）。
   *
   * supersede 时会把旧值正文截 60 字写进**新条目**的 `meta.oldValue`，
   * 并把旧 id 记进 `meta.supersedes`。遗忘旧条目后，这两处不清理就等于没删。
   *
   * 只处理「明确指向本次遗忘 id」的引用；不清别的条目自己的正文。
   *
   * v0.7.8（与 compact 失败同源的隐私缺陷）：此前这里 `try { ... } catch {}` 直接吞掉
   * 异常，`forget()` 照样返回 true —— 但清理失败的条目旧值正文仍留在内存态里，
   * **下一次 compact 会把它原样写回 items.jsonl**，等于「遗忘」没生效且无任何信号。
   * 现在不再吞：失败明细交回 forget()，由它与 compact 失败统一判定并抛出。
   *
   * @param {string} forgottenId
   * @returns {{ touched: number, failures: Array<{ id: string, error: string }> }}
   *   touched=被清理的条目数；failures=清理失败的条目（非空表示磁盘上可能仍留原文）
   */
  _scrubDanglingOldValues(forgottenId) {
    if (typeof forgottenId !== "string" || !forgottenId) return { touched: 0, failures: [] };
    let touched = 0;
    const failures = [];
    for (const [key, item] of this.items) {
      if (key === forgottenId) continue;
      const meta = item && typeof item === "object" ? item.meta : null;
      if (!meta || typeof meta !== "object") continue;
      const supersedes = Array.isArray(meta.supersedes) ? meta.supersedes : [];
      const points = supersedes.includes(forgottenId);
      if (!points) continue;
      const next = { ...meta };
      // 引用里就这一个被遗忘的 → oldValue 可以整条去掉；
      // 引用了多个、只有部分被遗忘 → 保留但去掉正文（宁可丢对照，不泄露正文）。
      delete next.oldValue;
      next.scrubbedForget = Array.isArray(next.scrubbedForget) ? next.scrubbedForget.concat(forgottenId) : [forgottenId];
      try {
        const updated = normalizeItem({ ...item, meta: next });
        if (!updated) continue;
        this._append({ op: "upsert", item: updated });
        this._applyUpsert(updated);
        touched += 1;
      } catch (error) {
        // 不吞（见方法头注释）：记下是哪条没清掉，由 forget() 决定是否告警。
        failures.push({ id: key, error: String((error && error.message) || error) });
      }
    }
    return { touched, failures };
  }

  /**
   * 写入侧状态更新（P2）：旧事实不删除，标 status=superseded + validTo + supersededBy。
   * 旧事实仍可被 memory_get 取到（可追溯），但不再参与检索与记忆块。
   * @param {string} id 被取代的旧条目
   * @param {string} byId 取代它的新条目
   * @param {{ at?: number, reason?: string }} [options]
   * @returns {boolean}
   */
  supersede(id, byId, options = {}) {
    this._assertOpen();
    const current = this.items.get(id);
    if (!current) return false;
    if (current.status !== "active") return false;
    const at = Number.isFinite(options.at) ? options.at : Date.now();
    const item = normalizeItem({
      ...current,
      status: "superseded",
      updatedAt: at,
      meta: {
        ...current.meta,
        validTo: at,
        supersededBy: typeof byId === "string" ? byId : "",
        ...(options.reason ? { supersededReason: options.reason } : {}),
      },
    });
    this._append({ op: "upsert", item });
    this._applyUpsert(item);
    this._afterWrite();
    return true;
  }

  /**
   * 列出记忆并返回**内部引用**（不 clone）。仅供检索等只读高频路径使用。
   * 调用方不得修改返回值，也不得长期持有（条目可被 update 替换）。
   * 只按类型筛时优先用 `listRefsByType`（走类型索引，结果与这里完全一致）。
   * @param {{ type?: string, status?: string|null, limit?: number, scopes?: string[] }} [options]
   * @returns {object[]}
   */
  listRefs(options = {}) {
    const { type, status = "active", limit = 1000, scopes } = options;
    const matchAllStatus = status === null || status === undefined || status === "*";
    const scopeFilter = Array.isArray(scopes) && scopes.length > 0 ? new Set(scopes) : null;
    const matched = [];
    for (const item of this.items.values()) {
      if (type && item.type !== type) continue;
      if (!matchAllStatus && item.status !== status) continue;
      if (scopeFilter && !scopeFilter.has(scopeOf(item))) continue;
      matched.push(item);
    }
    // 截断时保留**最新**的 limit 条：Map 迭代顺序 = 插入顺序，尾部即最新写入。
    // 旧实现从头取、够数就 break，库一旦超过 limit，最新写入的记忆就永远列不出来 ——
    // 长历史下直接表现为向量召回与 supersede 检查只看前半段。
    return matched.length > limit ? matched.slice(matched.length - limit) : matched;
  }

  /**
   * 列出记忆（深拷贝，调用方可安全修改）。
   *
   * 性能边界（刻意保留）：本方法是**全表枚举 + 字段过滤**，没有时间索引。
   *   · 只按 type 筛的场景改用 `listByType(type, options)`（走类型索引，结果与这里完全一致）；
   *   · **时间索引不做**：排序/过滤的主键 meta.dueAt、createdAt 都会被 update() 改写
   *     （承诺的 dueAt 由 expireCommitments 回写、旧值可被 supersede），
   *     维护一条会被频繁改写的二级索引，收益小于「索引与真值不一致」的风险；
   *     到期事项扫描继续在类型索引的结果上逐条判 meta.dueAt（条数已经从全库降到单类型）。
   * @param {{ type?: string, status?: string|null, limit?: number, scopes?: string[] }} [options] status=null/"*" 表示不过滤
   * @returns {object[]}
   */
  list(options = {}) {
    return this.listRefs(options).map(cloneItem);
  }

  _corpusSize() {
    let count = 0;
    for (const item of this.items.values()) if (item.status !== "forgotten") count += 1;
    return count;
  }

  /**
   * v3.2：取 query 里最「稀有」的若干 token（df 最小）。
   *
   * 用途（图 1 的启示，用户提出）：主筛的问题不是「排序不好」，是「闸门几乎全烂」。
   * query 里的高频词（「咪咪」全库 979 条）会淹掉真正的信号（「晃悠悠」可能 2 条）；
   * RRF 融合后稀有词的贡献被稀释成噪声。这条侧门单独用稀有词召回一批，
   * 在主路召回不足时补位。
   *
   * @param {string} query
   * @param {{ limit?: number, minChars?: number }} [options]
   * @returns {Array<{ token: string, df: number, idf: number }>}
   */
  rareTokens(query, options = {}) {
    const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit)) : 3
    const minChars = Number.isFinite(options.minChars) ? options.minChars : 2
    const tokens = tokenize(query).filter((t) => t.length >= minChars)
    if (tokens.length === 0) return []
    const total = this._corpusSize()
    const out = []
    for (const t of tokens) {
      const df = this._postings.get(t)?.size ?? 0
      if (df <= 0) continue
      out.push({ token: t, df, idf: this._idf(t, total) })
    }
    out.sort((a, b) => (a.df - b.df) || (b.idf - a.idf))
    return out.slice(0, limit)
  }

  _idf(token, total) {
    const df = this._postings.get(token)?.size ?? 0;
    if (total <= 0 || df <= 0) return 1;
    return Math.log(1 + (total - df + 0.5) / (df + 0.5));
  }

  /**
   * 检索：query 分词 -> 倒排候选 -> 评分 -> 排序 -> MMR 去冗余 -> 截断 k。不修改状态、不记 access。
   * @param {string} query
   * @param {{ k?: number, types?: string[], now?: number, minScore?: number, scopes?: string[] }} [options]
   * @returns {Array<{ item: object, score: number, reasons: string[] }>}
   */
  search(query, options = {}) {
    const { k = 8, types, now = Date.now(), minScore = 0.01, scopes,
            expansionTokens, expansionWeight } = options;
    /**
     * v3.17：**问法线性加权**（BM25F 双字段的轻量形态，默认 0 = 关闭）。
     *
     * 病灶（交接文档 §5.3）：问法与正文混在同一份倒排里时，通用问法词
     * （什么/怎么/为什么）的 df 会把 idf 谱系压扁 —— posting 膨胀 3.86x。
     * 治法是**两个字段各自算 df**：这里不去动原文倒排，而是额外用 _qPostings 算一份
     * 「问法侧命中度」，按 questionWeight 加到词面分上。两套 df 各算各的，互不污染。
     *
     * 为什么默认关闭：实测它与 qRouteWeight（hybrid.js 的独立问法 RRF 路）功能重复，
     * 单独开是净 −15。保留它只为「与 qRoute 对照」和实验，生产配置里不要开。
     */
    const qWeight = Number.isFinite(options.questionWeight) ? Math.max(0, options.questionWeight) : 0;
    const queryTokens = tokenize(query);
    if (queryTokens.length === 0) return [];
    const limit = Number.isFinite(k) && k > 0 ? Math.floor(k) : 8;
    const typeFilter = Array.isArray(types) && types.length > 0 ? new Set(types) : null;
    const scopeFilter = Array.isArray(scopes) && scopes.length > 0 ? new Set(scopes) : null;

    // PRF 扩展词：参与候选收集和降权评分，不覆盖原始 queryTokens 的 idf。
    const expWeight = Array.isArray(expansionTokens) && expansionTokens.length > 0
      && Number.isFinite(expansionWeight) && expansionWeight > 0
      ? Math.min(1, expansionWeight) : 0;
    const expTokens = expWeight > 0 ? expansionTokens : [];

    // ── v3.17（噪声方向 1）：**候选集的共现门槛**（默认 0 = 关闭，需实测后再开）──
    //
    // 病灶：候选收集是倒排**并集** —— 命中任意 1 个 token 就入池。
    // 一个高频弱词（今天/我的/的）能把几百上千条无关记录拉进来，
    // 后续评分再精确也救不回（它们是靠「单弱词命中」拿到 minScore 以上的分进池的）。
    //
    // 治法与 findNearDuplicate 的 D3 count filter 同源：先统计**实词**（非弱 token）命中数，
    // 只有实词数 ≥ 3 的查询才启用门槛，要求候选至少命中 minCoverage 个实词。
    // 短查询（≤2 实词）保持原并集行为不变 —— 那时候「只命中 1 个词」往往是唯一线索。
    //
    // 为什么默认 0：这是**召回侧的减法**，任何门槛都可能砍掉「命中 1 个高 idf 词的真证据」。
    // 交接文档的教训是「检索侧的减法几乎全是零收益」，所以必须先做 A/B 再决定开不开。
    const minCoverage = Number.isFinite(options.minCoverage) ? Math.max(0, Math.floor(options.minCoverage)) : 0;
    const strongTokens = queryTokens.filter((token) => !isWeakQueryToken(token));
    const candidates = new Set();
    if (minCoverage > 0 && strongTokens.length >= 3) {
      // 共现计数：只有实词参与，弱词不算（否则「的/我的」又能把人拉进来）
      const coverCount = new Map();
      for (const token of strongTokens) {
        const posting = this._postings.get(token);
        if (!posting) continue;
        for (const id of posting) coverCount.set(id, (coverCount.get(id) || 0) + 1);
      }
      for (const [id, count] of coverCount) if (count >= minCoverage) candidates.add(id);
      // 扩展词（PRF）走原并集：它们本来就只是补召回，再套门槛会和主查询重复计一遍
      for (const token of expTokens) {
        const posting = this._postings.get(token);
        if (!posting) continue;
        for (const id of posting) candidates.add(id);
      }
    } else {
      for (const token of queryTokens) {
        const posting = this._postings.get(token);
        if (!posting) continue;
        for (const id of posting) candidates.add(id);
      }
      // 扩展词独立扩充候选集（这是 PRF 召回补位的核心）
      for (const token of expTokens) {
        const posting = this._postings.get(token);
        if (!posting) continue;
        for (const id of posting) candidates.add(id);
      }
    }
    if (candidates.size === 0) return [];
    const total = this._corpusSize();
    const idf = new Map();
    for (const token of queryTokens) idf.set(token, this._idf(token, total));
    // 扩展词以降权 idf 注入（不覆盖原有 token，避免 PRF 词把真实 query 词的权重压掉）
    const baseTokenSet = new Set(queryTokens);
    if (expWeight > 0) {
      for (const token of expTokens) {
        if (!baseTokenSet.has(token)) idf.set(token, this._idf(token, total) * expWeight);
      }
    }
    // scoreItem 收到合并后的 token 列表：原 queryTokens 在前，扩展词在后（idf 已降权）
    const allQueryTokens = expWeight > 0
      ? [...queryTokens, ...expTokens.filter((t) => !baseTokenSet.has(t))]
      : queryTokens;

    // 预先为每个 query token 算好同义词列表，避免在候选循环里对每条候选重复调用 synonymsFor。
    // （原实现：N 候选 × M token 次调用 synonymsFor，每次都重新遍历概念表 + includes 去重。）
    const normalizedForMap = normalizeQueryTokens(allQueryTokens);
    const synonymMap = new Map();
    for (const token of normalizedForMap) {
      if (!synonymMap.has(token)) synonymMap.set(token, synonymsFor(token));
    }

    const scored = [];
    for (const id of candidates) {
      const item = this.items.get(id);
      if (!item || item.status !== "active") continue;
      if (typeFilter && !typeFilter.has(item.type)) continue;
      if (scopeFilter && !scopeFilter.has(scopeOf(item))) continue;
      const result = scoreItem(item, allQueryTokens, {
        now, idf, total, synonymMap,
        // v3.17（噪声方向 2）：coverage 权重透传（默认 0.4 = 现状）
        ...(Number.isFinite(options.coverageWeight) ? { coverageWeight: options.coverageWeight } : {}),
      });
      let score = result.score;
      let reasons = result.reasons;
      // 问法侧独立加分：用**问法倒排自己的** df 算 idf（与正文 df 不同源，不互相稀释）
      if (qWeight > 0) {
        const qTokens = this._qTokens.get(id);
        if (qTokens && qTokens.size > 0) {
          const qTotal = Math.max(1, this._qTokens.size);
          let hitWeight = 0;
          let maxWeight = 0;
          for (const token of allQueryTokens) {
            const qdf = this._qPostings.get(token)?.size ?? 0;
            const maxIdf = Math.log(1 + (qTotal + 0.5) / 0.5);
            const weight = qdf > 0 ? Math.log(1 + (qTotal - qdf + 0.5) / (qdf + 0.5)) : maxIdf;
            maxWeight += maxIdf;
            if (qTokens.has(token)) hitWeight += weight;
          }
          if (maxWeight > 0 && hitWeight > 0) {
            score += qWeight * (hitWeight / maxWeight);
            reasons = [...reasons, "qfield:" + (hitWeight / maxWeight).toFixed(3)];
          }
        }
      }
      if (score < minScore) continue;
      scored.push({ item, score, reasons });
    }
    if (scored.length === 0) return [];
    scored.sort((a, b) => b.score - a.score);
    // v2.3：**MMR 的池子上限**。
    //
    // 病灶（M02 18319 条库实测，单次检索 >22 秒，392 题要跑 2.5 小时）：
    //   pool = limit*4。调用方 hybrid 用 k*3=900 调进来 → pool=3600 → MMR 是 O(n³)，
    //   3600 条直接分钟级。而块最终只要 300 条，池子深处的条目根本没机会进块。
    // 修法：pool 硬上限 800；超过 800 时用「文本前缀 + 包含关系」的廉价去重（O(n)）。
    // v3.3：池子硬上限 400（MMR O(n³)，400 条约 0.5–1 秒；limit*4 在 k=900 时是 3600 → 分钟级）。
    // 保留 MMR 本身 —— v2.3 曾用廉价去重替代，实测 M01 掉 2.6 个点。
    const rawPool = scored.slice(0, Math.max(limit * 4, limit));
    const poolCap = 400;
    const pool = rawPool.length > poolCap ? rawPool.slice(0, poolCap) : rawPool;
    const diversified = mmr(pool, 0.7);
    return diversified.slice(0, limit).map((entry) => ({
      item: cloneItem(entry.item),
      score: entry.score,
      reasons: entry.reasons,
    }));
  }

  /**
   * v3.16：**问法倒排检索**（独立的第二召回路）。
   *
   * 与 search() 的区别只有两点，且都是刻意的：
   *   1. 用的是 _qPostings（问法文本建出来的倒排），不是原文倒排；
   *   2. 分数只用于**排名次**，调用方只拿名次去做 RRF —— 问法的 idf 与原文的 idf
   *      是两套量纲，绝不能混进同一个分数里相加。
   *
   * 为什么不复现 scoreItem 的完整加权（类型/时间/importance）：
   * 这一路的职责是「换一种说法能不能找到」，把先验再叠一遍会让它和词面路同质化。
   * @param {string} query
   * @param {{ k?: number, minChars?: number }} [options]
   * @returns {Array<{ item: object, score: number, rank: number }>}
   */
  searchQuestions(query, options = {}) {
    const queryTokens = tokenize(query);
    if (queryTokens.length === 0) return [];
    const limit = Number.isFinite(options.k) && options.k > 0 ? Math.floor(options.k) : 200;
    // v3.16：**scopes 与 types 必须过滤**（与 search() 对齐）。
    //
    // 病灶：这里早先只判 status==='active'。当前全库都是 user:local 所以没出事，
    // 但一旦有 session:<id> 隔离或共享库，问法路会把别的 scope 的条目塞进 RRF，
    // 而主路已经过滤掉了 —— 两边口径不一致，等于绕过隔离。
    // 与 v0.7.10 修「types 只过滤词面路、向量路把别的类型带回来」是同一类坑。
    const typeFilter = Array.isArray(options.types) && options.types.length > 0 ? new Set(options.types) : null;
    const scopeFilter = Array.isArray(options.scopes) && options.scopes.length > 0 ? new Set(options.scopes) : null;
    const total = Math.max(1, this._qTokens.size);
    const idf = new Map();
    for (const token of queryTokens) {
      const df = this._qPostings.get(token)?.size ?? 0;
      idf.set(token, df > 0 ? Math.log(1 + (total - df + 0.5) / (df + 0.5)) : 0);
    }
    const scored = new Map();
    for (const token of queryTokens) {
      const posting = this._qPostings.get(token);
      if (!posting) continue;
      const weight = idf.get(token) || 0;
      for (const id of posting) scored.set(id, (scored.get(id) || 0) + weight);
    }
    if (scored.size === 0) return [];
    const hits = [];
    for (const [id, score] of scored) {
      const item = this.items.get(id);
      if (!item || item.status !== "active") continue;
      if (typeFilter && !typeFilter.has(item.type)) continue;
      if (scopeFilter && !scopeFilter.has(scopeOf(item))) continue;
      hits.push({ item: cloneItem(item), score, rank: 0 });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit).map((hit, index) => ({ ...hit, rank: index + 1 }));
  }

  /**
   * 找近似重复条目（v0.7.10 —— 验收报告 P0-1：ingest 去重是 M02 的 O(n) 根源）。
   *
   * **为什么不能用 search()**：`addCandidate` 每写一条候选就调一次
   * `store.search(summary, { k: 5 })`，而 search 会对**倒排候选集里的每一条**跑
   * `scoreItem`（含分句、同义扩展、类型/时间加权、MMR）。实测 14k 条库、常见查询
   * 倒排候选 = 14000 条时，单次 search 164 ms。库越大候选越多 → ingest 成本 O(n) 增长
   * → M02 后段速率从 441 轮/分掉到 129 轮/分、25 分钟只跑到 cutoff 3259/5413。
   *
   * **这里只做去重需要的那一点事**：
   *   1. 取 query 里 **df 最小的若干 token** 的倒排做交集 —— 重复条目必然共享罕见 token；
   *   2. 对交集里的 id 做 token Jaccard（用现有的 itemTokens 缓存）；
   *   3. 不展开同义词、不跑 MMR、不算类型/时间/importance 权重。
   *
   * 语义边界：**只回答「有没有近似重复」**，不排序、不打分、不返回 reasons。
   *
   * @param {string} text
   * @param {{ maxCandidates?: number, threshold?: number, types?: string[] }} [options]
   * @returns {Array<{ id: string, similarity: number, item: object }>}
   */
  findNearDuplicate(text, options = {}) {
    const value = String(text || "");
    if (!value) return [];
    const threshold = Number.isFinite(options.threshold) ? options.threshold : 0.8;
    const maxCandidates = Number.isFinite(options.maxCandidates) ? Math.max(1, Math.floor(options.maxCandidates)) : 200;
    const minPool = Number.isFinite(options.minPool) ? Math.max(1, Math.floor(options.minPool)) : 50;
    const out = [];

    // ---- D1：精确路径（规范化文本哈希表）----
    // 完全相同的文本必须**无条件**命中，不经过任何剪枝 ——
    // 旧实现里它要依赖「倒排交集」能不能碰到自己，取决于词频运气。
    const exact = normalizeText(value);
    if (exact) {
      const sameIds = this._byNormalized.get(exact);
      if (sameIds && sameIds.size > 0) {
        for (const id of sameIds) {
          const item = this.items.get(id);
          if (!item || item.status !== "active") continue;
          if (Array.isArray(options.types) && options.types.length > 0 && !options.types.includes(item.type)) continue;
          out.push({ id, similarity: 1, item });
        }
        // v0.8.1 修正（补丁单 §4 I2b 暴露）：这里**不能提前 return**。
        // 实测反例：库里有 270 种组合的无后缀同质语料，查询文本恰好是库里某一条，
        // 但用户要的是「与我刚存的那条近似」——提前返回只给出那条精确命中，
        // 近似条目（J=0.778，达标）被完全漏掉，I2b 直接红。
        // 正确语义是「返回所有 ≥ threshold 的命中，按相似度降序」，
        // 精确命中只是其中相似度最高的那一批。继续往下走 D3。
      }
    }

    const probeTokens = new Set(tokenize(String(options.tokenSource || value)));
    if (probeTokens.size === 0) return [];

    // ---- D2：Jaccard 上界 size filter ----
    // J(A,B) ≤ min(|A|,|B|)/max(|A|,|B|)，所以长度比超出 1/t 的条目**数学上**
    // 不可能达标 —— 过滤它们零损失，却能挡掉大量长度差异大的条目。
    const probeSize = probeTokens.size;
    const minLen = Math.max(1, Math.floor(probeSize * threshold));
    const maxLen = Math.ceil(probeSize / threshold);

    // ---- D3（v0.8.1 修正）：count filter —— 无损，无 cap，无顺序依赖 ----
    //
    // 0.8.0 的实现有两处结构性问题（补丁单 §2 实测）：
    //   ① 只用「最稀有 token 的倒排」起步 → 该 token 是查询独有时候选集 = {自己}；
    //   ② 超 cap 时按**入库顺序**截断 → posting 是 Set，迭代顺序 = 入库顺序，
    //      所以等价于「取最稀有 token 下最早入库的 800 条」，与相关性无关。
    //      实测 14k 同质库：目标在最稀有 posting 的第 1561/1561 位 → 必被丢弃 → 漏检。
    //
    // count filter 的数学依据：
    //   J(A,B) ≥ t  ⟹  |A∩B| ≥ t·|A∪B| ≥ t·|A|
    //   所以「候选与 probe 共享 ≥ ceil(t·|A|) 个 token」是**必要条件**。
    //   只保留满足该条件的候选 → 无损（不会漏掉任何达标项），且**不需要 cap**，
    //   也不依赖任何迭代顺序。
    //
    // 代价：遍历 Σ|posting|。14k 同质库约 15 × 1561 ≈ 23k 次 Map 操作，实测量级可接受
    // （bench 里 p95 仍远低于 50ms 门槛）。这条代价是**为无损性付的**，是有意的。
    const need = Math.max(1, Math.ceil(threshold * probeSize));
    const counts = new Map();
    for (const token of probeTokens) {
      const posting = this._postings.get(token);
      if (!posting || posting.size === 0) continue;
      for (const id of posting) counts.set(id, (counts.get(id) || 0) + 1);
    }
    if (counts.size === 0) return [];
    const candidates = new Set();
    for (const [id, count] of counts) {
      if (count >= need) candidates.add(id);
    }
    if (candidates.size === 0) return [];

    // ---- 逐候选算 Jaccard（D2 长度过滤前置）----
    for (const id of candidates) {
      const item = this.items.get(id);
      if (!item || item.status !== "active") continue;
      if (Array.isArray(options.types) && options.types.length > 0 && !options.types.includes(item.type)) continue;
      // 口径必须与 probe 一致：只用词面原文 token（不含同义扩展），否则 union 被撑大。
      const itemTok = this._plainTokensOf(item);
      if (itemTok.size === 0) continue;
      if (itemTok.size < minLen || itemTok.size > maxLen) continue;
      let inter = 0;
      const [small, large] = itemTok.size <= probeSize ? [itemTok, probeTokens] : [probeTokens, itemTok];
      for (const token of small) if (large.has(token)) inter += 1;
      const union = itemTok.size + probeSize - inter;
      const similarity = union > 0 ? inter / union : 0;
      if (similarity >= threshold) {
        // 已在 D1 精确路径里给出（similarity=1）的不重复 push
        let seen = false;
        for (const entry of out) if (entry.id === id) { seen = true; break; }
        if (!seen) out.push({ id, similarity, item });
      }
    }
    // ---- D4：按相似度降序，让调用方的 hits[0] 语义明确 ----
    out.sort((a, b) => (b.similarity - a.similarity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return out;
  }

  // ------------------------------------------------------------ 子句二级索引

  /**
   * 给一条 active 条目建子句索引（假定该 id 当前不在索引里）。
   * 只给"长且非技术文本"的条目建；片段切不出 token 的直接跳过。
   * @param {object} item
   */
  _indexItemClauses(item) {
    if (!shouldIndexClauses(item, { minChars: this._clauseOptions.indexMinChars })) return;
    const entries = clauseEntriesOf(item, {
      maxChars: this._clauseOptions.maxChars,
      maxClauses: this._clauseOptions.maxClauses,
      minChars: this._clauseOptions.minChars,
    });
    const clauses = [];
    const tokenSets = [];
    const lengths = [];
    for (const entry of entries) {
      const tokens = tokenize(entry.text);
      // 一个片段没切出任何 token（纯符号/纯标点）就没有检索价值，跳过以免污染 df。
      if (tokens.length === 0) continue;
      clauses.push(entry.text);
      tokenSets.push(new Set(tokens));
      lengths.push(tokens.length);
    }
    if (clauses.length === 0) return;
    // 形状说明：tokens/lengths 是**逐片段**的数组（一个片段一个 token 集合），
    // 契约里的"tokens: Set[]"就是这个意思 —— 子句级 BM25 的文档单元是片段，不是父条目。
    let tokenTotal = 0;
    for (const length of lengths) tokenTotal += length;
    this._clauseById.set(item.id, {
      clauses,
      tokens: tokenSets,
      lengths,
      stats: { clauses: clauses.length, tokens: tokenTotal },
      sig: clauseSignatureOf(item),
    });
    for (let i = 0; i < clauses.length; i += 1) {
      this._clauseCount += 1;
      this._clauseLenSum += lengths[i];
      // df 按"片段数"计（不是按条目数）：一个 token 在同一父条目的两个片段里命中，
      // 对子句级 BM25 就是两个文档命中，这样 idf 才和文档单元一致。
      for (const token of tokenSets[i]) {
        let posting = this._clausePostings.get(token);
        if (!posting) {
          posting = new Set();
          this._clausePostings.set(token, posting);
        }
        posting.add(item.id);
        this._clauseDf.set(token, (this._clauseDf.get(token) || 0) + 1);
      }
    }
  }

  /**
   * 从子句索引里摘掉一个条目。必须按"片段"回退 df，
   * 否则 idf 会随删除次数漂移（同一 token 在一个条目的多个片段里各计一次）。
   * @param {string} id
   */
  _removeClauseIndex(id) {
    const entry = this._clauseById.get(id);
    if (!entry) return;
    this._clauseById.delete(id);
    for (let i = 0; i < entry.clauses.length; i += 1) {
      this._clauseCount -= 1;
      this._clauseLenSum -= entry.lengths[i];
      for (const token of entry.tokens[i]) {
        const df = (this._clauseDf.get(token) || 0) - 1;
        if (df > 0) this._clauseDf.set(token, df);
        else this._clauseDf.delete(token);
        const posting = this._clausePostings.get(token);
        if (!posting) continue;
        posting.delete(id);
        if (posting.size === 0) this._clausePostings.delete(token);
      }
    }
  }

  /**
   * 全量重建子句索引（init 末尾 / compact 之后 / 改了切分参数时）。
   * 为什么公开：切分参数是运行时配置，改了必须能重算，否则只能重启进程。
   * @param {{ maxChars?: number, maxClauses?: number, minChars?: number, indexMinChars?: number }} [options]
   * @returns {{ items: number, clauses: number }}
   */
  _rebuildClauseIndex(options = {}) {
    if (options && typeof options === "object" && Object.keys(options).length > 0) {
      this._clauseOptions = normalizeClauseOptions({ ...this._clauseOptions, ...options });
    }
    // 修复 5：重建期间索引处于「半清空」状态，先把就绪标记放下；
    // 中途抛错时它保持 false，检索入口据此返回空，而不是拿半截索引当成完整结果。
    this.clauseIndexReady = false;
    this._clauseById.clear();
    this._clausePostings.clear();
    this._clauseDf.clear();
    this._clauseCount = 0;
    this._clauseLenSum = 0;
    for (const item of this.items.values()) {
      if (item.status !== "active") continue;
      this._indexItemClauses(item);
    }
    // 修复 5：只有重建真的跑完，子句索引才算可用。
    // init 若在中途抛错（比如这里抛），catch 会把它复位为 false —— 检索入口据此降级。
    this.clauseIndexReady = true;
    return { items: this._clauseById.size, clauses: this._clauseCount };
  }

  /**
   * 子句级检索（BM25 变体，clause 为文档单元）。
   * - 只扫 active + 有子句索引的条目；
   * - 每个父条目取「最高分片段」为主分，另有 minor 加分（多片段命中，封顶避免长条目霸榜）；
   * - 返回按父条目聚合后的结果，按 score 降序，最多 k 条。
   * @param {string} query
   * @param {{ k?: number, scopes?: string[], minScore?: number, now?: number, clauseWeight?: number }} [options]
   *   now 只为与 search() 的调用形态对齐而接受；子句打分不做时间衰减 ——
   *   "这条记忆是多久以前的"是父条目级信号，已经由一级检索的路承担，
   *   子句路再做一遍就等于两路同质化，融合失去意义。
   * @returns {Array<{item: object, score: number, bestClause: string, bestIndex: number, matchedClauses: string[], reasons: string[]}>}
   */
  searchClauses(query, options = {}) {
    // 修复 5：init 失败时 _rebuildClauseIndex 可能压根没执行（索引为空）。
    // 这里直接返回空数组而不是抛错：调用方（hybrid 融合）只需要知道「这一路没有结果」，
    // 一级检索仍然可用，插件不至于因为子句路而整条失效。
    if (!this.clauseIndexReady) return [];
    const opts = options && typeof options === "object" ? options : {};
    const k = Number.isFinite(opts.k) ? Math.max(1, Math.floor(opts.k)) : 8;
    const minScore = Number.isFinite(opts.minScore) ? opts.minScore : 0.01;
    const scopeFilter = Array.isArray(opts.scopes) && opts.scopes.length > 0 ? new Set(opts.scopes) : null;
    const clauseWeight = Number.isFinite(opts.clauseWeight) ? Math.min(2, Math.max(0, opts.clauseWeight)) : 1;
    const queryTokens = tokenize(query);
    if (queryTokens.length === 0 || this._clauseCount === 0) return [];

    const total = this._clauseCount;
    const avgLen = this._clauseLenSum > 0 ? this._clauseLenSum / total : 1;
    // 只在查询 token 命中的片段上算分：倒排候选集天然很小，不必扫全库。
    const candidateIds = new Set();
    for (const token of queryTokens) {
      const posting = this._clausePostings.get(token);
      if (!posting) continue;
      for (const id of posting) candidateIds.add(id);
    }
    if (candidateIds.size === 0) return [];

    // BM25 参数：k1=1.2 / b=0.75 与 v0.5.1 的长度归一化同源，便于对照实验。
    const k1 = 1.2;
    const b = 0.75;
    // idf 与查询无关（只取决于 df 和片段总数），先算一次，避免在片段循环里重复取对数。
    const idf = new Map();
    for (const token of queryTokens) {
      const df = this._clauseDf.get(token) || 0;
      idf.set(token, df > 0 ? Math.log(1 + (total - df + 0.5) / (df + 0.5)) : 0);
    }
    const scores = [];
    for (const id of candidateIds) {
      const item = this.items.get(id);
      if (!item || item.status !== "active") continue;
      if (scopeFilter && !scopeFilter.has(scopeOf(item))) continue;
      const entry = this._clauseById.get(id);
      if (!entry) continue;
      const perClause = [];
      for (let i = 0; i < entry.clauses.length; i += 1) {
        const tokens = entry.tokens[i];
        let score = 0;
        for (const token of queryTokens) {
          if (!tokens.has(token)) continue;
          // BM25 的 tf 恒为 1（query 侧去重，片段侧也是 Set），
          // 长度归一化用"该片段 token 数 / 全体片段平均 token 数"。
          const norm = 1 - b + b * (entry.lengths[i] / Math.max(1, avgLen));
          score += (idf.get(token) || 0) * ((k1 + 1) / (k1 + norm));
        }
        if (score <= 0) continue;
        perClause.push({ index: i, score, text: entry.clauses[i] });
      }
      if (perClause.length === 0) continue;
      perClause.sort((a, b2) => b2.score - a.score || a.index - b2.index);
      const best = perClause[0];
      // 多片段命中是"这条记忆确实相关"的弱证据：给一点加分，但封顶 40%，
      // 否则长条目靠片段数就能霸榜，反而退回整条检索的老问题。
      const extraClauses = Math.min(perClause.length - 1, 3);
      const multiBonus = Math.min(0.4, extraClauses * 0.12);
      // importance 只做轻加权（0.85–1.15）：子句相关性才是主信号，别把整条 scoreItem 的
      // 先验（类型/时间/承诺）复制一遍 —— 那会让子句路和一级检索同质化，融合就没意义了。
      const importanceMult = 0.85 + 0.3 * clamp01(item.importance, 0.5);
      const score = best.score * (1 + multiBonus) * importanceMult * clauseWeight;
      scores.push({
        item,
        score,
        bestClause: best.text,
        bestIndex: best.index,
        matchedClauses: perClause.map((entry2) => entry2.text),
      });
    }
    if (scores.length === 0) return [];
    scores.sort((a, b2) => b2.score - a.score);
    return scores
      .filter((entry) => entry.score >= minScore)
      .slice(0, k)
      .map((entry) => ({
        item: cloneItem(entry.item),
        score: entry.score,
        bestClause: entry.bestClause,
        bestIndex: entry.bestIndex,
        matchedClauses: [...entry.matchedClauses],
        reasons: ["clause:" + entry.bestIndex],
      }));
  }

  /** 子句索引规模统计（测试/面板/日志用）。 */
  clauseIndexStats() {
    return {
      items: this._clauseById.size,
      clauses: this._clauseCount,
      postings: this._clausePostings.size,
      avgClauseLen: this._clauseCount > 0 ? this._clauseLenSum / this._clauseCount : 1,
      // 修复 5：面板/日志能直接看出「子句索引到底有没有建起来」，
      // 不必再从 items=0 去猜是「库太小」还是「init 半途失败」。
      ready: this.clauseIndexReady,
    };
  }

  /**
   * 只读开关（评测规则 3 的实现点）。
   *
   * 为什么需要：评测协议要求 `retrieve()` **只读** —— 不许把考题或答案写进记忆。
   * 此前插件没有这道闸门，唯一的保障是适配桥在 retrieve 外围调 `store.setReadOnly(true)`，
   * 但**该方法在 plugin_base 里根本不存在**（桥里那句 `typeof store.setReadOnly !== 'function'`
   * 恒成立 → 直接跳过护栏，一次都没生效过）。
   *
   * 后果（实测链路）：`memory_search` / `memory_get` 内部调 `store.recordAccess()`，
   * 它把「本次考题命中的记忆 id + 时间戳」经 30 秒去抖后 append 进 `access.jsonl`；
   * 同时改内存里的 lastAccess → 经 recency 权重间接影响**后续几轮**的检索排序。
   *
   * 现在：闸门下沉到 store 层，`_append` / `flushAccess` / `recordAccess` 三处拦截，
   * 不再依赖调用方自觉。
   * @param {boolean} on
   */
  setReadOnly(on) {
    this._readOnly = on === true;
    return this._readOnly;
  }

  /** 当前是否处于只读态。 */
  isReadOnly() {
    return this._readOnly === true;
  }

  /**
   * 批量记录访问：accessCount++、lastAccess=now（内存立即生效），
   * 落盘按 accessWriteDelayMs 合并：窗口内同一 id 只写一行（P0 治写放大）。
   * @param {string[]} ids
   * @returns {number} 实际更新的条数
   */
  recordAccess(ids = []) {
    this._assertOpen();
    // 只读闸门（评测规则 3）：retrieve 期间的「考题命中」不应改变 lastAccess/accessCount。
    // 直接返回 0（既不改内存也不落盘）—— 改内存会经 recency 权重间接影响后续检索排序，
    // 那同样是「检索结果污染了检索」。
    if (this._readOnly) return 0;
    const now = Date.now();
    let updated = 0;
    for (const id of Array.isArray(ids) ? ids : []) {
      const current = this.items.get(id);
      if (!current) continue;
      const item = normalizeItem({
        ...current,
        accessCount: (current.accessCount || 0) + 1,
        lastAccess: now,
      });
      this._applyUpsert(item);
      this._pendingAccess.add(id);
      updated += 1;
    }
    if (updated > 0) this._scheduleAccessFlush();
    return updated;
  }

  /**
   * 批量写回访问计数（改进 1 配套）。
   * 评测脚手架需要「考题访问计数用完即还原」，但如果用 update() 写回，
   * 会走 _append 把完整 item 重新追加进 items.jsonl —— 正是我们要消掉的写放大。
   * 这里只改内存 + 写 access.jsonl。
   * @param {Array<{id: string, accessCount: number, lastAccess: number}>} rows
   * @returns {number} 写回的条数
   */
  restoreAccessValues(rows = []) {
    this._assertOpen();
    const lines = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row.id !== "string") continue;
      const item = this.items.get(row.id);
      if (!item) continue;
      if (Number.isFinite(row.accessCount)) item.accessCount = row.accessCount;
      if (Number.isFinite(row.lastAccess)) item.lastAccess = row.lastAccess;
      lines.push(JSON.stringify({
        id: row.id,
        accessCount: Number.isFinite(item.accessCount) ? item.accessCount : 0,
        lastAccess: Number.isFinite(item.lastAccess) ? item.lastAccess : 0,
      }));
    }
    if (lines.length === 0) return 0;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.accessPath, lines.join("\n") + "\n", "utf8");
    return lines.length;
  }

  /**
   * 统计：{ total, active, byType }，v3.17 起附带健康度诊断字段。
   *
   * 新增三项全部来自 Cloud 报告缺陷 3：面板只看得到总条数，
   * 于是「重启跳过了 N 行」「N 条 active 没有向量（检索退化成纯词面）」这类
   * 会静默降低效果的问题，用户在界面上完全没有可见性。
   * 只加字段、不改旧字段语义（老调用方按 { total, active, byType } 取值不受影响）。
   */
  stats() {
    const byType = {};
    let active = 0;
    let noVector = 0;
    for (const item of this.items.values()) {
      byType[item.type] = (byType[item.type] || 0) + 1;
      if (item.status === "active") {
        active += 1;
        if (!Array.isArray(item?.meta?.embedding) || item.meta.embedding.length === 0) noVector += 1;
      }
    }
    return {
      total: this.items.size,
      active,
      byType,
      noVector,
      skippedLines: this.skippedLines,
      lineCount: this.lineCount,
      // 修复 1：init/append 自动修复的半行/坏行处理量（可观测，不静默）。
      repairedLines: this.repairedLines,
      repairedTail: this.repairedTail,
      // 修复 5：初始化是否完整成功。ready=false 时检索入口会降级为空结果，
      // 面板/日志据此能看出「插件还在跑，但 store 并不可用」。
      ready: this.ready,
      clauseIndexReady: this.clauseIndexReady,
      // v0.8.15：遗忘的「延迟合并 compact」状态。compactPending=true 表示
      // 「内存已遗忘、磁盘历史行还没重写」，可观测但不影响读路径（读路径只看内存）。
      compactPending: this._compactDue,
      compactCount: this.compactCount,
      // 延迟路径上的 compact 失败没法同步抛回 forget()，这里是它唯一的外部可观测出口
      // （另有 _warn 日志）；成功清理后归 null。带 tmpPath，便于人工恢复。
      lastCompactError: this._lastCompactError
        ? this._compactFailureText(this._lastCompactError).slice(0, 200)
        : null,
    };
  }

  /** 关闭仓库（挂起的 access 先合并落盘，待处理的遗忘清理再落盘，最后标记为关闭）。 */
  close() {
    if (this.closed) return;
    try {
      this.flushAccess();
    } catch {
      // 关闭阶段的写盘失败不阻塞关闭
    }
    // v0.8.15：延迟 compact 只是「晚一点」，绝不能变成「不做」——
    // 关闭（含进程退出、插件重载）是最后一个能保证清理发生的时间点。
    // 这里失败只告警、不阻塞关闭：内存态已是 tombstone，磁盘残留问题会经日志暴露，
    // 且 _lastCompactError 仍留给后续 flushCompaction()/stats 观察。
    try {
      this.flushCompaction();
    } catch (error) {
      this._warn("close: pending compaction after forget failed; plaintext may remain on disk", {
        file: this.filePath,
        tmpPath: typeof error?.tmpPath === "string" ? error.tmpPath : null,
        error: String((error && error.message) || error),
      });
    }
    this._cancelAccessTimer();
    this._cancelCompactTimer();
    this._pendingAccess.clear();
    this.closed = true;
  }
}