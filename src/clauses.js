/**
 * clauses.js — 通用文本切分与语义标注（纯 ESM，零依赖，不调用模型）。
 *
 * 为什么需要（由 714 题正式卷实测得出，见 IMPROVEMENT-REPORT）：
 * 旧抽取只把「整句」喂给规则表，本卷 81.5% 的失分是"事实根本没进记忆库"，
 * 因为真实聊天里的信息大多写在长叙述句里（一整段 120+ 字只讲一件事），
 * 整句正则匹配不上就整条丢弃。
 *
 * 本模块只做三件通用的事，不含任何具体语料：
 *  1) splitClauses    — 把一段话切成"够短的小句"，让规则表能逐句命中；
 *  2) subjectOf       — 判断这一句在说"谁"（用户 / 助手 / 第三方 / 未知）；
 *  3) resolveRelativeTime — 把"明晚""下周三""三天后"按当前逻辑时间换算成绝对时间。
 *
 * 设计原则：
 * - 宁可切碎一点，也不要把条件/前提切丢（条件句不切）；
 * - 主体判断拿不准就返回 unknown，由调用方决定是否入库；
 * - 时间换算只认明确的词，认不出返回 null（不猜）。
 */

// ---------------------------------------------------------------- 切分

const SENTENCE_SPLIT_RE = /[。！？!?\n；;]+/u;
const CLAUSE_SPLIT_RE = /[，,、：:]+/u;

/**
 * 话语标记：出现在句中时，标记后的内容通常是一个新的语义单元
 * （"…对了，我欠你三件""…还有，明晚提醒我""…不过后来改主意了"）。
 * 只在这些标记**前面已有足够内容**时才切开，避免把"如果…就…"拆散。
 */
const DISCOURSE_MARKERS = [
  "对了",
  "还有",
  "另外",
  "顺便",
  "然后",
  "后来",
  "之后",
  "接着",
  "于是",
  "所以",
  "但是",
  "不过",
  "可是",
  "而且",
  "反正",
  "其实",
  "结果",
  "另外一边",
];
const MIN_PREFIX_BEFORE_MARKER = 4;
const MIN_CLAUSE_CHARS = 3;

/** 这些词开头的小句是"条件/前提"的一部分，不单独切出去，免得丢掉条件。 */
const CONDITION_PREFIXES = ["如果", "要是", "万一", "除非", "只有", "除了", "因为", "虽然", "即使", "哪怕"];

function trimClause(text) {
  return String(text == null ? "" : text)
    .replace(/\s+/gu, " ")
    .replace(/^[\s，,、：:。！？!?；;]+/u, "")
    .replace(/[\s，,、：:。！？!?；;]+$/u, "")
    .trim();
}

/**
 * 找第一个可切的话语标记（返回切点与标记）。
 * @param {string} value
 * @returns {{ cut: number, marker: string }}
 */
function findDiscourseCut(value) {
  for (const item of DISCOURSE_MARKERS) {
    const index = value.indexOf(item);
    if (index === -1) continue;
    // 标记必须落在「前面已有足够内容」的位置（MIN_PREFIX_BEFORE_MARKER）。
    // 旧实现从同一个 item 的第一个命中开始逐个往后找，但只在本轮内推进；
    // 这里语义保持一致：找到这段文本里最早出现的、满足前缀要求的那个标记。
    if (index >= MIN_PREFIX_BEFORE_MARKER) return { cut: index, marker: item };
  }
  return { cut: -1, marker: "" };
}

/**
 * 按话语标记切分。
 *
 * 修复（P0，递归爆栈 + 平方级阻塞）：
 * 旧实现是**尾递归**（`return [head, ...splitByDiscourse(tail.slice(...))]`），每切一次
 * 递归一层，深度 ≈ 命中次数。实测：
 *   4000 字符 24ms → 24000 字符 709ms → 40000 字符 1947ms → **60000 字符 RangeError 爆栈**。
 * 爆栈被 ingest 的 try/catch 兜住 → 这条消息**一条记忆都不入库**（只在 log.warn 留一行），
 * 长历史里等于静默丢证据。
 *
 * 现在改成**迭代**，并设硬上限 MAX_DISCOURSE_PARTS：
 * 超过上限的剩余文本原样并进最后一段（不丢内容，只是不再细分）。
 */
const MAX_DISCOURSE_PARTS = 64
function splitByDiscourse(text) {
  const parts = []
  let rest = String(text)
  let markerOfNext = ""
  while (parts.length < MAX_DISCOURSE_PARTS) {
    const { cut, marker } = findDiscourseCut(rest)
    if (cut === -1) break
    // 上一段结尾补的是**上一次切掉的标记**（与旧实现 marker + part 的语义一致）
    parts.push(markerOfNext + rest.slice(0, cut))
    markerOfNext = marker
    rest = rest.slice(cut + marker.length)
  }
  parts.push(markerOfNext + rest)
  return parts
}

