/**
 * summary.js — 会话级摘要（M2）：把一段会话压成一条可检索的摘要记忆。
 *
 * 目标：让“伪无限记忆”有第一层压缩——原始对话不必每轮回灌，但一段会话的
 * 主线要能以一条 episodic 摘要留在库里，原始细节仍可通过 memory_get 追溯。
 *
 * 设计约束（DESIGN.md P2）：
 * - 纯函数、零依赖、不调用模型；没有 LLM 也能工作；
 * - 摘要只是“有损摘要 + 无损指针”：meta.coveredIds / scope 记录来源；
 * - 疑问句、元问题、技术自述不进摘要，避免污染；
 * - 输出长度可控（默认 220 字），便于塞进 400 token 的记忆块。
 */

const DEFAULT_MAX_CHARS = 220;
const MAX_LINE_CHARS = 120;

/** 纯疑问/元问题：不进摘要（“还有哪些没开始吗”“你还记得吗”）。 */
const QUESTION_RE = /(?:吗|呢|么|嘛)\s*[？?]?\s*$/u;
const META_RE = /^(?:你(?:还)?记得|你还知道|刚才说|上面说|继续|然后呢|还有(?:哪些|什么)|是否|为什么|怎么办)/u;
/** 技术/工程自述：路径、URL、代码、命令、参数。 */
const TECH_RE = /(https?:\/\/|[A-Za-z]:\\|\/(?:src|usr|etc)\/|\b(?:npm|pnpm|git|node|curl|import|export|function|const|let)\b|```|package\.json)/iu;

function clip(text, max) {
  const value = String(text ?? "").replace(/\s+/gu, " ").trim();
  // 修复：按**码点**截断，避免把代理对（emoji / CJK 扩展区）切成半个字符。
  // 旧实现用 slice(0, max-1) 按 UTF-16 code unit 切，边界落在代理对中间会产出乱码。
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  return chars.slice(0, Math.max(0, max - 1)).join("") + "…";
}

/**
 * 这句话是否适合进入会话摘要。
 * @param {string} text
 * @returns {boolean}
 */
export function isSummarizableLine(text) {
  const value = String(text ?? "").replace(/\s+/gu, " ").trim();
  if (value.length < 4) return false;
  if (value.length > 4000) return false;
  if (QUESTION_RE.test(value) && value.length <= 40) return false;
  if (META_RE.test(value)) return false;
  if (TECH_RE.test(value)) return false;
  return true;
}

/**
 * 从一组用户消息里挑出适合摘要的句子（保序、去重、裁剪长度）。
 * @param {string[]} lines
 * @param {{ maxLines?: number }} [options]
 * @returns {string[]}
 */
export function pickSummaryLines(lines, options = {}) {
  const maxLines = Number.isFinite(options.maxLines) ? Math.max(1, Math.floor(options.maxLines)) : 6;
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(lines) ? lines : []) {
    if (!isSummarizableLine(raw)) continue;
    const line = clip(raw, MAX_LINE_CHARS);
    const key = line.replace(/[，。！？、,.!?\s]/gu, "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(line);
    if (out.length >= maxLines) break;
  }
  return out;
}

/**
 * 把若干行压成一段摘要文本。
 * @param {string[]} lines
 * @param {{ maxChars?: number, maxLines?: number }} [options]
 * @returns {string}
 */
export function summarizeLines(lines, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) ? Math.max(40, Math.floor(options.maxChars)) : DEFAULT_MAX_CHARS;
  const picked = pickSummaryLines(lines, options);
  if (picked.length === 0) return "";
  if (picked.length === 1) return clip(picked[0], maxChars);
  let text = "";
  for (const line of picked) {
    const next = text ? `${text}；${line}` : line;
    if (next.length > maxChars) {
      if (!text) return clip(line, maxChars);
      break;
    }
    text = next;
  }
  return clip(text, maxChars);
}

function formatClock(ts) {
  const date = new Date(Number.isFinite(ts) ? ts : Date.now());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${month}-${day} ${hour}:${minute}`;
}

/** 同一天只写一次日期：10-24 15:25–16:00；跨天写成 10-24 23:10–10-25 01:20。 */
function formatSpan(start, end) {
  const a = formatClock(start);
  const b = formatClock(end);
  const dayA = a.slice(0, 5);
  const dayB = b.slice(0, 5);
  return dayA === dayB ? `${a}–${b.slice(6)}` : `${a}–${b}`;
}

/** 折叠阶段摘要时去掉子摘要自带的时间前缀，避免“摘要套摘要”。 */
function stripSpanPrefix(text) {
  return String(text || "").replace(/^\d{2}-\d{2}(?: \d{2}:\d{2})?(?:[–-](?:\d{2}-\d{2} )?\d{2}:\d{2})?\s*(?:会话|阶段)：/u, "");
}

/**
 * 是否该把当前缓冲压成一条会话摘要。
 * @param {{ count: number, startedAt?: number, lastAt?: number }} buffer
 * @param {{ minMessages?: number, idleMs?: number, now?: number }} [options]
 * @returns {boolean}
 */
export function shouldFlushSummary(buffer, options = {}) {
  const count = Number.isFinite(buffer?.count) ? buffer.count : 0;
  if (count <= 0) return false;
  const minMessages = Number.isFinite(options.minMessages) ? Math.max(2, Math.floor(options.minMessages)) : 8;
  const idleMs = Number.isFinite(options.idleMs) ? Math.max(1000, Math.floor(options.idleMs)) : 10 * 60 * 1000;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  if (count >= minMessages) return true;
  const lastAt = Number.isFinite(buffer?.lastAt) ? buffer.lastAt : 0;
  return count >= 2 && lastAt > 0 && now - lastAt >= idleMs;
}

