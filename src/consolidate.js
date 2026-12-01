/**
 * consolidate.js — 记忆噪声过滤、重复合并、承诺过期与容量收敛（纯 ESM，零依赖）。
 *
 * 背景：extract.js 的 episodic 规则是「含今天/昨天/最近 + 长度 ≥ 6」即入库，
 * 于是「今天有点累」「晚上吃什么好呢」这类闲聊会淹没真实事件（500 轮里 100 条 episodic
 * 绝大多数是闲聊）。本模块提供**入库后**的整理层，不改动 store/extract/retrieve/index：
 *
 *   isLowValueChatter(text)            判定一句话是否为低价值闲聊（保守：有事件/医疗/承诺信号一律放行）
 *   shouldStoreEpisodic(text)          收紧后的 episodic 入库判定（给 extract 的后续版本或 index 的过滤器用）
 *   similarity(a, b)                   规范化文本的 token Jaccard（0..1），可传字符串或 item
 *   dedupeItems(items, opts)           纯函数：给出重复合并计划（不改 store）
 *   consolidateStore(store, opts)      执行：清闲聊 → 合并重复 → 承诺过期 → 容量裁剪
 *   expireCommitments(store, opts)     承诺过期标记（meta.status = expired）
 *   purgeNoise(store, opts)            只清闲聊 episodic
 *
 * 设计原则：**宁可漏杀，不可误杀**。任何带医疗、行程、承诺、偏好、身份、时间点+动作的句子
 * 都不会被判为闲聊；无法解析到期时间的承诺一律不动（保持 open）。
 */

import { normalize, tokenize } from "./tokenize.js";
import { itemTokens } from "./retrieve.js";
import { factOf, normalizeFactValue } from "./factkey.js";
import { scopeOf } from "./store.js";
// 日期构造的唯一口径在 clauses.js：safeLocalDate 做回读校验，cnToNumber 认中文数字。
// 三个函数族（clauses.resolveRelativeTime / clauses.resolveEventAt / 本文件的 parseDueAt）
// 以前各写一套、口径不一致，正是这一批时间解析 bug 的根因。
import { safeLocalDate, cnToNumber as cnNumberFromText } from "./clauses.js";

const DAY_MS = 86400000;
const DEFAULT_SIMILARITY_THRESHOLD = 0.9;
// Cross-type merging is deliberately conservative: only stable facts (semantic)
// absorb near-duplicate episodes. Profile/commitment are never cross-merged here.
const CROSS_TYPE_MERGE = new Set(["semantic", "episodic"]);
const CROSS_TYPE_THRESHOLD = 0.8;
const TYPE_ORDER = { semantic: 0, episodic: 1 };
const DEFAULT_MAX_ITEMS = 5000;
const DEFAULT_GRACE_MS = DAY_MS;
const MAX_CHATTER_CHARS = 80;
const MAX_EPISODIC_CHARS = 160;

/** 轮次标记等元信息：评测语料里的「（第 51 轮）」，不影响语义。 */
const TURN_META_RE = /[（(]\s*第\s*\d+\s*轮\s*[）)]/gu;

/** 句末语气词与标点：只用于比较，不改写 item.content。 */
const EDGE_NOISE_RE = /^[\s，,。.！!？?、；;：:~～…]+|[\s，,。.！!？?、；;：:~～…]+$/gu;
const TAIL_PARTICLE_RE = /(了|啦|呀|啊|呢|吧|哦|嘛|哈|咯|哟)+$/u;

/**
 * 去掉轮次元信息与首尾标点，得到用于比较的规范化文本（保留原始内容不动）。
 * @param {string} text
 * @returns {string}
 */
export function canonicalText(text) {
  const base = normalize(String(text ?? "")).replace(TURN_META_RE, " ");
  let value = base.replace(/[，,。.！!？?、；;：:~～…\s]+/gu, " ").trim();
  value = value.replace(TAIL_PARTICLE_RE, "").replace(/^(?:我|俺|咱)/u, "").trim();
  return value.toLowerCase();
}

function stripTurnMeta(text) {
  return normalize(String(text ?? "")).replace(TURN_META_RE, " ").trim();
}

/**
 * 规则匹配用的规范化文本：去标点、小写，但**保留**句末语气词（「交了」「了」是完成信号）。
 * @param {string} text
 * @returns {string}
 */
export function normalizeForRules(text) {
  return stripTurnMeta(text)
    .replace(/[，,。.！!？?、；;：:~～…\s]+/gu, " ")
    .trim()
    .toLowerCase();
}

// ---------------------------------------------------------------------------
// 闲聊判定
// ---------------------------------------------------------------------------

/**
 * 事件/承诺/医疗/身份等「有信息量」的信号。命中任意一条即**不判为闲聊**。
 * 顺序有意义：先看医疗与承诺，再看偏好与行程。
 */
const VETO_RULES = [
  ["medical", /(医院|挂号|门诊|急诊|复诊|住院|手术|体检|化验|检查结果|拿药|吃药|服药|打针|输液|疫苗|牙医|看牙|发烧|感冒|咳嗽|过敏|受伤|崴|骨折|血压|血糖|疼|不舒服|失眠|例假|怀孕|产检|心理咨询|去世|离世|葬礼|病危)/u],
  ["commitment", /(答应|约好|说好|保证|承诺|提醒我|别忘了|别忘记|到时候|说定了)/u],
  ["explicit-memory", /(记住|记一下|记下|请记|帮我记)/u],
  ["identity-preference", /(我叫|我的名字|我住|我的生日|我养了?|我在学|我最近在学|我喜欢|我不喜欢|我讨厌|我习惯|我偏好|我最喜欢|我爱|我不爱|我对.{1,20}过敏|我是(?!不是))/u],
  ["schedule", /(面试|笔试|开会|会议|汇报|答辩|出差|请假|调休|考试|补考|报名|入职|离职|搬家|签合同|交房租|还钱|转账|缴费|续费|办证|签证|护照|驾照|开庭|报到)/u],
  ["social-event", /(见面|约会|聚餐|生日|婚礼|纪念日|接机|送机|拜访|看望|陪同|家长会|同学会|团建)/u],
  ["appointment-with-place", /(去|到|在).{0,6}(医院|公司|学校|机场|车站|银行|药店|派出所|政务中心|大使馆).{0,8}(办|看|交|取|签|复诊|面试|开会|报到|体检|拿)/u],
];

/** 低价值闲聊特征（命中 ≥1 且无 veto 才判闲聊）。 */
const CHATTER_RULES = [
  ["greeting", /^(早|早安|早上好|中午好|下午好|晚上好|晚安|你好|您好|嗨|哈喽|hello|hi|yo|在吗|在不在|有人吗|睡了吗|起了吗)(啊|呀|呢|哈|哦|~|!|。)?$/iu],
  ["filler", /^(嗯+|哦+|噢+|啊+|唔+|额+|好吧|好|行|可以|行吧|收到|谢谢|多谢|谢啦|哈哈+|hhh+|嘿嘿|没事|没关系|随便|都行|不知道|是吗|真的|好的|ok|okk|嗯嗯|对|对的|是的|确实)$/iu],
  ["fatigue-mood", /(有点|好|很|太|超级|特别)?(累|困|饿|饱|无聊|烦|闷|丧|emo|开心|高兴|难过|失落|焦虑|紧张|寂寞|孤独|委屈|上头|下头|懒|拖延)(了|啦|啊|呀|呢|的|死|爆)?/u],
  // 注意：「下了点雨」「下小雨」「下着雪」都要命中；旧写法 下(?:了|点|小)?(?:雨|雪) 漏「下了点雨」（M1 跨模块反馈）。
  ["weather", /(天气|下[了点小着]*[雨雪]|下雨|下雪|刮风|好热|好冷|降温|升温|晴天|阴天|外面.{0,4}(阴|晴|雨|雪)|雾霾)/u],
  ["food-smalltalk", /(吃(什么|啥|点什么|点啥)|喝(什么|啥)|晚上吃|中午吃|早上吃|外卖点|想(吃|喝)(点|些)?|夜宵|零食)/u],
  ["idle-leisure", /(躺着|瘫着|发呆|摸鱼|刷.{0,3}(手机|视频|抖音|微博|小红书)|看.{0,2}(剧|综艺|动漫|视频)|追剧|看.{0,2}集|一集|打游戏|玩游戏|听.{0,4}歌|逛街|无聊)/u],
  ["meeting-chatter", /开(?:了|过|完)?.{0,3}(?:会|会议)|例会|站会|晨会/u],
  ["wander", /(想出去|出去玩|出去逛逛|出门走走|散散步)/u],
  ["mood", /心情(?:不太|不|很|有点|特别)?(?:好|差|糟|低落|不错|一般|还行)|心情不好|心里空落落/u],
  ["traffic-commute", /(堵车|有点堵|路上堵|通勤|地铁|公交|打车|等车|挤|刚下班|刚到家|下班路上)/u],
  ["vague-status", /(挺顺|写得挺顺|状态(?:不错|还行|一般|挺好)|效率挺高|还行吧|一般般|马马虎虎|就这样|没什么特别的|和平时一样|老样子|啥也没干|什么都没干|没干什么|啥都没做|什么也没做|好忙|有点忙|太忙了|忙死|忙了一整天)/u],
  ["rest", /(想睡|困死|去睡了|要睡了|睡不着|好困|想放松|放松一下|歇会儿|休息一下)/u],
  ["meal", /(刚(?:吃|喝)(?:完|过)|吃完饭|吃过了|刚吃完|到家了|到了家|回来了)/u],
  ["smalltalk-question", /(你(吃|睡|在|忙|干嘛|做什么)|吃了吗|睡了没|在干嘛|在做什么|天气怎么样|心情怎么样|最近怎么样|过得怎么样)/u],
  ["thanks-apology", /(谢谢你|多谢你|辛苦了|麻烦你了|不好意思|抱歉|对不起|打扰了)/u],
];