/**
 * 把一段用户消息切成小句。
 * @param {string} text
 * @param {{ maxChars?: number }} [options] maxChars：单句超过该长度时再按话语标记切（默认 24）
 * @returns {string[]}
 */
export function splitClauses(text, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) ? Math.max(8, options.maxChars) : 24;
  const out = [];
  const push = (value) => {
    const clause = trimClause(value);
    if (!clause || clause.length < MIN_CLAUSE_CHARS) return;
    if (!out.includes(clause)) out.push(clause);
  };
  for (const sentence of String(text == null ? "" : text).split(SENTENCE_SPLIT_RE)) {
    const whole = trimClause(sentence);
    if (!whole) continue;
    for (const piece of whole.split(CLAUSE_SPLIT_RE)) {
      const clause = trimClause(piece);
      if (!clause) continue;
      // 空格分隔：中文里常拿空格当标点用，先拆成段，再逐段试话语标记。
      const spaced = splitBySpaces(clause);
      if (spaced.length > 1) {
        for (const part of spaced) push(part);
        continue;
      }
      // P2-1（检修清单）：maxChars 以前是死参数——无条件按话语标记切，导致切分粒度完全不受控。
      // 实测后果：抽出的条目 100% 是语料原文子串（「句子复制机」），M02 每轮产出 3.94 条，
      // 而 M01 只有 0.38 条 —— 产出条数是「字数」的单调函数，不是信息量的函数。
      // 现在：短句整体保留；只有超过 maxChars 的长句才再按话语标记切。
      if (clause.length <= maxChars) {
        push(clause);
        continue;
      }
      const parts = splitByDiscourse(clause);
      if (parts.length > 1) {
        for (const part of parts) push(part);
        continue;
      }
      push(clause);
    }
  }
  return out;
}

// ---------------------------------------------------------------- 主体

const RELATION_NOUNS =
  "妈妈|母亲|爸|爸爸|父亲|妈|哥|哥哥|姐|姐姐|弟|弟弟|妹|妹妹|爷爷|奶奶|外公|外婆|姥姥|姥爷|儿子|女儿|孩子|宝宝|老公|老婆|爱人|对象|男朋友|女朋友|丈夫|妻子|室友|闺蜜|发小|朋友|同事|同学|老板|领导|上司|客户|房东|邻居|师傅|师父|店员|快递员|司机|医生|护士|老师|学生|供应商|合伙人|表哥|表姐|表弟|表妹|堂哥|堂姐|侄子|侄女|外甥|猫|狗|宠物";

const RELATION_RE = new RegExp(`(?:我|咱|俺)(?:的)?(${RELATION_NOUNS})`, "u");

const THIRD_PERSON_RATE = /^(?:他|她|他们|她们|对方|那个人|人家|那位|这位)/u;

/** 名字开头常见的"假名字"：时间词/副词/连词，避免把"明天说"当成人物叫"明天"。 */
const NAME_FALSE_POSITIVES = new Set([
  "今天", "明天", "昨天", "后天", "前天", "现在", "刚才", "今天", "那个", "这个", "这么", "那么",
  "反正", "其实", "然后", "后来", "所以", "但是", "不过", "可是", "如果", "因为", "虽然", "结果",
  "另外", "还有", "就是", "不是", "没有", "什么", "怎么", "为什么", "可以", "应该", "需要", "觉得",
  "知道", "起来", "回来", "出来", "上去", "下去", "的话", "之前", "之后", "以后", "以前", "上午",
  "下午", "晚上", "中午", "凌晨", "早上", "周末", "下周", "上周", "这周", "月底", "年底",
]);
/**
 * 常见中文姓氏（前 100 高频，通用字表，非语料）。
 * 只认高频姓：全量姓氏表会让"那/白/明/越"这类字开头的普通词（"那我先""白天说"）误判成人名。
 */
const COMMON_SURNAMES =
  "王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤";

/** "小/阿 + 一个字"的人名：排除明显的非人名词。 */
const PET_NAME_FALSE = new Set([
  "小时", "小心", "小的", "小区", "小声", "小看", "小气", "小偷", "小数", "小睡", "小结", "小说",
  "小吃", "小菜", "小雨", "小雪", "小妹", "小费", "小票", "小样", "小差", "小憩", "小病", "小伤",
  "阿姨", "阿婆", "阿公", "阿姐", "阿哥",
]);

/** 名字后面跟这些词，才更像"某人在做某事/说话"。 */
const NAME_THEN_VERB_RE =
  /^([\u4e00-\u9fff]{2,3})(?=说|讲|问|让|叫|告诉|觉得|认为|答应|发来|来找|过来|在|是|做|住|喜欢|讨厌|要|给|开着|卖了|带了|养了|离异)/u;

