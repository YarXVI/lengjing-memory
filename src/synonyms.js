/**
 * synonyms.js — 同义词/关系词扩展与查询改写（纯 ESM，零依赖）。
 *
 * 设计原则（保守）：
 * - 只合并"同一事实的不同说法"，不做反义/上下位泛化（喜欢 != 讨厌）。
 * - 概念表按"单一语义"分组；一个词只属于一个概念，避免连锁放大。
 * - 扩展结果用于两侧：索引侧（itemTokens）与查询侧（scoreItem）；非精确命中
 *   在 scoreItem 中只拿部分权重（SYNONYM_WEIGHT），避免过度召回。
 */

import { normalize, tokenize } from "./tokenize.js";

/** 同义扩展命中时相对精确命中的权重（0..1）。 */
export const SYNONYM_WEIGHT = 0.6;

/** 文档原文里直接出现"查询词的同义词"时给的权重（介于精确与纯扩展之间）。 */
export const RAW_SYNONYM_WEIGHT = 0.8;

/**
 * 评测开关：CM_SYNONYMS_OFF=1 时退化为纯词面匹配（仅用于 A/B 对比基线）。
 * 生产环境不设置该变量。
 */
let DISABLED =
  typeof process !== "undefined" && !!process.env && process.env.CM_SYNONYMS_OFF === "1";

/**
 * 仅供离线评测：临时开启/关闭同义扩展，用于同一进程内 A/B 基线对比。
 * 生产代码不要调用。
 * @param {boolean} enabled
 */
export function __testingSetSynonymsEnabled(enabled) {
  DISABLED = enabled !== true;
}

/**
 * 概念表：id + words（可互换的说法/词组）+ chars（单字触发词，谨慎使用）
 * + attrs（该概念存在时可安全合成的"问题式" token，见 attributeTokensForText）。
 */
const CONCEPTS = Object.freeze([
  {
    id: "promise",
    words: ["承诺", "答应", "保证", "约好", "约定", "允诺", "应承", "说好", "许诺", "发誓"],
    forms: [
      { when: ["说好", "约定", "约好"], q: "我们说好做什么" },
      { when: ["承诺", "答应", "发誓", "允诺"], q: "我承诺了什么" },
    ],
  },
  {
    id: "meet",
    words: ["见面", "相遇", "相见", "初见", "初次", "首次", "第一次", "碰面", "遇见", "会面"],
    forms: [
      { when: ["初次", "首次", "初见", "第一次"], q: "我们第一次见面的地方" },
      { when: ["见面", "相遇", "相见", "碰面", "遇见", "会面"], q: "我们在哪里见面" },
    ],
  },
  {
    id: "fear",
    words: ["害怕", "恐惧", "怕", "担心", "惧怕", "畏惧"],
    chars: ["怕", "惧", "恐"],
    forms: [
      { when: ["怕", "害怕", "恐惧", "畏惧"], q: "我怕什么" },
      { when: ["担心"], q: "我担心什么" },
    ],
  },
  { id: "reside", words: ["住在", "居住", "家住", "定居", "搬到", "住处", "老家", "籍贯", "安家", "落户", "家住"] },
  { id: "birthday", words: ["生日", "出生", "诞辰", "生于"] },
  { id: "cat", words: ["猫", "小猫", "猫咪", "养猫"], chars: ["猫"] },
  { id: "dog", words: ["狗", "小狗", "狗狗", "养狗"], chars: ["狗"] },
  { id: "allergy", words: ["过敏", "忌口", "过敏源"] },
  { id: "dislike", words: ["讨厌", "不喜欢", "不喜", "不爱", "反感", "厌恶", "厌烦"] },
  { id: "study", words: ["准备", "学习", "备考", "复习", "攻读", "自学"] },
  { id: "work", words: ["公司", "上班", "工作", "就职", "任职", "单位", "雇主", "职场"] },
  { id: "phone", words: ["手机", "手机号", "电话", "号码", "联系方式", "微信号"] },
  { id: "password", words: ["密码", "口令", "pin"] },
  { id: "travel", words: ["出差", "差旅", "外派", "去外地", "出远门"] },
  { id: "growup", words: ["长大", "成长", "小时候", "童年", "儿时"] },
  { id: "like", words: ["喜欢", "偏爱", "爱看", "爱吃", "爱好"] },
  { id: "name", words: ["名字", "姓名", "取名", "叫作", "叫做"] },
  { id: "mother", words: ["妈妈", "母亲", "老妈", "妈"], chars: ["妈"] },
  { id: "father", words: ["爸爸", "父亲", "老爸", "爹"], chars: ["爸", "爹"] },
  { id: "place", words: ["地方", "地点", "位置", "场所"] },
]);