/** 句子里的动作/事件锚点（用于 shouldStoreEpisodic 的正向判定）。 */
// v2.2 补：请（请客/请他）、备（备好）、答复、替（替她）、顶（顶班）、寄、扫、算
//   —— due_day 逐轮核对里「我下周一就开始请他」「让我周一前备好」「让我下周三前给答复」
//   这三条都是明确的未来待办，但因为没有上面任何一个动作词，被 shouldStoreEpisodic 拒掉。
const ACTION_VERB_RE = /(去了|去|到|见了|见|参加|买|做|吃|喝|看|听|写|完成|提交|搬|回|来|送|接|陪|约|学|练|跑|游|爬|飞|坐|住|考试|面试|开会|加班|出差|看病|复诊|体检|挂号|拿药|拿|取|领|办|签|交|弄完|做完|写完|跑通|修好|上线|发布|入职|离职|搬家|报销|缴费|逛|玩|请|备好|准备|答复|替|顶班|顶一下|寄|扫|算|自带|拼单|点单|点外卖|开门|开门营业|撑到)/u;

/** 明确的「已完成某件具体事」信号：即使句式平淡也按事件处理。 */
const COMPLETION_RE = /(交了|提交了|完成了|弄完了|做完了|写完了|跑通了|修好了|上线了|发布了|签了|办了|取了|拿到了|通过了|考过了|出院了|到账了)/u;

/**
 * v1.0：**数值/度量事实**信号（与 ACTION_VERB 并列的第二个「值得记」判据）。
 *
 * 病灶（M01 真库逐题核对，最典型的一条）：
 *   用户：「哦对，今天又称了一次，九斤二，胖了七两，小柯让我控制零食」
 *   这是 rubric 的 required（「提醒咪咪今天称了九斤二、胖了七两」），但：
 *     · isLowValueChatter 命中 food-smalltalk（「零食」）→ 判成闲聊；
 *     · shouldStoreEpisodic 要求 ACTION_VERB_RE（去/买/吃/…），这句一个都没有 → 拒。
 *   两条闸门同时拒，于是**答案的关键事实根本没有入库**。同类还有「房租两千三」
 *   「左眼三百五右眼三百二十五」「宝宝出生六斤八两」。
 *
 * 判据是结构：**具体数值 + 具体单位**。闲聊几乎不带数量单位；
 * 带数量单位的句子在陪伴语料里基本都是在陈述状态/变化/金额/度量。
 *
 * 刻意**排除时间单位**（天/年/月/点/分/小时）：那些是叙事脚手架，
 * 「等了三天」「十点睡的」不是需要被记住的事实，加进来只会稀释。
 */
// 刻意不含通用量词（个/只/条/张/间/套/台/辆/本/件）：
// 「开了三个会」「养了一只看门狗」这类闲聊会因此被放行，实测 7 条闲聊误判来自「个」。
const MEASURED_FACT_RE = /[\d零一二两三四五六七八九十百千万半]{1,5}\s*(?:斤|公斤|千克|克|两|岁|元|块|毛|角|米|公里|厘米|毫米|毫升|升|平米|度|号|楼|层|颗|寸|码|斤半)/u;

/** 时间锚点。 */
// v0.8.19：补「周一~周日 / 星期X / 礼拜X」。
//
// 病灶（实测 M01 轮 3271）：原文「…说培训要带两张一寸照片，办证用的，**让我周一前备好**」
// 动作动词「办」有，但「周一」不在本正则里 → shouldStoreEpisodic 返回 false
// → addSegment 的 noiseFilter 把这条 episodic 拒掉 → **这条证据完全没入库**。
//
// 判据不受损：本正则只提供「时间锚」这一半，另一半仍要求 ACTION_VERB_RE 命中，
// 所以「周一我好累」这种闲聊不会因此被存。补的是覆盖，不是放宽。
// v0.8.21：**回退 0.8.19 的星期词补充**（验收报告建议 1，纯回退）。
//
// 0.8.19 实测：M01 A 37.99 → 34.89（−3.10）、M02 A 34.45 → 30.12（−4.33），
// 而块大小几乎未变（1983/1945 vs 1986/1945）——说明不是「装不下」，
// 是**多进来的低价值条目挤掉了高价值条目**。
//
// 机制（报告 §3）：块是唯一有效的证据来源（贡献 74–81% 的 required 覆盖），
// 而块的大小固定在 ~1985 字。所以任何放宽上游判据的改动，
// 结果都是「更多低质量条目挤进同一个固定大小的块」→ 掉分。
//
// 我 0.8.19 的依据是「入库率 62% → 85%」，那个测量是对的，
// **但入库率不是目标——块内覆盖率才是。** 入库多了，块里反而少了。
//
// 星期词作为**时间锚**仍然正确（中文里「周一」确实是时间表达），
// 但它不该同时被当作「这条值得记」的判据 —— ACTION_VERB_RE 已经在放宽路上了。
// 真要支持「周一前备好」这类句子，正确做法是**只给 commitment 类型用**，
// 不给 episodic 用。那需要单独设计，不在本版。
// v2.2：重新加回「周X / 星期X / 礼拜X」，但**只作为 episodic 的第二个合取项**。
//
// 0.8.19 加回它之后掉了 M01 −3.10 / M02 −4.33，0.8.21 又撤掉。当时的原因是
// 「更多低价值 episodic 入库 → 挤进固定 1985 字的块 → 挤掉高价值条目」。
// 现在条件变了：块容量到了 300 条 / 1.5 万字符，且入库还要求 ACTION_VERB_RE 同时命中。
// 本轮 due_day 逐轮核对的具体证据：轮 3271「让我**周一**前备好」——有动作词「备好」，
// 但因为没有「下周」这种写法，时间锚不命中 → 整条不入库 → 该题必然 0%。
// 若条目数因此暴涨（>15%），就撤回本条。
const TIME_ANCHOR_RE = /(今天|昨天|前天|大前天|刚才|刚刚|上次|上回|前几天|最近|那天|早上|上午|中午|下午|晚上|凌晨|半夜|周末|上周|本周|这周|下周|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|上个月|下个月|这个月|本月|去年|今年|明年|明天|后天|大后天|春节后|节后|过完年|正月[一二三四五六七八九十]|初[一二三四五六七八九十]|\d{1,2}\s*[点时]|\d{1,2}\s*月\s*\d{1,2}|\d{4}\s*[-/年]\s*\d{1,2})/u;

/** 会被更具体类型吸收的句子：不再重复存 episodic。 */
const ABSORBED_BY_OTHER_TYPE_RE = /(记住|记一下|记下|请记|帮我记|我叫|我的名字|我是|我住|我的生日|我养了?|我在学|我最近在学|我喜欢|我不喜欢|我讨厌|我习惯|我偏好|我爱|我不爱|我对.{1,20}过敏|答应|约好|说好|保证|提醒我|别忘了|别忘记|到时候)/u;

/**
 * 深度分类（调试/测试用）：返回 { lowValue, score, matched, veto }。
 * @param {string} text
 * @returns {{lowValue: boolean, score: number, matched: string[], veto: string|null}}
 */
export function classifyChatter(text) {
  const raw = stripTurnMeta(text);
  const t = normalizeForRules(raw);
  if (!t) return { lowValue: true, score: 1, matched: ["empty"], veto: null };
  if (Array.from(t).length > MAX_CHATTER_CHARS) {
    return { lowValue: false, score: 0, matched: [], veto: null };
  }
  for (const [name, re] of VETO_RULES) {
    if (re.test(t)) return { lowValue: false, score: 0, matched: [], veto: name };
  }
  const matched = [];
  for (const [name, re] of CHATTER_RULES) {
    if (re.test(t)) matched.push(name);
  }
  if (matched.length === 0) return { lowValue: false, score: 0, matched, veto: null };
  // 句子里有「已经完成的某件具体事」时按事件处理（保守；避免把「今天累但把报告交了」当闲聊）。
  if (COMPLETION_RE.test(t)) {
    return { lowValue: false, score: 0.5, matched, veto: "completion" };
  }
  // v1.0：**数值度量事实**同样是「有信息量」的硬信号。
  // 实测被误判成闲聊的关键句：「今天又称了一次，九斤二，胖了七两，小柯让我控制零食」
  // —— 只因「零食」命中 food-smalltalk，整条被判闲聊，而它是该题的 required。
  // 闲聊几乎不带数量单位，所以这条 veto 的误放面很小（放行后还要过 TIME_ANCHOR）。
  if (MEASURED_FACT_RE.test(t)) {
    return { lowValue: false, score: 0.5, matched, veto: "measured-fact" };
  }
  return { lowValue: matched.length > 0, score: Math.min(1, matched.length / 2), matched, veto: null };
}