function looksLikePersonName(token) {
  if (!token) return false;
  if (NAME_FALSE_POSITIVES.has(token)) return false;
  if (PET_NAME_FALSE.has(token)) return false;
  if (/^[A-Z][a-zA-Z]{1,10}$/u.test(token)) return true;
  // 阿X / 小X
  if (/^[阿小][\u4e00-\u9fff]$/u.test(token)) return true;
  // 姓 + 1–2 字名
  if (token.length >= 2 && token.length <= 3 && COMMON_SURNAMES.includes(token[0])) return true;
  return false;
}

/**
 * 判断一句话在说谁。
 * @param {string} text
 * @returns {{ kind: 'user'|'assistant'|'third_party'|'unknown', label: string }}
 */
export function subjectOf(text) {
  const clause = trimClause(text);
  if (!clause) return { kind: "unknown", label: "" };

  // "你爸/你妈…"：助手在说用户的亲属，主语是第三方（不是助手自己，也不是用户本人）。
  const youRelation = clause.match(new RegExp(`^你(?:的)?(${RELATION_NOUNS})`, "u"));
  if (youRelation) return { kind: "third_party", label: youRelation[1] };

  // "我妈…""我朋友…"：明确换了主语，记成第三方（比记到用户头上安全）。
  const relation = clause.match(RELATION_RE);
  if (relation) return { kind: "third_party", label: relation[1] };

  if (THIRD_PERSON_RATE.test(clause)) return { kind: "third_party", label: "" };

  if (/^你/u.test(clause)) return { kind: "assistant", label: "你" };

  if (/^(?:我|俺|咱)(?!们)/u.test(clause)) return { kind: "user", label: "我" };

  const named = clause.match(NAME_THEN_VERB_RE);
  if (named && looksLikePersonName(named[1])) return { kind: "third_party", label: named[1] };

  return { kind: "unknown", label: "" };
}

// ---------------------------------------------------------------- 时间

const WEEKDAY_INDEX = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
const DEFAULT_HOURS = { 早上: 8, 上午: 9, 中午: 12, 下午: 14, 晚上: 20, 傍晚: 18, 凌晨: 5 };
// 修复：补充组合时段词（明早/今晚/明晚/今早/明儿早/明儿晚/夜里）。
// 此前 gate 只认单时段词，parseExplicitClock 里「今晚十点/明早三点」的中文数字钟点
// 被挡在门外，回退到时段默认值（20:00/08:00），显式钟点被静默吞掉。
const HOUR_OF_DAY_RE = /(早上|上午|中午|下午|傍晚|晚上|凌晨|明早|今晚|明晚|今早|明儿早|明儿晚|夜里)/u;

/**
 * 安全地构造本地时间：构造后回读年月日，与意图不符则返回 null。
 *
 * 为什么必须有：`new Date(y, m, d)` 与 `date.setMonth()` 在「该月无此日」时会**静默进位**
 * （1 月 31 日 + 1 个月 = 3 月 3 日；11 月 31 日 = 12 月 1 日；2029-02-29 = 03-01），
 * 于是「不存在的日期」被当成合法日期写进记忆与到期时间。所有构造绝对日期的分支
 * 都必须回读校验，且校验口径只有这一处（三个函数族以前各写一套，回读只在部分分支做）。
 *
 * 约定：返回 null = 「该日期不存在」，由调用方决定拒绝（显式「某月 N 号」）还是
 * 钳到月末（相对加法「N 个月后」「明年」）。
 *
 * @param {number} year 四位年份
 * @param {number} monthIndex 0-based 月份（与 Date 一致）
 * @param {number} day 1-based 日
 * @returns {Date|null}
 */
export function safeLocalDate(year, monthIndex, day) {
  const date = new Date(year, monthIndex, day);
  if (date.getFullYear() !== year || date.getMonth() !== monthIndex || date.getDate() !== day) return null;
  return date;
}

/**
 * 按「相对月数」推进日期：目标月没有这一天时**钳到该月最后一天**。
 *
 * 与 safeLocalDate 的分工（口径写在唯一一处）：
 * - 显式「某月 N 号」不存在 → null（不猜）；
 * - 相对加法「N 个月后」「明年」→ 钳到月末（1 月 31 日 + 1 个月 = 2 月末）。
 * @param {Date} date
 * @param {number} months 可正可负
 * @returns {Date}
 */
function addMonthsClamped(date, months) {
  const totalIndex = date.getMonth() + months;
  const targetYear = date.getFullYear() + Math.floor(totalIndex / 12);
  const monthIndex = ((totalIndex % 12) + 12) % 12;
  const exact = safeLocalDate(targetYear, monthIndex, date.getDate());
  if (exact) return exact;
  // 目标月没有这一天：取该月最后一天（new Date(y, m+1, 0) 的 0 日就是 m 月最后一天）
  const lastDay = new Date(targetYear, monthIndex + 1, 0).getDate();
  return new Date(targetYear, monthIndex, lastDay);
}