/**
 * 构造一条会话摘要记忆（episodic，meta.kind = 'session-summary'）。
 * @param {{
 *   sessionId?: string, scope?: string, lines?: string[], facts?: string[],
 *   startedAt?: number, endedAt?: number, now?: number, maxChars?: number, messageCount?: number
 * }} input
 * @returns {object|null} 可直接交给 store.add 的 item partial
 */
export function buildSessionSummary(input = {}) {
  const lines = Array.isArray(input.lines) ? input.lines : [];
  const facts = Array.isArray(input.facts) ? input.facts : [];
  const maxChars = Number.isFinite(input.maxChars) ? Math.max(40, Math.floor(input.maxChars)) : DEFAULT_MAX_CHARS;
  const body = summarizeLines(lines, { maxChars: Math.floor(maxChars * 0.7) });
  // 事实摘要常常就是某条消息的摘要；已经在 body 里出现过的就不再重复，
  // 否则会出现「同一句在摘要里出现两次」。
  const compact = (text) => String(text || "").replace(/[，。！？、,.!?\s]/gu, "");
  const bodyCompact = compact(body);
  const factPool = pickSummaryLines(facts, { maxLines: 3 }).filter((fact) => {
    const key = compact(fact);
    return key.length > 0 && !bodyCompact.includes(key.slice(0, Math.min(12, key.length)));
  });
  const factText = summarizeLines(factPool, { maxChars: Math.floor(maxChars * 0.3), maxLines: 3 });
  const merged = [body, factText].filter(Boolean).join("；");
  const text = clip(merged, maxChars);
  if (!text) return null;
  const now = Number.isFinite(input.now) ? input.now : Date.now();
  const startedAt = Number.isFinite(input.startedAt) ? input.startedAt : now;
  const endedAt = Number.isFinite(input.endedAt) ? input.endedAt : now;
  const span = formatSpan(startedAt, endedAt);
  const sessionId = String(input.sessionId || "");
  const scope = String(input.scope || (sessionId ? `session:${sessionId}` : "global"));
  const summary = clip(`${span} 会话：${text}`, 200);
  return {
    type: "episodic",
    content: `会话摘要（${span}，${Number.isFinite(input.messageCount) ? input.messageCount : lines.length} 条用户消息）：\n- ${text}`,
    summary,
    importance: 0.7,
    confidence: 0.65,
    source: { kind: "companion-memory", ref: sessionId || scope },
    meta: {
      kind: "session-summary",
      scope,
      sessionId,
      startedAt,
      endedAt,
      messageCount: Number.isFinite(input.messageCount) ? input.messageCount : lines.length,
    },
  };
}

/**
 * 把多条旧会话摘要折叠成一条“阶段摘要”（meta.kind = 'phase-summary'）。
 * @param {{ summaries: object[], scope?: string, now?: number, maxChars?: number }} input
 * @returns {object|null}
 */
export function buildPhaseSummary(input = {}) {
  const summaries = (Array.isArray(input.summaries) ? input.summaries : [])
    .filter((item) => item && (item.summary || item.content));
  if (summaries.length < 2) return null;
  const maxChars = Number.isFinite(input.maxChars) ? Math.max(60, Math.floor(input.maxChars)) : 260;
  // 修复（第三轮 P1-2）：first / last 必须读**同一个已排序数组**。
  //
  // 病灶：`texts` 排了序，但 `first`/`last` 读的是 summaries 的**原始入参顺序**。
  // 而调用方传的是 `[...phases, ...foldableSessions]`（phase 是较新的、排在前面），
  // 于是第二次及以后折叠产出「12-01 15:43–11-29 15:43」这种**时间倒挂**的 span，
  // 而这段前缀直接进 prompt 当时间索引（context.js 的 SPAN_PREFIX_RE 专门识别它）。
  // 实测：startedAt=2026-12-01 > endedAt=2026-11-29。
  const ordered = summaries.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const texts = ordered.map((item) => stripSpanPrefix(String(item.summary || item.content || "").replace(/^[^-]*- /u, "")));
  const text = clip(texts.join("；"), maxChars);
  if (!text) return null;
  const now = Number.isFinite(input.now) ? input.now : Date.now();
  const first = Number(ordered[0]?.createdAt || now);
  const lastItem = ordered[ordered.length - 1];
  const last = Number(lastItem?.updatedAt || lastItem?.createdAt || now);
  const span = formatSpan(Math.min(first, last), Math.max(first, last));
  const scope = String(input.scope || "user:local");
  return {
    type: "episodic",
    content: `阶段摘要（${span}，折叠 ${summaries.length} 段会话）：\n- ${text}`,
    summary: clip(`${span} 阶段：${text}`, 200),
    importance: 0.6,
    confidence: 0.6,
    source: { kind: "companion-memory", ref: scope },
    meta: {
      kind: "phase-summary",
      scope,
      coveredIds: summaries.map((item) => item.id).filter(Boolean),
      foldedCount: summaries.length,
      startedAt: first,
      endedAt: last,
    },
  };
}

/** 摘要类记忆（会话/阶段）判定，供渲染与整理共用。 */
export function summaryKindOf(item) {
  const kind = item?.meta?.kind;
  return kind === "session-summary" || kind === "phase-summary" ? kind : "";
}