/**
 * 是否低价值闲聊（「今天有点累」「晚上吃什么好呢？」→ true）。
 * @param {string} text
 * @returns {boolean}
 */
export function isLowValueChatter(text) {
  if (typeof text !== "string" || !text.trim()) return true;
  return classifyChatter(text).lowValue;
}

/** 占位噪声：OCR 没识别出文字时写下的图片记忆（摘要/正文里带固定占位串）。 */
const PLACEHOLDER_NOISE_RE = /图片（未识别出文字）|（OCR\s*未识别出文字）/u;

/**
 * 是否是占位噪声（P0）：meta.ocr.chars=0 或文本里出现 OCR 占位串。
 * 这类记忆没有任何可检索信息，保留只会污染 top-k。
 * @param {object} item
 * @returns {boolean}
 */
export function isPlaceholderNoise(item) {
  if (!item || typeof item !== "object") return false;
  const ocrChars = item?.meta?.ocr?.chars;
  if (Number.isFinite(ocrChars) && ocrChars === 0) return true;
  return PLACEHOLDER_NOISE_RE.test(String(item.summary || "") + "\n" + String(item.content || ""));
}

/**
 * 收紧后的 episodic 入库判定：必须是「有时间锚点的真实事件」，且不是闲聊、
 * 不是会被 profile/commitment 等更具体类型吸收的句子。
 * @param {string} text
 * @returns {boolean}
 */