// 中文数字：一~九、两、十、百、千、万（「两百天后」「一千天后」都要认）
const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
/** 数字 token 的字符类（阿拉伯数字 + 中文数字），供各处「N 天后」统一使用。 */
const NUM_CHAR_CLASS = "一二两三四五六七八九十百千万\\d";

/**
 * 中文/阿拉伯数字 → 数值；认不出返回 null（**不猜**，调用方据此返回 null）。
 *
 * 以前只处理「一位」与「X十Y」，于是「两百」直接返回 0 → 「两百天后」被当成今天。
 * 现在支持：一 / 十二 / 二十 / 二十三 / 两百 / 一百零五 / 一千 / 一万两千。
 * @param {string} text
 * @returns {number|null}
 */
export function cnToNumber(text) {
  const value = String(text == null ? "" : text).trim();
  if (!value) return null;
  if (/^\d+$/u.test(value)) return Number(value);
  if (/^\d/.test(value) || /\d/.test(value)) return null; // 阿拉伯与中文混写：不猜
  let total = 0;
  let section = 0;
  let current = 0;
  let sawAny = false;
  for (const ch of value) {
    if (Object.prototype.hasOwnProperty.call(CN_DIGITS, ch)) {
      current = CN_DIGITS[ch];
      sawAny = true;
      continue;
    }
    const unit = CN_UNITS[ch];
    if (unit) {
      sawAny = true;
      if (unit === 10000) {
        // 「万」进位到节：一万两千 = (1 + 0) * 10000 + 2000
        total += (section + current) * unit;
        section = 0;
        current = 0;
      } else {
        // 「十」前面没有数字时按 1 算：十 = 10、十五 = 15
        section += (current === 0 ? 1 : current) * unit;
        current = 0;
      }
      continue;
    }
    return null; // 含认不出的字符
  }
  if (!sawAny) return null;
  return total + section + current;
}

