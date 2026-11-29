/**
 * clause-index.js — 长条目的子句切分（纯 ESM，零依赖，不调用模型）。
 *
 * 为什么需要（P0-1，见 NEXT-STEPS.md）：A 层失分题的目标条目多是 250–440 字的长摘要，
 * 整条打分会被长度稀释、整条渲染又吃掉预算。把长条目切成"可独立检索的片段"后，
 * 检索可以给片段打分、按父条目聚合，渲染只带命中片段 —— 不必再和长度较劲。
 *
 * 本模块只做确定性切分与"值不值得建索引"的判定，不含任何具体语料；
 * 规则全部写成通用中文语言现象（句读标点、条件连词、文本字符构成）。
 */

/** 片段字数上限：默认 40。太长的片段会和整条检索一样被长度稀释。 */
const DEFAULT_MAX_CHARS = 40;
/** 片段数上限：默认 12。一条记忆切出几十段会让索引膨胀、也失去"片段=一个事实"的意义。 */
const DEFAULT_MAX_CLAUSES = 12;
/** 过短片段阈值：默认 8。几个字的碎片没有检索价值，还会污染倒排。 */
const DEFAULT_MIN_CLAUSE_CHARS = 8;
/** 建索引的内容门槛：默认 120。短条目整条检索更准，切碎反而丢上下文。 */
const DEFAULT_INDEX_MIN_CHARS = 120;

/** 切分/建索引参数的默认值（store 与测试共用同一份默认，避免两边各写一套数字）。 */
export const CLAUSE_DEFAULTS = Object.freeze({
  maxChars: DEFAULT_MAX_CHARS,
  maxClauses: DEFAULT_MAX_CLAUSES,
  minChars: DEFAULT_MIN_CLAUSE_CHARS,
  indexMinChars: DEFAULT_INDEX_MIN_CHARS,
});

/**
 * 句读边界：中文标点全切；英文的 . 和 , 只在"后面跟空白或位于结尾"时切，
 * 否则 "v1.2"、"3.5"、"e.g." 这类会被拦腰截断。
 */
const ATOM_BOUNDARY_RE = /[；;。！!？?，,、\n\r]+|[.](?=\s|$)|,(?=\s)/gu;
/** 句末标点（用来判断一个片段是否已经讲完一件事）。 */
const SENTENCE_END_RE = /[；;。！!？?.]/u;
/** 条件/前提连词：以它们开头的片段必须带上后文，否则会变成没有前提的错事实。 */
const CONDITION_PREFIXES = Object.freeze([
  "如果",
  "要是",
  "万一",
  "除非",
  "只有",
  "除了",
  "因为",
  "虽然",
  "即使",
  "哪怕",
]);
/**
 * 结论/结果标记：条件前提必须带上它的结论才算完整。
 * "如果下雨" 后面没有"就/才/那么"这类词，说明前提还没收尾，要并上后一段。
 */
const CONSEQUENCE_RE = /(?:就|才|便|则|那么|那就|的话|不然|否则|只好|只能)/u;
/** 占位/未识别文本（OCR 空结果之类）：这些不是真记忆，建索引只会加噪声。 */
const PLACEHOLDER_RE = /图片（未识别出文字）|（OCR\s*未识别出文字）|（图片未识别）|（语音未识别出文字）/u;
/** 代码/日志/路径类文本的结构信号：中文子句检索对它们没有意义。 */
const CODE_SIGNAL_RE = /(?:function|const|let|var|import|export|return|class|async|await|=>|https?:\/\/|[{}][^}]*[}]|\[\])/u;

function toInt(value, fallback, min, max) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function charCount(text) {
  return Array.from(String(text == null ? "" : text)).length;
}

function startsWithCondition(text) {
  const value = String(text == null ? "" : text).trim();
  if (!value) return false;
  return CONDITION_PREFIXES.some((prefix) => value.startsWith(prefix));
}

/**
 * 把文本拆成"原子片段 + 其后的标点"，标点保留下来是为了合并时能还原原文停顿；
 * 先按所有句读标点切，再在第二步决定哪些原子该合成一个可检索片段。
 * @param {string} text
 * @returns {Array<{ text: string, sep: string }>}
 */