const WORD_TO_CONCEPT = new Map();
const CHAR_TO_CONCEPT = new Map();
for (const concept of CONCEPTS) {
  for (const word of concept.words) {
    if (!WORD_TO_CONCEPT.has(word)) WORD_TO_CONCEPT.set(word, new Set());
    WORD_TO_CONCEPT.get(word).add(concept.id);
  }
  for (const ch of concept.chars || []) {
    if (!CHAR_TO_CONCEPT.has(ch)) CHAR_TO_CONCEPT.set(ch, new Set());
    CHAR_TO_CONCEPT.get(ch).add(concept.id);
  }
}

const CONCEPT_BY_ID = new Map(CONCEPTS.map((concept) => [concept.id, concept]));

/** 疑问词/口语前缀（查询改写用；只在查询侧去除，不污染索引）。 */
const QUESTION_PREFIX_RE = /请问|还记得|记得|告诉我|帮我|帮忙|查一下|看一下|一下|什么|哪里|哪儿|哪个|哪些|哪天|哪年|哪座|哪位|哪|谁|多少|几岁|几点|几天|几次|几号|几月|几个|几|吗|呢|吧|啊|呀|嘛|是否/g;

/**
 * 查询改写：去疑问词/口语前缀，保留实词；去掉后为空则回退原文。
 * @param {string} text
 * @returns {string}
 */
export function normalizeQuery(text) {
  const normalized = normalize(typeof text === "string" ? text : "");
  if (!normalized) return "";
  if (DISABLED) return normalized;
  const stripped = normalized.replace(QUESTION_PREFIX_RE, " ").replace(/\s+/gu, " ").trim();
  return stripped.length > 0 ? stripped : normalized;
}

/** 疑问词 token 集合：由 normalizeQuery 的同一批词单独分词得到。 */
const QUESTION_TOKENS = new Set(
  ["请问", "还记得", "记得", "告诉我", "帮我", "帮忙", "查一下", "看一下", "一下", "什么", "哪里", "哪儿", "哪个", "哪些", "哪天", "哪年", "哪座", "哪位", "哪", "谁", "多少", "几岁", "几点", "几天", "几次", "几号", "几月", "几个", "几", "吗", "呢", "吧", "啊", "呀", "嘛", "是否"].flatMap((word) =>
    tokenize(word),
  ),
);

/** 低信息量 token（第一人称领属/主语二元组）：查询侧忽略，避免压过真正的语义命中。 */
const LOW_INFO_TOKENS = new Set([
  "我不",
  "我的",
  "我家",
  "我在",
  "我曾",
  "我这",
  "那是",
  "就是",
  // 通用属性词：查询里出现"猫/狗/谁"等具体锚点时几乎总是噪声（"叫什么名字"）。
  "名字",
  "姓名",
]);

/**
 * 功能字开头的高频噪声二元组（多为跨词窗口，如"的电/在准/是我"）：
 * 查询侧丢弃；实词二元组（不吃/不喜/我妈/我家…）不受影响。
 */
const FUNCTION_PREFIX_CHARS = new Set("的了是在有和与就也都这那个些把被给让对从向于而并或".split(""));

/**
 * 查询 token 清洗：丢弃纯疑问/语气 token（不动实词）。清洗后为空则回退原数组。
 * @param {string[]} tokens
 * @returns {string[]}
 */
export function normalizeQueryTokens(tokens) {
  if (DISABLED) return Array.isArray(tokens) ? tokens.slice() : [];
  const input = Array.isArray(tokens) ? tokens : [];
  // 疑问词直接丢弃；弱 token（领属/功能字窗口）保留在候选与覆盖里，只在评分中降权。
  const kept = input.filter((token) => typeof token === "string" && token.length > 0 && !QUESTION_TOKENS.has(token));
  // 否定式：查询含「不X」时丢弃对应的肯定词 token（不喜欢 -> 丢「喜欢」），
  // 避免「我不喜欢什么」被「喜欢…」的记忆抢答。
  //
  // 修复（第三轮 P1-4）：必须按**完整词全等**匹配，不能按首字前缀。
  // 病灶：旧实现 negated 存的是单字 token[1]（「喜欢」只存「喜」），过滤时又用
  // `token[0] === negated 里的字` 判断 —— 于是「不喜欢」会把**同首字的无关实词**一起删掉：
  //   「我不喜欢吵闹，喜欢喜庆的音乐」→ 「喜庆」被删（首字「喜」）
  //   同理「不爱」删「爱心/爱好/爱看」、「不吃」删「吃饭/吃亏」。
  // 被删的若是唯一区分词，检索直接漏检。
  const negatedWords = new Set();
  for (const token of kept) {
    if (token.length === 2 && token[0] === "不") negatedWords.add(token.slice(1));
  }
  const positive = kept.filter((token) => {
    if (token.length === 0) return false;
    // 只删与「不X」的 X **完全相等**的那个 token；「不X」自身保留。
    if (negatedWords.has(token)) return false;
    return true;
  });
  const result = positive.length > 0 ? positive : kept;
  return result.length > 0 ? result : input.slice();
}