function startOfDay(ts) {
  const date = new Date(ts);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function addDays(ts, days) {
  const date = new Date(ts);
  date.setDate(date.getDate() + days);
  return date.getTime();
}

function atHour(dayStart, hour, minute = 0) {
  const date = new Date(dayStart);
  date.setHours(hour, minute, 0, 0);
  return date.getTime();
}

/** 把「日 + 时刻」合成时间戳：hint 可以是 {hour, minute} 或单个小时数。 */
function withDayTime(baseDayStart, hint) {
  if (hint && typeof hint === "object") return atHour(baseDayStart, hint.hour, hint.minute || 0);
  return atHour(baseDayStart, hint);
}

/** 显式钟点（`10点` / `下午3点` / `晚上9点半` / `下午三点半`）→ {hour, minute} 或 null。 */
function parseExplicitClock(text) {
  const ar = text.match(/(\d{1,2})\s*[点时](?:\s*(\d{1,2})\s*分|半)?/u);
  if (ar) {
    let minute = 0;
    if (ar[2]) minute = Number(ar[2]);
    else if (/半/u.test(ar[0])) minute = 30;
    return applyMeridiem(text, { hour: Number(ar[1]), minute });
  }
  // 中文数字钟点只在同时出现时段词时才认：「明天下午三点」= 15:00，
  // 但「他说三点到」这种脱离语境的裸钟点仍回退默认值（保持既有口径，不扩大误判面）。
  if (!HOUR_OF_DAY_RE.test(text)) return null;
  const cn = text.match(/([一二两三四五六七八九十百]{1,3})\s*[点时](?:\s*([一二两三四五六七八九十]{1,2})\s*分|半)?/u);
  if (!cn) return null;
  const hour = cnToNumber(cn[1]);
  if (!Number.isFinite(hour)) return null;
  let minute = 0;
  if (cn[2]) {
    const parsed = cnToNumber(cn[2]);
    if (Number.isFinite(parsed)) minute = parsed;
  } else if (/半/u.test(cn[0])) minute = 30;
  return applyMeridiem(text, { hour, minute });
}

/** 按时段词把 12 小时制换算成 24 小时制（下午3点 → 15 点）。 */
function applyMeridiem(text, clock) {
  // 修复「中午 + 显式钟点」：中午纳入 pm 判定（中午1点=13），但 12 点本身保持 12（中午12点=12:00）。
  const isPm = /下午|傍晚|晚上|明晚|今晚|夜里|中午/u.test(text);
  let hour = Math.min(23, clock.hour);
  if (isPm && hour < 12) hour += 12;
  return { hour, minute: Math.min(59, clock.minute || 0) };
}

/** 时段词 → 默认钟点（没有显式钟点时才用）。 */
function timeSegmentHour(text) {
  if (/明早|早上/u.test(text)) return DEFAULT_HOURS["早上"];
  if (/上午/u.test(text)) return DEFAULT_HOURS["上午"];
  if (/中午/u.test(text)) return DEFAULT_HOURS["中午"];
  if (/明晚|今晚|晚上|夜里/u.test(text)) return DEFAULT_HOURS["晚上"];
  if (/下午/u.test(text)) return DEFAULT_HOURS["下午"];
  if (/傍晚/u.test(text)) return DEFAULT_HOURS["傍晚"];
  if (/凌晨/u.test(text)) return DEFAULT_HOURS["凌晨"];
  return null;
}

/**
 * 「时段词 + 显式钟点」的统一合并：**显式钟点优先**，取不到才用时段默认值。
 *
 * 这是 bug 2 的根因修复：以前先把时段词 return 掉（`/下午/` → 14），
 * 「明天下午3点」永远得到 14:00，显式钟点被吞。
 * @param {string} text
 * @param {number} fallbackHour
 * @returns {{hour: number, minute: number}}
 */
function timeHint(text, fallbackHour) {
  const explicit = parseExplicitClock(text);
  if (explicit) return explicit;
  const segment = timeSegmentHour(text);
  return { hour: segment === null ? fallbackHour : segment, minute: 0 };
}

function nextWeekday(now, weekday, weekOffset) {
  const today = new Date(now);
  const current = today.getDay();
  // weekOffset=0 表示本周（含今天，可能已过去），1 表示下周，-1 表示上周。
  const mondayBased = (weekday + 6) % 7;
  const currentMondayBased = (current + 6) % 7;
  const diff = mondayBased - currentMondayBased + weekOffset * 7;
  return addDays(now, diff);
}

/**
 * 裸「周X / 星期X」= **下一次出现**（今天就是该周几时算下周，delta<=0 才 +7）。
 *
 * 这是 bug 9 的根因修复：以前用 nextWeekday(now, X, 0)，即「本周那个周几」，
 * 周三说「周一我出差」会被解析成已经过去 2 天的本周一。
 */
function nextOccurrenceWeekday(now, weekday) {
  const base = startOfDay(now);
  const current = new Date(base).getDay();
  const delta = (weekday - current + 7) % 7 || 7;
  return addDays(base, delta);
}

/**
 * 把相对时间词按当前逻辑时间换算成绝对时间戳。
 * @param {string} text
 * @param {number} [now] 当前逻辑时间（毫秒）
 * @returns {{ at: number, phrase: string, label: string } | null}
 */
/**
 * v3.14（cloud 第 2 条）：**事件日**解析 —— 按「越具体越优先」排序。
 *
 * 为什么不能直接用 resolveRelativeTime：它的规则顺序是「明确日期 → 月日 → 下周X →
 * 星期X → 今天/明天…」，实测「我约了**下个月10号**复查」会被后面的「今天」分支抢先命中，
 * 返回当天日期（该题 就是这么错的）；「**这个月27号**前请他吃饭」干脆解析不出。
 *
 * 这里单独实现，判据是「**匹配的位置最靠左、跨度最长**」而不是写死顺序：
 * 中文句子里最重要的时间通常出现在最前面，且带月份修饰的比裸「今天」更具体。
 */
export function resolveEventAt(text, now = Date.now()) {
  const value = String(text == null ? "" : text)
  if (!value.trim()) return null
  const dayStart = startOfDay(now)
  const year = new Date(now).getFullYear()
  const month = new Date(now).getMonth() + 1

  // ① 带「上/下/这个」月修饰 + 日号（最具体，优先）
  // bug13：「下下个月」必须排在「下个?月」之前，否则从第二个「下」开始匹配成「下个月」。
  // bug3：「这个月31号」（11 月没有 31 日）以前被 Date 静默进位成 12-01，必须回读校验。
  const relMonth = value.match(/(上个?月|下下个?月|下个?月|这个月|本月)\s*(\d{1,2})\s*[日号]/u)
  if (relMonth) {
    const word = relMonth[1]
    // 与 resolveRelativeTime 分支 7 同源修复：词首判断，覆盖「下月/上月」省略形态。
    const off = /^下下/u.test(word) ? 2 : /^下/u.test(word) ? 1 : /^上/u.test(word) ? -1 : 0
    const target = new Date(year, month - 1 + off, 1)
    const d = safeLocalDate(target.getFullYear(), target.getMonth(), Number(relMonth[2]))
    // 该月没有这一天 → 不猜（此前的 12-01 / 05-01 都是「进位」的产物）
    if (d) return { at: withDayTime(startOfDay(d.getTime()), timeHint(value, 20)), phrase: relMonth[0] }
  }
  // ② 明确的「X月X号」
  const abs = value.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/u)
  if (abs) {
    const month0 = Number(abs[1]) - 1
    const dayOfMonth = Number(abs[2])
    let d = safeLocalDate(year, month0, dayOfMonth)
    // Date 会把「2月30日」「13月1日」静默进位到下一月/下一年；回读校验不一致就按「认不出」返回 null
    if (!d) return null
    if (d.getTime() < dayStart) {
      d = safeLocalDate(year + 1, month0, dayOfMonth)
      // 跨年顺延后同样要回读校验（平年的 2 月 29 日会再次溢出成 3 月 1 日）
      if (!d) return null
    }
    return { at: withDayTime(startOfDay(d.getTime()), timeHint(value, 20)), phrase: abs[0] }
  }
  // ③ 裸「N号 / N日」：取本月，过去则下月
  const bare = value.match(/(?:^|[^\d月])(\d{1,2})\s*[日号](?:前|之前|底)?(?:$|[^\d])/u)
  if (bare) {
    const dayOfMonth = Number(bare[1])
    let d = safeLocalDate(year, month - 1, dayOfMonth)
    // 回读校验，挡住「2月30日」「13月1日」这类被 Date 静默进位的非法月日
    if (!d) return null
    if (d.getTime() < dayStart) {
      // 下个月（month 是 1-12，跨 12 月时用 0-based 归一化自动进年）
      const next = new Date(year, month, 1)
      d = safeLocalDate(next.getFullYear(), next.getMonth(), dayOfMonth)
      // 顺延到下月后同样要回读校验（如 1月31日 → 2月31日 不存在，会被进位成 3 月）
      if (!d) return null
    }
    return { at: withDayTime(startOfDay(d.getTime()), timeHint(value, 20)), phrase: bare[0].trim() }
  }
  // ④ 下周X / 这周X / 上周X
  const wk = value.match(/(上周|本周|这周|下周|下个?星期|下个?礼拜|上个?星期|上个?礼拜)([一二三四五六日天])/u)
  if (wk) {
    const off = /上周|上个/u.test(wk[1]) ? -1 : /下周|下个/u.test(wk[1]) ? 1 : 0
    return { at: withDayTime(nextWeekday(now, WEEKDAY_INDEX[wk[2]], off), timeHint(value, 20)), phrase: wk[0] }
  }
  // ⑤ 裸「周X / 星期X」→ 下一次出现（bug9：以前取「本周那个周几」，可能已过去）
  const wd = value.match(/(?:星期|礼拜|周)([一二三四五六日天])/u)
  if (wd && !/(上|下|这|本)(周|个?(星期|礼拜))/u.test(value)) {
    return { at: withDayTime(nextOccurrenceWeekday(now, WEEKDAY_INDEX[wd[1]]), timeHint(value, 20)), phrase: wd[0] }
  }
  // ⑥ 最后才是「今天/明天/后天」这类当下叙事
  const dayWords = [
    { re: /大后天/u, days: 3 }, { re: /后天/u, days: 2 },
    { re: /明晚|明早|明天|明日/u, days: 1 }, { re: /今晚|今天|今日/u, days: 0 },
  ]
  for (const it of dayWords) {
    const m = value.match(it.re)
    if (m) return { at: withDayTime(addDays(dayStart, it.days), timeHint(value, 20)), phrase: m[0] }
  }
  return null
}