function atomsOf(text) {
  // 只接受字符串：数字/对象会被 String() 转成看似有内容的片段，切分器不该隐式接受它们。
  const normalized = typeof text === "string" ? text.replace(/\s+/gu, " ").trim() : "";
  if (!normalized) return [];
  const atoms = [];
  let cursor = 0;
  const push = (content, sep) => {
    const trimmed = content.trim();
    if (!trimmed) {
      // 连续标点（"……？"）只并进前一段的停顿，不产生空片段。
      if (atoms.length > 0 && sep) atoms[atoms.length - 1].sep += sep;
      return;
    }
    atoms.push({ text: trimmed, sep });
  };
  for (const match of normalized.matchAll(ATOM_BOUNDARY_RE)) {
    const sep = match[0].replace(/\s+/gu, "");
    push(normalized.slice(cursor, match.index), sep);
    cursor = match.index + match[0].length;
  }
  push(normalized.slice(cursor), "");
  return atoms;
}

/** 把一组原子还原成片段文本（保留内部标点，末尾标点单独记在 tail 上）。 */
function joinAtoms(atoms) {
  let text = "";
  for (let i = 0; i < atoms.length; i += 1) {
    text += atoms[i].text;
    if (i < atoms.length - 1) text += atoms[i].sep;
  }
  return text;
}

/**
 * 超长片段切成 ≤ maxChars 的块。
 * 优先在片段内部的标点/空白处切（条件句被并长后仍会保留逗号和空格），
 * 只有整块没有任何可切点时（一长串无标点中文/数字）才按字数硬切 ——
 * 按字数硬切会把条件前提和结论拦腰截断，也会把英文单词切开，所以放在最后手段。
 */
function hardSplitClause(clause, maxChars) {
  const chars = Array.from(String(clause.text));
  if (chars.length <= maxChars) return [{ ...clause }];

  // 可切的边界位置（字符下标 +1，表示"切在这一位之后"）：标点与空白之后都算。
  const boundaries = [];
  for (let i = 0; i < chars.length; i += 1) {
    if (/[\s，,、；;。！!？?.]/u.test(chars[i])) boundaries.push(i + 1);
  }

  const out = [];
  let start = 0;
  let guard = 0;
  while (start < chars.length && guard < 10000) {
    guard += 1;
    const limit = start + maxChars;
    if (limit >= chars.length) break;
    // 找不超过上限的最后一个边界；找不到就硬切在上限处。
    let cut = limit;
    for (let i = boundaries.length - 1; i >= 0; i -= 1) {
      if (boundaries[i] <= start) break;
      if (boundaries[i] <= limit) { cut = boundaries[i]; break; }
    }
    out.push(chars.slice(start, cut).join("").trim());
    start = cut;
  }
  out.push(chars.slice(start).join("").trim());
  const chunks = out.filter((chunk) => chunk.length > 0);
  if (chunks.length === 0) return [];
  return chunks.map((text, index) => ({ text, tail: index === chunks.length - 1 ? clause.tail || "" : "" }));
}

/**
 * 相邻短片段合并：碎片（< minChars）没有检索价值，要和邻居并成一个完整片段。
 * 优先并进前一段（保持原文顺序与上文语境）；并进后会超过 maxChars 时改试后一段；
 * 两边都装不下就保留原样 —— 长度上限比"消灭所有碎片"更重要，否则会造出超长片段。
 */
function mergeShortClauses(clauses, { minChars, maxChars }) {
  if (clauses.length <= 1) return clauses;
  const out = [];
  for (let i = 0; i < clauses.length; i += 1) {
    const clause = clauses[i];
    const short = charCount(clause.text) < minChars;
    if (!short) {
      out.push({ ...clause });
      continue;
    }
    const prev = out[out.length - 1];
    if (prev && charCount(prev.text) + charCount(clause.text) <= maxChars) {
      prev.text = prev.text + (prev.tail || "") + clause.text;
      prev.tail = clause.tail;
      continue;
    }
    const next = clauses[i + 1];
    if (next && charCount(clause.text) + charCount(next.text) <= maxChars) {
      // 并进后一段：把当前片段和它的标点一起前移。
      clauses[i + 1] = { text: clause.text + (clause.tail || "") + next.text, tail: next.tail };
      continue;
    }
    out.push({ ...clause });
  }
  return out;
}

/**
 * 段数上限：超出后把尾部合并成一段。
 * 为什么不直接丢弃尾部：尾部往往是"后来发生了什么"的后续事实，
 * 丢信息比片段变长更糟；合并后仍可被检索到，只是精度略降。
 */