/** 弱 token 在评分中的权重系数（仍参与命中/覆盖，但不主导排序）。 */
export const WEAK_QUERY_WEIGHT = 0.25;

/**
 * 查询侧弱 token：第一人称领属/主语二元组、通用属性词、功能字开头的跨词窗口。
 * 保留在候选与评分中（避免"在学 Rust"这类唯一桥接词丢失），但只按 WEAK_QUERY_WEIGHT 计权。
 * @param {string} token
 * @returns {boolean}
 */
export function isWeakQueryToken(token) {
  if (typeof token !== "string" || token.length === 0) return false;
  if (LOW_INFO_TOKENS.has(token)) return true;
  return token.length > 1 && FUNCTION_PREFIX_CHARS.has(token[0]);
}

/** token -> 概念 id 集合（精确词组 + 单字包含）。 */
function conceptsOfToken(token) {
  const ids = new Set();
  const direct = WORD_TO_CONCEPT.get(token);
  if (direct) for (const id of direct) ids.add(id);
  if (token.length > 1) {
    for (const ch of token) {
      const byChar = CHAR_TO_CONCEPT.get(ch);
      if (byChar) for (const id of byChar) ids.add(id);
    }
  } else if (token.length === 1) {
    const byChar = CHAR_TO_CONCEPT.get(token);
    if (byChar) for (const id of byChar) ids.add(id);
  }
  return ids;
}

/**
 * 同义词：返回与 token 同概念的其它说法；无则空数组（不返回 token 自身）。
 * @param {string} token
 * @returns {string[]}
 */
export function synonymsFor(token) {
  if (DISABLED) return [];
  if (typeof token !== "string" || token.length === 0) return [];
  const out = [];
  const seen = new Set([token]); // 初始放入 token 本身，省去逐次 word !== token 的判断
  for (const id of conceptsOfToken(token)) {
    const concept = CONCEPT_BY_ID.get(id);
    if (!concept) continue;
    for (const word of concept.words) {
      if (seen.has(word)) continue;
      seen.add(word);
      out.push(word);
    }
  }
  return out;
}

/**
 * 对 token 列表做同义扩展：返回去重后的 token 数组（原 token 在前）。
 * @param {string[]} tokens
 * @returns {string[]}
 */
export function expandTokens(tokens) {
  const input = Array.isArray(tokens) ? tokens : [];
  const out = [];
  const seen = new Set();
  for (const token of input) {
    if (typeof token !== "string" || token.length === 0 || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    for (const synonym of synonymsFor(token)) {
      if (seen.has(synonym)) continue;
      seen.add(synonym);
      out.push(synonym);
    }
  }
  return out;
}

/**
 * 索引侧的关系词合成（只做少数高置信"问题式" token，避免污染索引）。
 * 目前仅宠物：文档有"猫/狗"且出现"叫/名"时，补 "猫叫/狗叫/的猫/的狗/猫/狗"。
 * @param {string} text
 * @returns {string[]}
 */
export function attributeTokensForText(text) {
  if (DISABLED) return [];
  const normalized = normalize(typeof text === "string" ? text : "");
  if (!normalized) return [];
  const out = [];
  const add = (token) => {
    if (token && !out.includes(token)) out.push(token);
  };
  if (normalized.includes("猫")) {
    add("猫");
    add("的猫");
    add("宠物");
    if (/叫|名/u.test(normalized)) add("猫叫");
  }
  if (normalized.includes("狗")) {
    add("狗");
    add("的狗");
    add("宠物");
    if (/叫|名/u.test(normalized)) add("狗叫");
  }
  // 概念级"问题式"扩展（doc2query）：只在文档确实命中文档侧说法时补对应问句 token，
  // 让 bigram 查询（"我怕什么" -> 我怕/怕什）能命中"户怕/怕打"这类 item 文本。
  for (const concept of CONCEPTS) {
    if (!concept.forms || concept.forms.length === 0) continue;
    const detected =
      concept.words.some((word) => normalized.includes(word)) ||
      (concept.chars || []).some((ch) => normalized.includes(ch));
    if (!detected) continue;
    for (const form of concept.forms) {
      if (!form.when.some((phrase) => normalized.includes(phrase))) continue;
      for (const token of tokenize(form.q)) {
        if (!QUESTION_TOKENS.has(token)) add(token);
      }
    }
  }
  return out;
}

/**
 * 从一段文本抽出"精确 token"与"仅同义/关系 token"两套（供 scoreItem 分级加权）。
 * @param {string} text
 * @returns {{ raw: Set<string>, syn: Set<string> }}
 */
export function splitTokenSets(text) {
  const rawTokens = tokenize(typeof text === "string" ? text : "");
  const raw = new Set(rawTokens);
  const syn = new Set();
  for (const token of expandTokens(rawTokens)) if (!raw.has(token)) syn.add(token);
  for (const token of attributeTokensForText(text)) if (!raw.has(token)) syn.add(token);
  return { raw, syn };
}