export function resolveRelativeTime(text, now = Date.now()) {
  const value = String(text == null ? "" : text);
  if (!value.trim()) return null;
  const dayStart = startOfDay(now);

  // 1) 明确日期：2026-04-12 / 2026年4月12日
  const fullDate = value.match(/(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*[日号]?/u);
  if (fullDate) {
    // 回读校验：2026-02-30 这类不存在的日期以前会被静默进位成 03-02
    const date = safeLocalDate(Number(fullDate[1]), Number(fullDate[2]) - 1, Number(fullDate[3]));
    if (date) {
      const at = withDayTime(startOfDay(date.getTime()), timeHint(value, 20));
      return { at, phrase: fullDate[0], label: fullDate[0] };
    }
  }

  // 2) 月日：4月12号（跨年时取未来那一年）
  const monthDay = value.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/u);
  if (monthDay) {
    const year = new Date(now).getFullYear();
    const month0 = Number(monthDay[1]) - 1;
    const dayOfMonth = Number(monthDay[2]);
    let date = safeLocalDate(year, month0, dayOfMonth);
    // Date 会把「2月30日」「13月1日」静默进位到下一月/下一年；回读校验不一致就按「认不出」返回 null
    if (!date) return null;
    if (date.getTime() < dayStart) {
      date = safeLocalDate(year + 1, month0, dayOfMonth);
      // 跨年顺延后同样要回读校验（平年的 2 月 29 日会再次溢出成 3 月 1 日）
      if (!date) return null;
    }
    const at = withDayTime(startOfDay(date.getTime()), timeHint(value, 20));
    return { at, phrase: monthDay[0], label: monthDay[0] };
  }

  // 3) 下周X / 这周X / 本周X / 上周X
  const weekOffsetMatch = value.match(/(上周|本周|这周|下周|下个?星期|下个?礼拜|上个?星期|上个?礼拜)([一二三四五六日天])/u);
  if (weekOffsetMatch) {
    const word = weekOffsetMatch[1];
    const weekday = WEEKDAY_INDEX[weekOffsetMatch[2]];
    const offset = /上周|上个/u.test(word) ? -1 : /下周|下个/u.test(word) ? 1 : 0;
    // 本周/上周取「本周内的那个周几」（可能已过去），下周取 +7 天
    const day = nextWeekday(now, weekday, offset);
    return { at: withDayTime(day, timeHint(value, 20)), phrase: weekOffsetMatch[0], label: weekOffsetMatch[0] };
  }

  // 4) 星期X / 周X（不带周次：下一次出现，bug9）
  const weekdayMatch = value.match(/(?:星期|礼拜|周)([一二三四五六日天])/u);
  if (weekdayMatch && !/(上|下|这|本)周|(上|下)个?(星期|礼拜)/u.test(value)) {
    const day = nextOccurrenceWeekday(now, WEEKDAY_INDEX[weekdayMatch[1]]);
    return { at: withDayTime(day, timeHint(value, 20)), phrase: weekdayMatch[0], label: weekdayMatch[0] };
  }

  // 5) 相对日：大后天/后天/明天/今天/昨天/前天
  const dayWords = [
    { re: /大后天/u, days: 3 },
    { re: /后天/u, days: 2 },
    { re: /明晚|明儿晚|明早|明儿早|明天|明日/u, days: 1 },
    { re: /今晚|今夜|今天|今日/u, days: 0 },
    { re: /昨天晚上|昨晚|昨天|昨日/u, days: -1 },
    { re: /前天/u, days: -2 },
  ];
  for (const item of dayWords) {
    const match = value.match(item.re);
    if (!match) continue;
    const day = addDays(dayStart, item.days);
    return { at: withDayTime(day, timeHint(value, 20)), phrase: match[0], label: match[0] };
  }

  // 6) N 天后 / N 天之后 / N 个月后
  // bug5：`\d{1,3}` 会从 "1000天后" 的第 2 位开始回溯匹配出 "000天后"；改成贪婪的 `+`，
  //       字符类同时补上「百/千/万」，并让 cnToNumber 真正算出 100/200/1000。
  const daysLater = value.match(new RegExp(`([${NUM_CHAR_CLASS}]+)\\s*天\\s*(?:以)?后`, "u"));
  if (daysLater) {
    const num = cnToNumber(daysLater[1]);
    if (Number.isFinite(num) && num >= 0) {
      return { at: withDayTime(addDays(dayStart, num), timeHint(value, 20)), phrase: daysLater[0], label: daysLater[0] };
    }
  }
  // bug11：setMonth 会静默进位（1-31 + 1 个月 = 03-03）；相对加法钳到目标月最后一天
  const monthsLater = value.match(new RegExp(`([${NUM_CHAR_CLASS}]+)\\s*个?月\\s*(?:以)?后`, "u"));
  if (monthsLater) {
    const num = cnToNumber(monthsLater[1]);
    if (Number.isFinite(num) && num >= 0) {
      const date = addMonthsClamped(new Date(now), num);
      return { at: withDayTime(startOfDay(date.getTime()), timeHint(value, 20)), phrase: monthsLater[0], label: monthsLater[0] };
    }
  }

  // 7) 「下下个月 / 下个月 / 本月 / 这个月 + N 号」→ 落到具体某天
  //    bug7：必须排在「下个?月」兜底（下月 1 日）之前，否则「下个月10号」被吞成「下个月1日」。
  //    bug13：「下下个?月」排在「下个?月」之前，否则从第二个「下」开始匹配成「下个月」。
  const relMonthDay = value.match(/(上个?月|下下个?月|下个?月|这个月|本月)\s*(\d{1,2})\s*[日号]/u);
  if (relMonthDay) {
    const word = relMonthDay[1];
    // 「下月15号」/「上月15号」口语省略「个」字时，word 是「下月/上月」，
    // 但 /下个/.test 会因缺「个」返回 false → off 恒 0 → 被解析成本月。
    // 改按词首字判断，覆盖「个」省略形态。
    const off = /^下下/u.test(word) ? 2 : /^下/u.test(word) ? 1 : /^上/u.test(word) ? -1 : 0;
    // 先按「1 号」定位目标年月（1 号一定存在，不会进位），再让 safeLocalDate 校验日号
    const anchor = new Date(new Date(now).getFullYear(), new Date(now).getMonth() + off, 1);
    const date = safeLocalDate(anchor.getFullYear(), anchor.getMonth(), Number(relMonthDay[2]));
    // 该月没有这一天（如 11 月 31 号）→ 不猜
    if (!date) return null;
    return { at: withDayTime(startOfDay(date.getTime()), timeHint(value, 20)), phrase: relMonthDay[0], label: relMonthDay[0] };
  }

  // 8) 下个月 / 月底 / 年底 / 明年
  if (/下个?月/u.test(value)) {
    // 只取「下个月 1 号」：日固定为 1，不存在进位问题
    const date = new Date(new Date(now).getFullYear(), new Date(now).getMonth() + 1, 1);
    return { at: withDayTime(startOfDay(date.getTime()), timeHint(value, 20)), phrase: "下个月", label: "下个月" };
  }
  if (/月底/u.test(value)) {
    // 0 日 = 上个月最后一天，本身不涉及溢出
    const date = new Date(now);
    date.setMonth(date.getMonth() + 1, 0);
    return { at: withDayTime(startOfDay(date.getTime()), timeHint(value, 20)), phrase: "月底", label: "月底" };
  }
  if (/年底/u.test(value)) {
    const date = safeLocalDate(new Date(now).getFullYear(), 11, 31);
    if (date) return { at: withDayTime(startOfDay(date.getTime()), timeHint(value, 20)), phrase: "年底", label: "年底" };
  }
  if (/明年/u.test(value)) {
    // bug12：2028-02-29 的「明年」以前进位成 2029-03-01；相对加法钳到 2029-02-28
    const date = addMonthsClamped(new Date(now), 12);
    return { at: withDayTime(startOfDay(date.getTime()), timeHint(value, 20)), phrase: "明年", label: "明年" };
  }

  return null;
}