function capClauseCount(clauses, maxClauses) {
  if (clauses.length <= maxClauses) return clauses;
  // 保留前 maxClauses-1 段，把其余尾部并成**最后一段**返回（总数正好 maxClauses）。
  // 注意不能并进"最后一个保留段"：那会让保留段超长，等于把上限挪到前面的段上。
  const head = clauses.slice(0, maxClauses - 1).map((clause) => ({ ...clause }));
  const tail = clauses.slice(maxClauses - 1);
  let text = tail[0].text;
  for (let i = 1; i < tail.length; i += 1) {
    text += (tail[i - 1].tail || "") + tail[i].text;
  }
  head.push({ text, tail: tail[tail.length - 1].tail || "" });
  return head;
}

/**
 * 把一段长文本切成可独立检索的片段。
 * - 先按 ；。！？ 换行 切；
 * - 再按 ，、 切（但不切条件句：以 如果/要是/万一/除非/只有/除了/因为/虽然/即使/哪怕 开头的小句要和后文合并）；
 * - 每段 ≤ maxChars（默认 40）；过短的段（<8 字）与相邻段合并；
 * - 段数上限 maxClauses（默认 12），超出后合并尾部；
 * - 返回的每段保留原文顺序。
 * @param {string} text
 * @param {{ maxChars?: number, maxClauses?: number, minChars?: number }} [opts]
 * @returns {string[]}
 */
export function splitIndexClauses(text, opts = {}) {
  const options = opts && typeof opts === "object" ? opts : {};
  const maxChars = toInt(options.maxChars, DEFAULT_MAX_CHARS, 8, 400);
  const maxClauses = toInt(options.maxClauses, DEFAULT_MAX_CLAUSES, 1, 200);
  const minChars = toInt(options.minChars, DEFAULT_MIN_CLAUSE_CHARS, 1, maxChars);

  const atoms = atomsOf(text);
  if (atoms.length === 0) return [];

  // 第一步：把原子片段按"条件句不拆散"的规则分组。
  // 条件小句单独成段会丢掉前提（"只有休息日" 脱离 "我才吃辣" 就成了错事实），
  // 所以以条件连词开头的片段若还没带上结论，就把后一段并进来；
  // 连续前提（如果…，除非…）继续并，直到出现结论标记或句子结束。
  const grouped = [];
  let i = 0;
  while (i < atoms.length) {
    const group = [atoms[i]];
    let cursor = i + 1;
    while (startsWithCondition(group[0].text) && cursor < atoms.length) {
      const last = group[group.length - 1];
      // 已经有结论标记 / 这段本身就是句末：前提已完整，不必再并。
      if (CONSEQUENCE_RE.test(last.text) || SENTENCE_END_RE.test(last.sep)) break;
      group.push(atoms[cursor]);
      cursor += 1;
      // 只并一段结论；并进来的若仍是条件前提，下一轮循环会继续补结论。
      if (!startsWithCondition(group[group.length - 1].text)) break;
    }
    grouped.push({ text: joinAtoms(group), tail: group[group.length - 1].sep || "" });
    i = cursor;
  }

  // 第二步：超长片段硬切，保证每段 ≤ maxChars。
  const sized = grouped.flatMap((clause) => hardSplitClause(clause, maxChars));

  // 第三步：短碎片并入邻段。
  const merged = mergeShortClauses(sized, { minChars, maxChars });

  // 第四步：段数封顶。
  const capped = capClauseCount(merged, maxClauses);

  // 收尾：去空白、去空段；原文顺序保持不变（没有排序，只有合并）。
  return capped.map((clause) => String(clause.text).trim()).filter((clause) => clause.length > 0);
}

/**
 * 一条记忆是否值得建子句索引：summary+content 长度 ≥ minChars（默认 120），
 * 且不是纯技术/占位文本。
 *
 * 为什么门槛是"长度"而不是"类型"：短条目整条检索已经够准，切碎只会丢掉
 * "谁对谁做了什么"的上下文；只有长条目才会被长度稀释。
 * @param {object} item
 * @param {{ minChars?: number }} [opts]
 * @returns {boolean}
 */
export function shouldIndexClauses(item, opts = {}) {
  if (!item || typeof item !== "object") return false;
  const options = opts && typeof opts === "object" ? opts : {};
  const minChars = toInt(options.minChars, DEFAULT_INDEX_MIN_CHARS, 0, 100000);
  const summary = typeof item.summary === "string" ? item.summary : "";
  const content = typeof item.content === "string" ? item.content : "";
  if (!summary.trim() && !content.trim()) return false;
  // 长度按"真正要切分的源文本"计：summary 往往是 content 的前缀（被 clip 到 120 字），
  // 直接相加会把 60 字的短条目算成 120 字而误建索引，所以先去重再比门槛。
  const source = clauseSourceText(item);
  if (charCount(source) < minChars) return false;
  if (PLACEHOLDER_RE.test(content) || PLACEHOLDER_RE.test(summary)) return false;
  return !isTechnicalText(source);
}