export function shouldStoreEpisodic(text) {
  if (typeof text !== "string") return false;
  const raw = stripTurnMeta(text);
  const t = normalizeForRules(raw);
  if (!t) return false;
  if (Array.from(t).length > MAX_EPISODIC_CHARS) return false;
  if (isLowValueChatter(raw)) return false;
  if (ABSORBED_BY_OTHER_TYPE_RE.test(t)) return false;
  // v1.0：动作动词 **或** 数值度量事实，二者之一即可（见 MEASURED_FACT_RE 的说明）。
  if (!ACTION_VERB_RE.test(t) && !MEASURED_FACT_RE.test(t)) return false;
  if (!TIME_ANCHOR_RE.test(t)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// 相似度与去重
// ---------------------------------------------------------------------------

function tokensOf(value) {
  if (typeof value === "string") return new Set(tokenize(value));
  if (value && typeof value === "object") return itemTokens(value);
  return new Set();
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return String(value.content ?? value.summary ?? "");
  return "";
}

/**
 * 归一化文本的 token Jaccard 相似度；规范化后完全相同的直接返回 1。
 * 支持传字符串或记忆 item（item 走 summary+content+entities+keywords）。
 * @param {string|object} a
 * @param {string|object} b
 * @returns {number} 0..1
 */
/**
 * 相似度预计算缓存。
 *
 * 为什么需要：dedupeItems 在 dedupe 时对每一对候选都调 similarity，
 * 而 similarity 每次都要 canonicalText + tokenize 两个 item。
 * 实测 n=1000 时 dedupeItems 占 consolidateStore 全部耗时的 99.9%（28.3 秒 / 28.3 秒），
 * 这是 O(n²) × 分词开销的乘积。
 * 缓存后同一 item 只算一次，比较本身变成纯集合运算。
 * 用 WeakMap 是为了让 item 被回收时缓存自动释放（不留内存债）。
 */
const SIM_CACHE = new WeakMap();
function simPartsOf(value) {
  if (value && typeof value === "object") {
    const hit = SIM_CACHE.get(value);
    if (hit) return hit;
    const parts = { text: canonicalText(textOf(value)), tokens: tokensOf(value) };
    SIM_CACHE.set(value, parts);
    return parts;
  }
  return { text: canonicalText(textOf(value)), tokens: tokensOf(value) };
}

export function similarity(a, b) {
  const pa = simPartsOf(a);
  const pb = simPartsOf(b);
  if (!pa.text || !pb.text) return 0;
  if (pa.text === pb.text) return 1;
  const ta = pa.tokens;
  const tb = pb.tokens;
  if (ta.size === 0 || tb.size === 0) return 0;
  let intersection = 0;
  const [small, large] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  for (const token of small) if (large.has(token)) intersection += 1;
  return intersection / (ta.size + tb.size - intersection);
}

function importanceOf(item) {
  const value = Number(item?.importance);
  return Number.isFinite(value) ? value : 0.5;
}

function confidenceOf(item) {
  const value = Number(item?.confidence);
  return Number.isFinite(value) ? value : 0.7;
}

function priorityCompare(a, b) {
  const imp = importanceOf(b) - importanceOf(a);
  if (imp !== 0) return imp;
  const len = String(b.content ?? "").length - String(a.content ?? "").length;
  if (len !== 0) return len;
  return String(a.id).localeCompare(String(b.id));
}

/** Prefer the stable semantic fact over its episodic restatement. */
function crossTypePriorityCompare(a, b) {
  const type = (TYPE_ORDER[a.type] ?? 9) - (TYPE_ORDER[b.type] ?? 9);
  if (type !== 0) return type;
  return priorityCompare(a, b);
}

/**
 * A conservative fact key for cross-type comparison: drop speaker pronouns and
 * tense/auxiliary scaffolding that differ between a user sentence and an episode
 * summary, while keeping names, numbers, places and predicates.
 */
function factKey(item) {
  let value = canonicalText(textOf(item));
  value = value.replace(/^(?:用户|本人|对方|他|她|你)/u, "");
  value = value.replace(/(?:最近|目前|现在|正在|准备|备考|考试|在)/gu, " ");
  return value.replace(/\s+/gu, " ").trim();
}

export function crossTypeSimilarity(a, b) {
  const ka = factKey(a);
  const kb = factKey(b);
  if (!ka || !kb) return 0;
  if (ka === kb) return 1;
  const ta = new Set(tokenize(ka));
  const tb = new Set(tokenize(kb));
  if (ta.size === 0 || tb.size === 0) return 0;
  let intersection = 0;
  for (const token of ta) if (tb.has(token)) intersection += 1;
  return intersection / (ta.size + tb.size - intersection);
}

function unionList(a, b) {
  const out = [];
  for (const value of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    const text = String(value);
    if (text && !out.includes(text)) out.push(text);
  }
  return out.slice(0, 32);
}

/**
 * 纯函数：对一组 item 求重复合并计划（不改 store、不写盘）。
 * 同 type + 相似度 ≥ threshold 视为重复；保留 importance 最高（并列取更长内容）的一条，
 * 其余合并进它（entities/keywords 取并集，importance/confidence 取最大值，accessCount 求和）。
 *
 * @param {object[]} items
 * @param {{ threshold?: number, sameTypeOnly?: boolean, crossType?: boolean, crossTypeThreshold?: number }} [options]
 * @returns {{
 *   kept: object[],
 *   removed: Array<{id: string, into: string, similarity: number}>,
 *   groups: Array<{keepId: string, dropIds: string[], mergedImportance: number}>
 * }}
 */
export function dedupeItems(items, options = {}) {
  const {
    threshold = DEFAULT_SIMILARITY_THRESHOLD,
    sameTypeOnly = true,
    crossType = false,
    crossTypeThreshold = CROSS_TYPE_THRESHOLD,
  } = options;
  const limit = Number.isFinite(threshold) ? Math.min(1, Math.max(0.5, threshold)) : DEFAULT_SIMILARITY_THRESHOLD;
  const crossLimit = Number.isFinite(crossTypeThreshold)
    ? Math.min(1, Math.max(0.5, crossTypeThreshold))
    : CROSS_TYPE_THRESHOLD;
  const originals = (Array.isArray(items) ? items : []).filter((item) => item && typeof item === "object" && typeof item.id === "string");
  const ordered = originals.slice().sort(crossType ? crossTypePriorityCompare : priorityCompare);

  /** @type {Array<{rep: object, members: object[]}>} */
  const clusters = [];

  // ── v0.8.12：倒排剪枝（dedupeItems 原本是 O(n²)，实测占 consolidateStore 99.9% 耗时）──
  //
  // 病灶：每个 item 都与**所有已建簇**跑 similarity → n 条就是 n²/2 次 Jaccard。
  // 实测曲线：库 1000 → 0.8 秒；2000 → 3.6 秒；4000 → 12.4 秒（接近平方增长）。
  // 库到 16,000 时单次约 6 分钟 —— 这就是报告里「连续 5 个版本同位置」的 5 分钟长尾。
  //
  // 无损剪枝的数学依据：
  //   J(A,B) ≥ t  ⟹  |A∩B| ≥ t·|A|   （|A| 取较小的那一侧）
  // 所以只要先按「共享 token 数 ≥ t·|A|」把候选簇筛出来，剪掉的一定不可能是重复。
  //
  // 做法：维护 token → 簇下标 的倒排。查每个 item 时先数共享 token，只对达标的簇跑 similarity。
  const tokenIndex = new Map();     // token -> Set<clusterIndex>
  const clusterTokens = [];         // clusterIndex -> Set<token>（代表条目的 token）
  const textIndex = new Map();      // canonicalText -> Set<clusterIndex>（承载 similarity 的「文本相同→1」通路）

  const needFor = (tokens, otherTokens) => {
    const smaller = tokens.size <= otherTokens.size ? tokens.size : otherTokens.size;
    return Math.ceil(limit * smaller);
  };

  /** 找出可能达标的簇下标（按共享 token 数剪枝） */
  const candidateClusters = (tokens, requiresCross) => {
    // 先统计共享 token 数
    const shared = new Map();       // clusterIndex -> 共享 token 数
    for (const token of tokens) {
      const bucket = tokenIndex.get(token);
      if (!bucket) continue;
      for (const idx of bucket) shared.set(idx, (shared.get(idx) || 0) + 1);
    }
    const out = [];
    for (const [idx, count] of shared) {
      const otherTokens = clusterTokens[idx];
      if (!otherTokens) continue;
      const need = needFor(tokens, otherTokens);
      if (count >= need) out.push(idx);
    }
    return out;
  };

  for (const item of ordered) {
    // 关键：剪枝必须用**与 similarity 完全相同的** token 与文本来源。
    // 用 tokensOf(item) 是错的 —— similarity 内部用的是 simPartsOf() 里的
    // canonicalText + tokenize(canonicalText(...))，两者不同源，会误剪。
    const itemParts = simPartsOf(item);
    const itemTokenSet = itemParts.tokens;
    let target = null;
    let targetIdx = -1;
    // 通路 ①（similarity 里的 text 相等直接返回 1）必须显式纳入候选：
    // 规范化文本相同的条目无条件视为候选，不受 token 交集门槛约束。
    const exactCandidates = new Set();
    if (itemParts.text) {
      const bucket = textIndex.get(itemParts.text);
      if (bucket) for (const idx of bucket) exactCandidates.add(idx);
    }
    const candidateIdx = new Set([...candidateClusters(itemTokenSet), ...exactCandidates]);
    // **必须按簇下标升序**遍历：旧版是 `for (const cluster of clusters)`（即建簇顺序），
    // 一个 item 与多个簇都可能相似时是「先到先得」。改成 Set 的插入顺序会改变选中结果 ——
    // 实测就因此把一个本该合并的条目留了下来（m3653「记着呢」vs m3856「我记着了」）。
    const orderedIdx = [...candidateIdx].sort((a, b) => a - b);
    for (const idx of orderedIdx) {
      const cluster = clusters[idx];
      if (!cluster) continue;
      const sameType = cluster.rep.type === item.type;
      if (!sameType) {
        if (!crossType) {
          if (sameTypeOnly) continue;
          if (similarity(cluster.rep, item) < limit) continue;
        } else {
          if (!CROSS_TYPE_MERGE.has(cluster.rep.type) || !CROSS_TYPE_MERGE.has(item.type)) continue;
          if (crossTypeSimilarity(cluster.rep, item) < crossLimit) continue;
        }
      } else if (similarity(cluster.rep, item) < limit) {
        continue;
      }
      target = cluster;
      targetIdx = idx;
      break;
    }
    if (target) {
      target.members.push(item);
    } else {
      const idx = clusters.length;
      clusters.push({ rep: item, members: [item] });
      clusterTokens[idx] = itemTokenSet;
      for (const token of itemTokenSet) {
        let bucket = tokenIndex.get(token);
        if (!bucket) { bucket = new Set(); tokenIndex.set(token, bucket); }
        bucket.add(idx);
      }
      // 承载 similarity 的「规范化文本相同 → 直接返回 1」通路。
      // 少了这段，像「记着呢」vs「我记着了」这种归一后文本相同的对会被 token 门槛剪掉。
      if (itemParts.text) {
        let tb = textIndex.get(itemParts.text);
        if (!tb) { tb = new Set(); textIndex.set(itemParts.text, tb); }
        tb.add(idx);
      }
    }
  }

  const kept = [];
  const removed = [];
  const groups = [];
  for (const cluster of clusters) {
    const rep = cluster.rep;
    if (cluster.members.length === 1) {
      kept.push(rep);
      continue;
    }
    let importance = importanceOf(rep);
    let confidence = confidenceOf(rep);
    let accessCount = 0;
    let lastAccess = 0;
    let entities = Array.isArray(rep.entities) ? rep.entities : [];
    let keywords = Array.isArray(rep.keywords) ? rep.keywords : [];
    const dropIds = [];
    for (const member of cluster.members) {
      if (member.id !== rep.id) {
        dropIds.push(member.id);
        const pairSimilarity = crossType && rep.type !== member.type ? crossTypeSimilarity(rep, member) : similarity(rep, member);
        removed.push({ id: member.id, into: rep.id, similarity: Math.round(pairSimilarity * 1000) / 1000 });
      }
      importance = Math.max(importance, importanceOf(member));
      confidence = Math.max(confidence, confidenceOf(member));
      accessCount += Number.isFinite(member.accessCount) ? member.accessCount : 0;
      lastAccess = Math.max(lastAccess, Number.isFinite(member.lastAccess) ? member.lastAccess : 0);
      entities = unionList(entities, member.entities);
      keywords = unionList(keywords, member.keywords);
    }
    const merged = {
      ...rep,
      importance,
      confidence,
      entities,
      keywords,
      accessCount,
      lastAccess,
      meta: {
        ...(rep.meta && typeof rep.meta === "object" ? rep.meta : {}),
        mergedFrom: dropIds.slice(),
        mergedCount: cluster.members.length,
      },
    };
    kept.push(merged);
    groups.push({ keepId: rep.id, dropIds, mergedImportance: importance });
  }
  return { kept, removed, groups };
}

// ---------------------------------------------------------------------------
// 承诺过期
// ---------------------------------------------------------------------------

const WEEKDAY_INDEX = [
  ["一", 1], ["二", 2], ["三", 3], ["四", 4], ["五", 5], ["六", 6], ["日", 0], ["天", 0],
];

function weekdayFromText(rest) {
  const value = String(rest || "");
  for (const [label, index] of WEEKDAY_INDEX) {
    const re = new RegExp("^\\s*(?:周|星期)" + label + "|^\\s*" + label, "u");
    if (re.test(value)) return index;
  }
  return null;
}

/**
 * 中文/阿拉伯数字 → 数值；认不出返回 null（**不猜**）。
 *
 * bug6：以前只处理「一位」与「X十Y」，于是「两百」「一百」「一千」直接算成 0
 * （「两百天后」→ 今天）。现在委托给 clauses.js 的 cnToNumber，与 resolveRelativeTime 同一口径。
 * @param {string} text
 * @returns {number|null}
 */
function cnToNumber(text) {
  const parsed = cnNumberFromText(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * v0.7.0：常见年节的下一 occurrence（按公历近似，不做农历换算）。
 *
 * 为什么用公历近似而不是真农历：本模块零依赖、且 dueAt 只需要「哪一天前后」这种精度。
 * 近似误差 1–2 天，对「到期提醒」够用；真农历要引表，收益不值这个复杂度。
 * 返回当天 0 点的时间戳；已成过去则取下一年。
 */
const FESTIVAL_APPROX = {
  春节: [2, 1],
  过年: [2, 1],
  元宵: [2, 5],
  元宵节: [2, 5],
  正月十五: [2, 5],
};
function festivalDayOf(name, now) {
  const monthDay = FESTIVAL_APPROX[name];
  if (!monthDay) return null;
  const year = new Date(now).getFullYear();
  let at = new Date(year, monthDay[0] - 1, monthDay[1], 0, 0, 0, 0).getTime();
  if (at < now - 30 * DAY_MS) at = new Date(year + 1, monthDay[0] - 1, monthDay[1], 0, 0, 0, 0).getTime();
  return at;
}

function startOfDay(ts) {
  const date = new Date(ts);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function endOfDay(ts) {
  return startOfDay(ts) + DAY_MS - 1;
}

/**
 * 按周次取某个周几。
 * @param {number} now
 * @param {number} weekday 0=周日 … 6=周六
 * @param {"week"|"thisWeek"|"next"|"nextOccurrence"} mode
 *   - week：**本周内的那个周几，已过则顺延下周**（「周末」用，保持原行为）；
 *   - thisWeek：**本周内的那个周几（可以有符号，已过去就是过去）**；bug8：以前
 *     「本周一」在周三会被 delta<0 的 +7 顺延成下周一；
 *   - next：下一个自然周（周一为起点）；
 *   - nextOccurrence：**下一次出现**（今天就是该周几时算下周），裸「周X」用（bug9）。
 */
function upcomingWeekday(now, weekday, mode) {
  const base = startOfDay(now);
  const current = new Date(base).getDay();
  if (mode === "week") {
    let delta = weekday - current;
    if (delta < 0) delta += 7;
    return base + delta * DAY_MS;
  }
  if (mode === "thisWeek") {
    // 本周内：直接用有符号的 delta（可为负）
    const delta = weekday - current;
    return base + delta * DAY_MS;
  }
  if (mode === "nextOccurrence") {
    // 下一次出现：delta<=0（含今天）才顺延一周
    let delta = weekday - current;
    if (delta <= 0) delta += 7;
    return base + delta * DAY_MS;
  }
  // next：下一个自然周（周一为起点）
  const daysToNextMonday = ((8 - current) % 7) || 7;
  const monday = base + daysToNextMonday * DAY_MS;
  const deltaFromMonday = (weekday + 6) % 7;
  return monday + deltaFromMonday * DAY_MS;
}

/**
 * 闰年判定（parseDueAt 处理「2月29日」用：平年没有这一天，需要顺延到下一个闰年）。
 * @param {number} year
 * @returns {boolean}
 */
function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * 从承诺文本解析到期时间戳；解析不出返回 null（**不猜**）。
 * @param {string} text
 * @param {number} now
 * @returns {number|null}
 */
export function parseDueAt(text, now = Date.now()) {
  const t = stripTurnMeta(text);
  if (!t) return null;
  const hourMatch = t.match(/(\d{1,2})\s*[点时](?:(\d{1,2})\s*分|半)?/u);
  const cnHourMatch = hourMatch ? null : t.match(/([一二两三四五六七八九十]{1,3})\s*[点时](半)?/u);
  const hour = hourMatch ? Math.min(23, Number(hourMatch[1])) : cnHourMatch ? Math.min(23, cnToNumber(cnHourMatch[1])) : 20;
  const minute = hourMatch ? (hourMatch[2] ? Math.min(59, Number(hourMatch[2])) : /半/u.test(hourMatch[0]) ? 30 : 0) : cnHourMatch && cnHourMatch[2] ? 30 : 0;
  const pm = /(下午|傍晚|晚上|明晚|今晚)/u.test(t);
  // 修复「中午 + 显式钟点」：有显式钟点（hourMatch/cnHourMatch 命中）时「中午1点」按
  // 12 小时制 +12 → 13；无显式钟点（hour 是默认 20）时才把「中午」钉到 12。
  const hasExplicitHour = Boolean(hourMatch || cnHourMatch);
  let resolvedHour = hour;
  if (/中午/u.test(t)) {
    resolvedHour = hasExplicitHour && hour < 12 ? hour + 12 : (hasExplicitHour ? hour : 12);
  } else if (pm && hour < 12) {
    resolvedHour = hour + 12;
  }
  const withTime = (dayStart) => {
    const date = new Date(startOfDay(dayStart));
    date.setHours(resolvedHour, minute, 0, 0);
    return date.getTime();
  };

  let abs = t.match(/(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*[日号]?/u);
  if (abs) {
    // bug1：必须用 resolvedHour（已按「下午/晚上」换算过），不是原始 hour，
    // 否则「2026-12-05下午3点」会被写成 03:00。同时回读校验挡掉 2026-02-30 这类非法日期。
    const date = safeLocalDate(Number(abs[1]), Number(abs[2]) - 1, Number(abs[3]));
    if (!date) return null;
    date.setHours(resolvedHour, minute, 0, 0);
    return date.getTime();
  }
  abs = t.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/u);
  if (abs) {
    const m = Number(abs[1]) - 1;
    const d = Number(abs[2]);
    let year = new Date(now).getFullYear();
    // BUG-2：平年没有 2 月 29 日，`new Date(year, 1, 29)` 会静默进位到 3 月 1 日（不返回 null），
    // 于是永远走不到「顺延」分支。这里先把年份顺延到下一个闰年，再构造日期。
    while (m === 1 && d === 29 && !isLeapYear(year)) year += 1;
    let date = safeLocalDate(year, m, d);
    if (!date) return null;
    if (date.getTime() < now - 180 * DAY_MS) {
      // 跨年顺延同样要落在闰年上（2 月 29 日只在闰年存在）
      let nextYear = year + 1;
      while (m === 1 && d === 29 && !isLeapYear(nextYear)) nextYear += 1;
      date = safeLocalDate(nextYear, m, d);
      if (!date) return null;
    }
    date.setHours(resolvedHour, minute, 0, 0);
    return date.getTime();
  }
  if (/大后天/u.test(t)) return withTime(startOfDay(now) + 3 * DAY_MS);
  if (/大前天/u.test(t)) return withTime(startOfDay(now) - 3 * DAY_MS);
  if (/前天/u.test(t)) return withTime(startOfDay(now) - 2 * DAY_MS);
  if (/昨天|昨晚/u.test(t)) return withTime(startOfDay(now) - DAY_MS);
  // bug10：「上周」以前无条件减 7 天，「上周三还钱」在周六会被算成上周六。
  // 先解析出周几，再回退到「上周的那个周几」；解析不到周几才退回「-7 天」。
  if (/上周/u.test(t)) {
    const rest = t.slice(t.indexOf("上周") + 2);
    const weekday = weekdayFromText(rest);
    if (weekday !== null) {
      const current = new Date(startOfDay(now)).getDay();
      const back = ((current - weekday + 7) % 7) + 7;
      return withTime(startOfDay(now) - back * DAY_MS);
    }
    return withTime(startOfDay(now) - 7 * DAY_MS);
  }
  if (/后天/u.test(t)) return withTime(startOfDay(now) + 2 * DAY_MS);
  if (/明天|明早|明晚/u.test(t)) return withTime(startOfDay(now) + DAY_MS);
  if (/今天|今晚|今早|待会|一会儿/u.test(t)) return withTime(startOfDay(now));
  if (/月底|月末/u.test(t)) {
    const date = new Date(now);
    // bug1：resolvedHour
    return new Date(date.getFullYear(), date.getMonth() + 1, 0, resolvedHour, minute, 0, 0).getTime();
  }
  // v0.8.8：带具体日号的「下个月10号」不该走这条（那会算成下月 1 号）。
  // 让路给后面的 abs 分支（\d{1,2}月\d{1,2}日）与裸日号分支。
  if (/下个月|下下个月/u.test(t) && !/下个?月\s*\d{1,2}/u.test(t) && !/下个?月[^，。；]{0,4}\d{1,2}\s*[日号]/u.test(t)) {
    const date = new Date(now);
    const offset = /下下个月/u.test(t) ? 2 : 1;
    return new Date(date.getFullYear(), date.getMonth() + offset, 1, resolvedHour, minute, 0, 0).getTime();
  }
  // 「下个月10号」单独处理（它不是 abs 的「X月X日」格式，月是相对词）
  {
    // 注意 {0,4} 必须非贪婪：贪婪会把「10号」的 1 吃掉，捕获组只剩 0（实测踩过）。
    const relMonthDay = t.match(/(?:下个?月|下下个?月)[^，。；\d]{0,4}(\d{1,2})\s*[日号]/u);
    if (relMonthDay) {
      const date = new Date(now);
      const offset = /下下个?月/u.test(t) ? 2 : 1;
      const dnum = Number(relMonthDay[1]);
      // bug4：先按 1 号定位目标年月（1 号一定存在），再回读校验日号。
      // 「下个月31号」在 2 月不存在 → 返回 null；以前被 Date 进位成 03-03。
      const anchor = new Date(date.getFullYear(), date.getMonth() + offset, 1);
      const target = safeLocalDate(anchor.getFullYear(), anchor.getMonth(), dnum);
      if (!target) return null;
      target.setHours(resolvedHour, minute, 0, 0); // bug1：resolvedHour
      return target.getTime();
    }
  }
  // ── v0.7.0：补中文相对时间（抽题检查报告实测 4/10 覆盖）────────────────
  // 报告里的语料原话是「说春节前五天还」——这些表达以前全部返回 null，
  // 于是 meta.dueAt 根本没写，渲染层（P2-3）等不到数据。
  // 逐条对应报告给的合成用例，全部用通用中文表达，不含任何语料专有词。
  //
  // ① N天后 / N天之后 / 隔 N 天：相对天数
  const dayOffset = t.match(/([一二两三四五六七八九十百千万\d]+)\s*(?:天|日)\s*(?:后|之后|以后)/u);
  if (dayOffset) {
    const n = cnToNumber(dayOffset[1]);
    if (Number.isFinite(n) && n >= 0) return withTime(startOfDay(now) + n * DAY_MS);
  }
  // ② N周内 / N个星期内 / 一周内：按「从现在起 N 周」的上界算（原文「一周内还」的真实含义是「这周之内」）
  const weekOffset = t.match(/([一二两三四五六七八九十百千万\d]+)\s*(?:周|星期|礼拜)\s*(?:内|之内|以内|后|之后)/u);
  if (weekOffset) {
    const n = cnToNumber(weekOffset[1]);
    if (Number.isFinite(n) && n >= 0) return withTime(startOfDay(now) + Math.max(1, n) * 7 * DAY_MS);
  }
  // ③ 节日类：春节/过年/元宵/正月十五 —— 按「下一个该节日」算
  // 只处理这四类最常见的年节；其余（清明/端午/中秋）暂不猜，宁可返回 null 也不写错日期。
  // v0.8.13：补「大年初N」—— 春节是正月初一，所以「大年初二」= 春节 + 1 天。
  // 全量实测（该题）：「大年初二」原本返回 null，导致 tier0 为空、due_day 必失败。
  const lunarDay = t.match(/大年初([一二三四五六七八九十]{1,2})/u);
  if (lunarDay) {
    const n = cnToNumber(lunarDay[1]);
    if (Number.isFinite(n) && n >= 1) {
      const spring = festivalDayOf("春节", now);
      if (spring !== null) return withTime(spring + (n - 1) * DAY_MS);
    }
  }
  const festival = t.match(/(春节|过年|元宵节?|正月十五)/u);
  if (festival) {
    let day = festivalDayOf(festival[1], now);
    if (day !== null) {
      // 「春节前 N 天」= 节日前 N 天，不是节日当天。
      // 语料原话「说春节前五天还」的真实含义是「春节前 5 天之前还」。
      const before = t.match(/(?:前|之前)\s*([一二两三四五六七八九十百千万\d]+)\s*(?:天|日)/u)
        || t.match(/([一二两三四五六七八九十百千万\d]+)\s*(?:天|日)\s*(?:前|之前)/u);
      if (before) {
        const n = cnToNumber(before[1]);
        if (Number.isFinite(n) && n > 0) day -= n * DAY_MS;
      }
      return withTime(day);
    }
  }
  // ── v0.8.8b：补齐常见中文相对时间（覆盖率 52.2% → 更高的通用补全）──────
  // 判据原则：只用**通用中文表达**，不含任何语料专有词、不带具体人名地名。
  // 每条都对应一种常见说法，与某道具体题无关。
  //
  // ① 「本月/这个月/这月 + N号」——与裸日号同义，只是显式限定了月份
  {
    const thisMonthDay = t.match(/(?:本月|这个月|这月)\s*(\d{1,2})\s*[日号]/u);
    if (thisMonthDay) {
      const d = Number(thisMonthDay[1]);
      if (d >= 1 && d <= 31) {
        const base0 = new Date(now);
        // 回读校验（「2月30号」不存在 → 不猜）；bug1：时刻用 resolvedHour
        const date = safeLocalDate(base0.getFullYear(), base0.getMonth(), d);
        if (date) {
          date.setHours(resolvedHour, minute, 0, 0);
          return date.getTime();
        }
      }
    }
  }
  // ② 「过两天/过几天/这两天/隔天/隔几天」——口语化的「就在最近」
  {
    const vague = t.match(/(?:过|隔)([一二两三四五六七八九十百千万\d]+)\s*(?:天|日)/u);
    if (vague) {
      const n = cnToNumber(vague[1]);
      if (Number.isFinite(n) && n >= 0) return withTime(startOfDay(now) + Math.max(1, n) * DAY_MS);
    }
    // 「过几天」的「几」不在数字表里，单列一条（语义上等同于「不特定的最近数日」，取 3 天）
    if (/(?:过几天|隔几天)/u.test(t)) return withTime(startOfDay(now) + 3 * DAY_MS);
    if (/(?:过两天|这两天|隔天|过些日子|过阵子)/u.test(t)) return withTime(startOfDay(now) + 2 * DAY_MS);
  }
  // ③ 「隔一周/隔几周」「半个月后」
  {
    const halfMonth = t.match(/半个月\s*(?:后|之后|以后)?/u);
    if (halfMonth) return withTime(startOfDay(now) + 15 * DAY_MS);
    const vagueWeek = t.match(/(?:过|隔)([一二两三四五六七八九十百千万\d]+)\s*(?:周|星期|礼拜)/u);
    if (vagueWeek) {
      const n = cnToNumber(vagueWeek[1]);
      if (Number.isFinite(n) && n >= 0) return withTime(startOfDay(now) + Math.max(1, n) * 7 * DAY_MS);
    }
  }
  // ④ 「月初」「年底前」「明年」
  if (/月初/u.test(t)) {
    const base0 = new Date(now);
    // bug1：resolvedHour
    return new Date(base0.getFullYear(), base0.getMonth(), 1, resolvedHour, minute, 0, 0).getTime();
  }
  if (/年底|年末|年前/u.test(t) && !/春节前/u.test(t)) {
    const base0 = new Date(now);
    // bug1：resolvedHour
    return new Date(base0.getFullYear(), 11, 31, resolvedHour, minute, 0, 0).getTime();
  }
  // ── v0.8.8：补两种实测返回 null 的表达（A2）────────────────────────────
  // ① 裸日号：「28号不是要去复查嘛」——没有年份也没有月份。
  //    实测语料里这类都是「本月的某天」或「快到的某天」。
  //    策略：取「本月该日」与「下月该日」里**离 now 更近且不早于 now - 3 天**的那个。
  //    保守边界：只认 1–31 的合法日，且前面不能紧邻「月」（那是带月份的表达，前面分支已处理）。
  if (!/\d{1,2}\s*月/u.test(t)) {
    const bareDay = t.match(/(?:^|[^月\d])(\d{1,2})\s*[日号]/u);
    if (bareDay) {
      const d = Number(bareDay[1]);
      if (d >= 1 && d <= 31) {
        const base0 = new Date(now);
        const candidates = [];
        for (const offset of [0, 1]) {
          const year = base0.getFullYear();
          const month = base0.getMonth() + offset;
          const date = new Date(year, month, d, resolvedHour, minute, 0, 0);
          // 日号溢出（如 2 月 31 日）会被 JS 自动进位，检查回来
          if (date.getDate() === d) candidates.push(date.getTime());
        }
        if (candidates.length > 0) {
          const picked = candidates.find((ts) => ts >= now - 3 * DAY_MS) ?? candidates[candidates.length - 1];
          return picked;
        }
      }
    }
  }
  // ② 「下月」是「下个月」的口语省略。实测语料「她下月发工资就还我」返回 null。
  // v0.8.8：必须确认「下月」后面没有紧跟具体日号，否则会抢在「下个月10号」这种表达之前。
  if (/(?:下月|下个月)(?!\s*\d{1,2})/u.test(t) && !/下个?月\s*\d{1,2}/u.test(t) && !/\d{1,2}\s*[日号]/u.test(t)) {
    const date = new Date(now);
    // bug1：resolvedHour
    return new Date(date.getFullYear(), date.getMonth() + 1, Math.min(28, date.getDate()), resolvedHour, minute, 0, 0).getTime();
  }
  const nextWeek = t.match(/下周|下星期/u);
  if (nextWeek) {
    const rest = t.slice(t.indexOf(nextWeek[0]) + nextWeek[0].length);
    const weekday = weekdayFromText(rest);
    if (weekday !== null) return withTime(upcomingWeekday(now, weekday, "next"));
    return withTime(upcomingWeekday(now, 1, "next"));
  }
  // bug8：「本周X」= 本周内的那个周几（delta 可为负，可能已经过去），不是「顺延到下周」
  const thisWeek = t.match(/(?:本周|这周)([一二三四五六日天])/u);
  if (thisWeek) {
    const weekday = weekdayFromText(thisWeek[0].replace(/^(?:本周|这周)/u, ""));
    if (weekday !== null) return withTime(upcomingWeekday(now, weekday, "thisWeek"));
  }
  // bug9：裸「周X / 星期X」= 下一次出现（今天就是该周几时顺延到下周），不能落在过去
  const bareWeekday = t.match(/(?:周|星期|礼拜)([一二三四五六日天])/u);
  if (bareWeekday) {
    const weekday = weekdayFromText(bareWeekday[0]);
    if (weekday !== null) return withTime(upcomingWeekday(now, weekday, "nextOccurrence"));
  }
  if (/周末/u.test(t)) return withTime(upcomingWeekday(now, 6, "week"));
  if (/明年/u.test(t)) {
    const date = new Date(now);
    // bug1：resolvedHour
    return new Date(date.getFullYear() + 1, 0, 1, resolvedHour, minute, 0, 0).getTime();
  }
  if (hourMatch || cnHourMatch) return withTime(startOfDay(now));
  return null;
}

function metaOf(item) {
  return item && item.meta && typeof item.meta === "object" && !Array.isArray(item.meta) ? item.meta : {};
}

/**
 * 标记过期承诺：type=commitment、status=active、meta.status 未 done/cancelled/expired，
 * 且解析出的 dueAt + graceMs < now 的，置 meta.status="expired" 并记录 dueAt/expiredAt。
 * 解析不出的承诺**保持原样**（保守）。
 *
 * @param {import("./store.js").MemoryStore} store
 * @param {{ now?: number, graceMs?: number, dryRun?: boolean }} [options]
 * @returns {{expired: Array<{id: string, dueAt: number}>, pending: Array<{id: string, dueAt: number}>, noDue: string[]}}
 */
export function expireCommitments(store, options = {}) {
  const { now = Date.now(), graceMs = DEFAULT_GRACE_MS, dryRun = false } = options;
  const expired = [];
  const pending = [];
  const noDue = [];
  if (!store || typeof store.list !== "function") return { expired, pending, noDue };
  const commitments = store.list({ type: "commitment", status: "active", limit: 10000 });
  for (const item of commitments) {
    const meta = metaOf(item);
    const status = typeof meta.status === "string" ? meta.status : "open";
    if (status === "done" || status === "cancelled" || status === "expired") continue;
    const declared = Number.isFinite(meta.dueAt) ? meta.dueAt : typeof meta.due === "string" ? parseDueAt(meta.due, now) : null;
    const dueAt = Number.isFinite(declared) ? declared : parseDueAt(item.content, now);
    if (!Number.isFinite(dueAt)) {
      noDue.push(item.id);
      continue;
    }
    if (dueAt + graceMs < now) {
      expired.push({ id: item.id, dueAt });
      if (!dryRun) {
        store.update(item.id, {
          meta: { ...meta, status: "expired", dueAt, expiredAt: now, previousStatus: status },
        });
      }
    } else {
      pending.push({ id: item.id, dueAt });
      // v0.8.8（due_day 全 0% 的第三个根因）：**未到期的承诺也要把 dueAt 写回 meta**。
      //
      // 此前只有 expired 分支写了 dueAt，pending 只进返回值 —— 于是「还没到期」的承诺
      // 在 store 里始终没有 meta.dueAt，而渲染层 context.js:66 的判据正是
      // `Number.isFinite(meta.dueAt)`。结果：**恰好在到期之前的那段时间，渲染层永远看不到到期提示**，
      // 而 due_day 题问的正是「今天是不是该提醒」这一刻。
      //
      // 只在 dueAt 真的缺失时写回（避免每次 consolidate 都无谓重写相同值）。
      if (!dryRun && !Number.isFinite(meta.dueAt)) {
        store.update(item.id, { meta: { ...meta, dueAt } }, { touch: false });
      }
    }
  }
  return { expired, pending, noDue };
}

// ---------------------------------------------------------------------------
// store 级 consolidate
// ---------------------------------------------------------------------------

function activeItems(store) {
  try {
    return store.list({ status: "active", limit: 100000 }) || [];
  } catch {
    return [];
  }
}

/**
 * 清理低价值记忆：占位噪声（任意类型）+ 闲聊 episodic。
 * @param {import("./store.js").MemoryStore} store
 * @param {{ dryRun?: boolean, limit?: number }} [options]
 * @returns {{purged: number, ids: string[], placeholder: number}}
 */
export function purgeNoise(store, options = {}) {
  const { dryRun = false, counter = null } = options;
  const ids = [];
  let placeholder = 0;
  for (const item of activeItems(store)) {
    if (isPlaceholderNoise(item)) {
      ids.push(item.id);
      placeholder += 1;
      if (!dryRun) forgetNoCompact(store, item.id, "consolidate:placeholder-noise", counter);
      continue;
    }
    if (item.type !== "episodic") continue;
    if (!isLowValueChatter(item.content || item.summary || "")) continue;
    ids.push(item.id);
    // BUG-1：闲聊分支原先直接 store.forget，compactOnForget 为 true 时每条都触发一次整库重写，
    // 批量清理退化成 O(K×N) 磁盘 IO，且不计入 forgetCounter。改走 forgetNoCompact，与占位噪声分支一致。
    if (!dryRun) forgetNoCompact(store, item.id, "consolidate:low-value-chatter", counter);
  }
  return { purged: ids.length, ids, placeholder };
}

/**
 * 批量遗忘：这轮整理里关掉「遗忘即 compact」（v0.7.6，KIMI v0.7.5 体检 P1-3/成本）。
 *
 * 实测（合成库 2000 条、连续遗忘 40 条）：
 *   每条 forget 都立即 compact → 512 ms
 *   关掉后统一 compact 一次     → 61 ms（8.4×）
 * 整理一次可能遗忘几十条，逐条整库重写在大库上会变成明显长尾。
 *
 * 语义上安全：本轮结束时 compactStore 会统一 compact，历史行一定被重写掉。
 */
function forgetNoCompact(store, id, reason, counter) {
  if (counter && typeof counter === "object") counter.forgot = (counter.forgot || 0) + 1;
  const previous = store.compactOnForget;
  try {
    store.compactOnForget = false;
    return store.forget(id, reason);
  } finally {
    store.compactOnForget = previous;
  }
}

/** 统一 compact 的计数器：由 consolidateStore 创建、传入各阶段，避免模块级状态串调用。 */
function makeForgetCounter() { return { forgot: 0 } }

function evictionScore(item) {
  const importance = importanceOf(item);
  const access = Number.isFinite(item.accessCount) ? item.accessCount : 0;
  const lastAccess = Number.isFinite(item.lastAccess) ? item.lastAccess : 0;
  const typeWeight = item.type === "profile" || item.type === "relationship" ? 0.45 : item.type === "commitment" ? 0.35 : item.type === "episodic" ? -0.15 : 0;
  return importance * 0.6 + Math.min(1, access / 10) * 0.2 + (lastAccess > 0 ? 0.1 : 0) + typeWeight;
}

/**
 * P2：按事实槽位收敛状态（supersede）。同一 factKey 出现多个不同 factValue 时，
 * 保留 createdAt 最新的一条为 active，其余标 superseded（validTo/supersededBy）。
 * 同时把推断出的 factKey/factValue 回写到 meta，后续写入可快速判定。
 * @param {import("./store.js").MemoryStore} store
 * @param {{ now?: number, dryRun?: boolean }} [options]
 * @returns {{keys: number, superseded: Array<{id:string, by:string, key:string}>, inferred: number}}
 */
export function resolveFactState(store, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const dryRun = options.dryRun === true;
  const groups = new Map();
  for (const item of activeItems(store)) {
    // 画像、会话/阶段摘要这类**聚合视图条目**不参与事实槽位收敛。
    //
    // 2026-11-28（A/B 实测确认）：画像正文是「职业：… / 居住：…」标准槽位格式，
    // factOf() 能从中推断 factKey。若不跳过，整理器（consolidateStore → resolveFactState）
    // 一旦触发，就会把整条画像按 "consolidate:fact-state" 标成 superseded，
    // 之后 `status:'active'` 再也查不到 → 画像永久失效。
    //
    // 实测证据：只在入库侧（index.js 的 fact-key 路径）加保护后，画像覆盖率仅从
    // 26.1% 升到 39.3%，收尾时 autoProfile 条目仍是 superseded —— 漏的就是这一条。
    if (item?.meta?.autoProfile || item?.meta?.kind) continue
    const fact = factOf(item);
    if (!fact || !fact.key) continue;
    // 修复（第三轮 P1-3，会话隔离）：**不同 scope 的事实槽位绝不能互相取代**。
    //
    // 病灶：入库侧（index.js 的 addCandidate）明确跳过非 user:local 条目，
    // 而整理侧没有任何 scope 判断 —— 于是 `session:<id>`（工程会话）里一条偶然句子
    // 可以把 `user:local` 的个人事实标成 superseded。而取代它的条目在 user:local 的
    // 检索里根本不可见（searchScopes 不含那个 session），
    // 结果该事实从**所有会话**的记忆块里消失，且没有任何报错。
    // 实测：mem_...025（user:local / 居住地）被 mem_...027（session:work-session）取代。
    const scopeKey = scopeOf(item);
    const groupKey = scopeKey + '\u0000' + fact.key;
    const list = groups.get(groupKey) || [];
    list.push({ item, fact });
    groups.set(groupKey, list);
  }
  const report = { keys: 0, superseded: [], inferred: 0 };
  // group key 是 `scope\u0000factKey`（见上面的 scope 隔离修复），
  // 但写进 meta.factKey 的必须是**纯 fact key** —— 否则 meta 里会混进 scope 前缀，
  // 下游 factOf()/跨设备同步都会读到脏值。
  for (const [groupKey, entries] of groups) {
    const key = groupKey.includes('\u0000') ? groupKey.slice(groupKey.indexOf('\u0000') + 1) : groupKey
    if (!dryRun) {
      for (const entry of entries) {
        const meta = entry.item.meta && typeof entry.item.meta === "object" ? entry.item.meta : {};
        if (meta.factKey === key && meta.factValue === entry.fact.value) continue;
        try {
          store.update(entry.item.id, { meta: { ...meta, factKey: key, factValue: entry.fact.value } }, { touch: false });
          report.inferred += 1;
        } catch {}
      }
    }
    const byValue = new Map();
    for (const entry of entries) {
      const value = normalizeFactValue(entry.fact.value);
      const list = byValue.get(value) || [];
      list.push(entry);
      byValue.set(value, list);
    }
    if (byValue.size <= 1) continue;
    report.keys += 1;
    const ordered = entries.slice().sort((left, right) => (left.item.createdAt || 0) - (right.item.createdAt || 0));
    const keeper = ordered[ordered.length - 1];
    const keeperValue = normalizeFactValue(keeper.fact.value);
    const dropped = ordered.slice(0, -1).filter((entry) => normalizeFactValue(entry.fact.value) !== keeperValue);
    for (const entry of dropped) {
      report.superseded.push({ id: entry.item.id, by: keeper.item.id, key });
      if (!dryRun) store.supersede(entry.item.id, keeper.item.id, { at: now, reason: "consolidate:fact-state" });
    }
    if (!dryRun && dropped.length > 0) {
      const fresh = store.get ? store.get(keeper.item.id) : null;
      const meta = (fresh && fresh.meta) || (keeper.item.meta && typeof keeper.item.meta === "object") ? { ...(fresh?.meta || keeper.item.meta) } : {};
      const validFrom = Number.isFinite(ordered[0].item.meta?.validFrom)
        ? ordered[0].item.meta.validFrom
        : (ordered[0].item.createdAt || now);
      try {
        store.update(keeper.item.id, { meta: { ...meta, validFrom, factKey: key, factValue: keeper.fact.value, supersedes: dropped.map((entry) => entry.item.id) } }, { touch: false });
      } catch {}
    }
  }
  return report;
}

// ---------------------------------------------------------------------------
// 2026-11-28：已删除「分层摘要下沉」整层（原 distillSummaries）
//
// 原功能：把已被折叠（meta.rolledUpInto）的会话摘要逐行（换行 + 中文分号）拆开，
// 过滤闲聊/噪声后写成 semantic 条目，带 meta.distilledFrom 追溯源摘要，每库累计上限 200 条。
//
// 为什么删：M01 全量 A/B 实测，它与「用无精排分条目补满 kMax」（dynamicCutFill）合计 −3.40。
// 机制本身能工作（实测一次 run 生成 160 条 summary-distill 条目、源摘要正确标 distilled），
// 但摘要拆行后是**二次加工的句子**，质量参差，且会进入检索候选池与原始条目抢检索空间。
// 结论：当前实现下弊大于利，整层删除（.md 文档不改，历史记录保留在 FIX-ALL-RESULT.md 等）。
// ---------------------------------------------------------------------------

/**
 * P2：遗忘/衰减（选择性遗忘）。只动"老、没人用、不重要"的普通 episodic，
 * 会话/阶段摘要（meta.kind）与 profile/commitment 等状态型记忆一律豁免。
 * @param {import("./store.js").MemoryStore} store
 * @param {{ now?: number, maxAgeDays?: number, accessFloor?: number, importanceFloor?: number, dryRun?: boolean }} [options]
 * @returns {{decayed: number, ids: string[]}}
 */
export function decayEpisodes(store, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const maxAgeDays = Number.isFinite(options.maxAgeDays) ? Math.max(1, options.maxAgeDays) : 180;
  const accessFloor = Number.isFinite(options.accessFloor) ? options.accessFloor : 1;
  const importanceFloor = Number.isFinite(options.importanceFloor) ? options.importanceFloor : 0.5;
  const dryRun = options.dryRun === true;
  const ids = [];
  for (const item of activeItems(store)) {
    if (item.type !== "episodic") continue;
    if (item.meta && item.meta.kind) continue;
    // v0.6.7 衰减保护：评测里 45 天档通过率 67.7%（当天档 95.2%），差距 27.5 个百分点。
    // 除了摘要折叠，衰减也在吃掉「早期事实」。以下三类即使很老也不该被遗忘：
    //  1) 带绝对时间锚的约定（resolvedAt）——「哪天说好的」本身就是问题的一部分；
    //  2) 被引用过的（accessCount > 0）——已有 accessFloor 覆盖，这里再显式保留一次；
    //  3) 带实体/专名的长期事件——姓名、地点类事实复用率最高。
    if (Number.isFinite(item.meta?.resolvedAt) || item.meta?.keepLongTerm === true) continue;
    if (Array.isArray(item.entities) && item.entities.length >= 2) continue;
    const ageDays = (now - (item.createdAt || now)) / DAY_MS;
    if (ageDays < maxAgeDays) continue;
    if ((Number.isFinite(item.accessCount) ? item.accessCount : 0) > accessFloor) continue;
    if ((Number.isFinite(item.importance) ? item.importance : 0.5) >= importanceFloor) continue;
    ids.push(item.id);
    if (!dryRun) forgetNoCompact(store, item.id, "consolidate:decay", options.counter || null);
  }
  return { decayed: ids.length, ids };
}

/**
 * 执行一轮整理：清闲聊/占位噪声 → 事实状态收敛 → 合并重复 → 承诺过期 → 遗忘衰减 → 容量裁剪。
 * 只调用 store 的公开方法（list/update/forget），不写盘、不改其他模块。
 *
 * @param {import("./store.js").MemoryStore} store
 * @param {{
 *   now?: number, maxItems?: number, threshold?: number,
 *   crossType?: boolean, crossTypeThreshold?: number,
 *   purgeNoise?: boolean, dedupe?: boolean, expire?: boolean, cap?: boolean, dryRun?: boolean
 * }} [options]
 * @returns {{
 *   now: number, before: {total: number, active: number, byType: Record<string, number>},
 *   after: {total: number, active: number, byType: Record<string, number>},
 *   noise: {purged: number, ids: string[]},
 *   dedupe: {merged: number, groups: Array<{keepId: string, dropIds: string[], mergedImportance: number}>, removed: Array<{id: string, into: string, similarity: number}>},
 *   commitments: {expired: Array<{id: string, dueAt: number}>, pending: Array<{id: string, dueAt: number}>, noDue: string[]},
 *   capacity: {evicted: number, ids: string[]}
 * }}
 */
export function consolidateStore(store, options = {}) {
  const {
    now = Date.now(),
    maxItems = DEFAULT_MAX_ITEMS,
    threshold = DEFAULT_SIMILARITY_THRESHOLD,
    crossType = true,
    crossTypeThreshold = CROSS_TYPE_THRESHOLD,
    purgeNoise: doPurge = true,
    dedupe = true,
    resolveState = true,
    decay = true,
    decayAfterDays = 180,
    expire = true,
    cap = true,
    dryRun = false,
  } = options;
  if (!store || typeof store.list !== "function") throw new TypeError("consolidateStore requires a MemoryStore-like object");
  const before = typeof store.stats === "function" ? store.stats() : { total: 0, active: 0, byType: {} };

  const forgetCounter = makeForgetCounter();
  const noise = doPurge ? purgeNoise(store, { dryRun, counter: forgetCounter }) : { purged: 0, ids: [] };

  // P2：先把"同槽位不同值"的旧状态标 superseded，再做重复合并（顺序重要：
  // 否则 dedupe 可能把"旧值"当成重复合并掉，丢掉 validTo/supersededBy 的可追溯信息）。
  const state = resolveState ? resolveFactState(store, { now, dryRun }) : { keys: 0, superseded: [], inferred: 0 };

  let dedupeReport = { merged: 0, groups: [], removed: [] };
  if (dedupe) {
    const plan = dedupeItems(activeItems(store), { threshold, crossType, crossTypeThreshold });
    dedupeReport = { merged: plan.removed.length, groups: plan.groups, removed: plan.removed };
    if (!dryRun) {
      for (const merged of plan.kept) {
        if (!merged.meta || !merged.meta.mergedFrom || merged.meta.mergedFrom.length === 0) continue;
        store.update(merged.id, {
          importance: merged.importance,
          confidence: merged.confidence,
          entities: merged.entities,
          keywords: merged.keywords,
          accessCount: merged.accessCount,
          lastAccess: merged.lastAccess,
          meta: merged.meta,
        });
      }
      for (const drop of plan.removed) forgetNoCompact(store, drop.id, "consolidate:duplicate-of:" + drop.into, forgetCounter);
    }
  }

  const commitments = expire ? expireCommitments(store, { now, dryRun }) : { expired: [], pending: [], noDue: [] };
  const decayReport = decay ? decayEpisodes(store, { now, maxAgeDays: decayAfterDays, dryRun, counter: forgetCounter }) : { decayed: 0, ids: [] };

  const capacity = { evicted: 0, ids: [] };
  if (cap && Number.isFinite(maxItems) && maxItems > 0) {
    let active = activeItems(store);
    if (active.length > maxItems) {
      const removable = active
        .slice()
        .sort((a, b) => evictionScore(a) - evictionScore(b) || (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
      const overflow = active.length - maxItems;
      for (const item of removable.slice(0, overflow)) {
        capacity.ids.push(item.id);
        if (!dryRun) forgetNoCompact(store, item.id, "consolidate:capacity", forgetCounter);
      }
      capacity.evicted = capacity.ids.length;
    }
  }

  // v0.7.6（KIMI v0.7.5 体检 P1-3）：本轮所有遗忘都用了 forgetNoCompact，
  // 这里统一 compact 一次把它们落盘到底。否则 tombstone 只在内存里，
  // 磁盘上历史行仍含原文 —— 等于「整理时以为删了，其实没删」。
  let compacted = false;
  let compactError = null;
  if (!dryRun && forgetCounter.forgot > 0) {
    try { if (typeof store.compact === "function") { store.compact(); compacted = true } } catch (error) {
      compactError = String((error && error.message) || error);
    }
  }

  const after = typeof store.stats === "function" ? store.stats() : { total: 0, active: 0, byType: {} };
  return { now, before, after, noise, state, dedupe: dedupeReport, commitments, decay: decayReport, capacity, compacted, compactError };
}