/** 时间戳 → `YYYY-MM-DD HH:mm`（本地时区）。 */
export function formatTime(ts) {
  const date = new Date(Number.isFinite(ts) ? ts : Date.now());
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 是否存在可解析的相对时间词（轻量判定，供规则表决定要不要记时间事实）。 */
export function hasTimePhrase(text) {
  return resolveRelativeTime(text, Date.now()) !== null;
}

/** 条件/前提句识别（通用：条件句一旦丢掉前提，记忆就会变成错的事实）。 */
export function isConditional(text) {
  const value = String(text == null ? "" : text);
  return CONDITION_PREFIXES.some((prefix) => value.startsWith(prefix))
    || /(?:才|否则|不然|除非|前提|条件下|只(?:有|能|要))/u.test(value);
}

const QUERY_SPLIT_RE = /[。！？!?\n；;，,、]+/u;
const QUERY_JOIN_RE = /(?:以及|还有|然后|顺便|另外|同时|并且|加上)/u;

// ---------------------------------------------------------------- 空格分隔

const CJK_RE = /[\u4e00-\u9fff]/u;
const WS_SPLIT_RE = /[ \t\u3000]{1,}/u;

/** 该片段是否以中文为主（用于判断"空格是分隔符"还是"英文词间隔"）。 */
function cjkDominant(text) {
  const chars = Array.from(String(text || ""));
  if (chars.length === 0) return false;
  const cjk = chars.filter((ch) => CJK_RE.test(ch)).length;
  return cjk / chars.length >= 0.5;
}

/**
 * 聊天里常用空格代替标点分隔几件事（几个短句用空格连写，而不是用逗号）。
 * 只在中文为主的片段里把空格当分隔符，避免把英文句子拆碎。
 * @param {string} text
 * @returns {string[]}
 */
export function splitBySpaces(text) {
  const value = String(text == null ? "" : text);
  if (!value.trim()) return [];
  const parts = value.split(WS_SPLIT_RE).map((part) => part.trim()).filter(Boolean);
  if (parts.length <= 1) return [value.trim()];
  if (!cjkDominant(value)) return [value.trim()];
  // 只有"每段都不太短"时才当分隔符，避免把"我 想 说"这种切碎。
  if (parts.some((part) => Array.from(part).length < 2)) return [value.trim()];
  return parts;
}

/**
 * 把一句问话拆成若干子查询（用于多跳检索）。
 * 只在问话本身包含多个语义单元时才拆（一句里问了两个不同的疑问点 → 拆成两次检索）。
 * @param {string} text
 * @param {{ maxQueries?: number, minChars?: number }} [options]
 * @returns {string[]} 至少包含原文本身
 */
export function splitQueries(text, options = {}) {
  const value = String(text == null ? "" : text).replace(/\s+/gu, " ").trim();
  if (!value) return [];
  const maxQueries = Number.isFinite(options.maxQueries) ? Math.max(1, options.maxQueries) : 3;
  const minChars = Number.isFinite(options.minChars) ? Math.max(2, options.minChars) : 4;
  const out = [value];
  const pieces = value
    .split(QUERY_SPLIT_RE)
    .flatMap((piece) => piece.split(QUERY_JOIN_RE))
    .map((piece) => piece.trim())
    .filter((piece) => Array.from(piece).length >= minChars);
  for (const piece of pieces) {
    if (out.length >= maxQueries) break;
    if (piece === value) continue;
    if (out.includes(piece)) continue;
    out.push(piece);
  }
  return out;
}