/**
 * 纯技术/占位文本判定：中文占比过低，或代码结构信号明显。
 * 这些文本的子句切分对中文语义检索没有收益，建索引只会占内存。
 * @param {string} text
 * @returns {boolean}
 */
function isTechnicalText(text) {
  const chars = Array.from(String(text == null ? "" : text));
  if (chars.length === 0) return true;
  let cjk = 0;
  let asciiWord = 0;
  for (const ch of chars) {
    const code = ch.codePointAt(0);
    if (code >= 0x3400 && code <= 0x9fff) cjk += 1;
    else if (/[A-Za-z0-9]/u.test(ch)) asciiWord += 1;
  }
  // 中文够多就是自然语言，直接看有没有代码结构信号。
  if (cjk >= 8) return CODE_SIGNAL_RE.test(text);

  // 中文很少：区分"英文散文"与"代码/日志/路径/哈希"。
  const value = String(text);
  if (CODE_SIGNAL_RE.test(value)) return true;
  // 完全没空格：路径、ID、base64 这类连续符号串，按字数切开也没有语义。
  const spaces = (value.match(/ /gu) || []).length;
  if (spaces === 0) return true;
  // 空格很多说明是英文散文（有词边界），英文子句同样值得检索。
  if (spaces >= 8) return false;
  // 字符构成以字母数字为主且空格稀疏：代码/表格导出/日志行。
  return asciiWord / chars.length >= 0.6;
}

/**
 * 取一条记忆用于切分片段的源文本。
 *
 * 两个真实存在的形态要处理（都是通用结构，不是某份语料）：
 * 1) 摘要类条目的 content 带结构头（"会话摘要（…）：\n- 正文"），
 *    这部分是格式而非事实，进索引只会让片段里混进时间区间和条数；
 * 2) summary 往往是 content 正文的**被截断前缀**，直接拼接会把同一句话索引两遍，
 *    既浪费内存又让 df 虚高（idf 被压低），所以先做归一化包含判断再决定拼不拼。
 * @param {object} item
 * @returns {string}
 */
export function clauseSourceText(item) {
  if (!item || typeof item !== "object") return "";
  const summary = cleanStructural(String(item.summary ?? ""));
  const content = cleanStructural(String(item.content ?? ""));
  if (!summary) return content;
  if (!content) return summary;
  if (content.includes(summary) || summary.includes(content)) {
    return summary.length >= content.length ? summary : content;
  }
  // 摘要被 clip 过：去掉标点空白后再比一次包含关系（clip 会把结尾的标点/空格删掉）。
  const compact = (text) => text.replace(/[\s，,。！？!?；;、：:~～…]+/gu, "");
  const compactSummary = compact(summary);
  const compactContent = compact(content);
  if (compactSummary && compactContent.includes(compactSummary)) return content;
  if (compactContent && compactSummary.includes(compactContent)) return summary;
  return summary + "\n" + content;
}

/** 摘要行首的时间区间前缀（"09-13 21:43–09-19 02:08 会话："）：是元数据，不是事实。 */
const SPAN_PREFIX_RE = /^\d{2}-\d{2}(?: \d{2}:\d{2})?(?:[–‑-](?:\d{2}-\d{2} )?\d{2}:\d{2})?\s*(?:会话|阶段)：\s*/u;

/**
 * 去掉摘要类条目里的结构信息：结构头（"会话摘要（…）："）、行首时间区间、
 * 列表符号。这些说的是"这是哪一段摘要"，不是事实本身；留在片段里会稀释打分，
 * 而且时间区间会和"哪天发生了什么"这类查询产生假命中。
 */
function cleanStructural(text) {
  return String(text == null ? "" : text)
    .replace(/(?:会话|阶段)摘要（[^）\n]*）：?\s*/gu, "")
    .replace(/^[ \t]*[-•·]\s*/gmu, "")
    .replace(SPAN_PREFIX_RE, "")
    .replace(/[…～~]+$/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * 从一条 item 生成子句条目（不含 token，token 由调用方 tokenize）。
 * @param {object} item
 * @param {{ maxChars?: number, maxClauses?: number, minChars?: number }} [opts]
 * @returns {Array<{ text: string, index: number }>}
 */
export function clauseEntriesOf(item, opts = {}) {
  const clauses = splitIndexClauses(clauseSourceText(item), opts);
  return clauses.map((text, index) => ({ text, index }));
}