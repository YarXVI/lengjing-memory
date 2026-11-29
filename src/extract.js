/**
 * extract.js — 规则式记忆候选抽取（中文为主，不调用 LLM）。
 * 契约：M0-CONTRACT.md extract.js 一节；M1 扩为按类别 + 常见句式的规则表。
 */

import { tokenize } from "./tokenize.js";
import { splitClauses, subjectOf, resolveRelativeTime, isConditional } from "./clauses.js";

const MAX_CANDIDATES = 3;
/** 单条消息的候选上限：按"分句抽取"后的实际情况放宽（可用配置覆盖）。 */
const MAX_CANDIDATES_HARD_CAP = 12;
const MAX_SUMMARY_CHARS = 120;
const MAX_CONTENT_CHARS = 1000;
const MAX_ENTITIES = 8;
/** 小句超过该长度时才按话语标记再切（短句不再切，避免把一句话切碎成噪声）。 */
const CLAUSE_SOFT_MAX = 40;

const TIME_WORD_SOURCE =
  "(?:赶早|明早|明晚|今晚|今天|明天|后天|大后天|昨天|前天|上周[一二三四五六日天]?|本周[一二三四五六日天]?|这周[一二三四五六日天]?|下周[一二三四五六日天]?|周末|下个月|下下个月|这个月|月底|年底|明年|中午|早上|上午|下午|晚上|凌晨|\\d{4}[-/年]\\d{1,2}[-/月]\\d{1,2}[日号]?|\\d{1,2}月\\d{1,2}[日号]|[一二三四五六七八九十]{1,3}月[一二三四五六七八九十]{1,3}[日号]|\\d{1,2}[点时](?:\\d{1,2}分|半)?)";
// v0.8.8：「时间锚 + 待办 + 未完体」的结构判据（用于把到期类事实归为 commitment）。
// 与内容黑名单无关 —— 任何领域只要满足这三条结构都能命中。
// v0.8.11 收紧：**只认未来指向的时间锚**。
//
// 为什么去掉「今晚/今天/今早」：实测（M01 建库到 cutoff 3607）走新召回路后，
// 「今晚又要去上夜班，想想就烦得慌」「我一想到今晚又要去上那个夜班就浑身不得劲」
// 这类**当下叙事**被 A1 判成到期承诺，解析出 dueAt=今天，
// 于是抢占了「未完成承诺」段的 3 个名额，把真正的待办（12月1日去政务中心培训）挤到后面。
//
// 结构区分：当下叙事用「今晚/今天」，未来安排用「下周/下月/月底/明天/后天/N号」——
// 前者不是「到期提醒」的候选，后者才是。这不是内容词表，是时间指向的语法差异。
// 「这周X」要保留：它可能指向未来（「这周四下午我要去银行」= 还没到），
// 与「今晚」不同 —— 后者是当下。判据是「周内具体某天」而不是「今天」。
const COMMIT_TIME_ANCHOR_RE = /(下周[一二三四五六日天]?|这周[一二三四五六日天]|下个?月|月底|月初|明天|后天|大后天|明早|明晚|周末|春节前|元宵前|\d{1,2}\s*月\s*\d{1,2}\s*[日号]|\d{1,2}\s*[日号]|\d+\s*天后|一周内)/u;
// v0.8.8：TODO 必须覆盖「去 + 地点 + 动作」（「去区政务中心培训」没有「要去」二字）。
// 判据仍是结构：移动动词 + 具体动作，不是内容词表。
//
// v1.0：补三类实测漏网（M01 真库逐题核对，「19 条证据完全没入库」里占 3 条）：
//   ① 还债对象写成代词 ——「小雅那六十我发工资就还**她**」；旧式只认 钱|我|回去|给。
//   ② 跑腿/跑一趟 ——「行，这周日我自己**跑一趟**，看到底开不开」；旧式只认「去+动作」。
//   ③ 自我约束（戒/停/不再）——「这周**戒**冰奶茶，这周日之前谁劝我都不喝」；
//      这是**到期类**最典型的素材（有明确截止日、有可验证行为），旧式一律漏。
const COMMIT_TODO_RE = /(要去|得去|该去|去[^，。；]{0,12}(?:培训|开会|报到|面试|考试|复查|体检|办|办卡|领|取|送|参加)|提醒|别忘了|答复|回复|还[^，。；]{0,4}(?:钱|我|回去|给|她|他|你|人家)|交给|提交|报到|复查|体检|面谈|面试|考试|截止|约好|预约|[跑走去来][^，。；]{0,2}一趟|去[^，。；]{0,6}(?:看看|问问|确认|打听|瞅瞅)|(?:戒|停|不许|不(?:能)?再)|不(?:再)?(?:喝|吃|买|碰|抽|熬)|(?:快递|包裹|外卖|货)[^，。；]{0,8}(?:到|送到|到货|送达|寄到)|(?:到|送到|寄到|发到)[^，。；]{0,4}(?:驿站|菜鸟|丰巢|代收点))/u;
// v1.0：债务/归还的结构信号。补这一条是因为「无时间锚的欠还」不满足上面两条分支
// （时间锚 + TODO），于是「欠小雅六十」这类事实整条不入库 —— 而它是 implicit 题的标准证据形态。
// 只认「欠/还/借 + 数额或人」的结构，不认「还不/还有/还好」这类虚词搭配。
// v2.2：两种形态都认 ——
//   ①「还/借/欠」在前：「还她六十」「借了小周五十」
//   ②「还/借/欠」在后：「阿岚，二百，二月一号还」（口语里账目先写、动词收尾）
const DEBT_RE = /(?:(?:欠|还|借)[^，。；!?！？]{0,8}(?:[一二三四五六七八九十百千万两半\d]+|[她他你咱]|钱|块|毛|元)|(?:[一二三四五六七八九十百千万两半\d]+|[她他你咱])[^，。；!?！？]{0,10}(?:欠|还|借)(?=[，。；!?！？\s]|$))/u;
const COMMIT_DONE_RE = /(已经|搞定了|弄好了|办完了|去过了|办好了|修好了|完成了|还完了)/u;

// ────────────────────────────────────────────────────────────────
// v1.0.8（缺陷 6）：**省略主语的我方安排**结构判据。
//
// 病灶（8 句构造测试实测）：真实闲聊里最常见的一类事实是「省掉主语的我方安排」——
//   「跟小雅说周日去看展」「给李工回个邮件」「和室友阿凯一起去看电影」「周日去看展」
// 四句全部 0 命中，因为既有规则的入口都要求「我」：
//   · commitment 要求「时间锚 + 待办动词」，这四句里只有「周日去看展」带锚；
//   · appointment 要求长度 ≥8 且有机构地名或「我+要/得」；
//   · episodic 要求完成体「了」+ 时间锚 —— 未来安排天然没有「了」；
//   · profile 系列一律要求「我……」。
// 结果：**「打算去做的事」整类不入库**，而它恰恰是陪伴场景里最该被记住的东西。
//
// 判据只看**结构**（不含任何人名表、地名表、语料专有词），四条同时成立：
//   ① 句子里**没有**第一/第二/第三人称代词 —— 有代词的交给既有规则，
//      这样绝不会把「她要去看电影」「你要不要来」记到用户头上；
//   ② 没有完成体（了/过）、没有否定（不/没/别）、没有问号、没有句末语气词 ——
//      闲聊（「今天天气不错」「我有点累」）、评价、反问全部挡在门外；
//   ③ 骨架是二者之一：
//      (a) 未来指向的时间锚 + 动作（「周日去看展」「月底交房租」）；
//      (b) 对象引入词（给/跟/和/约/找）+ 具体对象 + 动作（「给李工回个邮件」）；
//   ④ 长度 5–40 字（更短的没有信息量，更长的多半是叙事）。
//
// 与 commitment 规则**同 type**：同一句被两条规则同时命中时，
// extractCandidates 的 type|summary 去重会天然合并，不会产出重复条目。
// ────────────────────────────────────────────────────────────────

/**
 * 未来指向的时间锚。
 * 只认指向未来的说法：「今天/昨天/今晚」这类**当下叙事**不算 —— 与 v0.8.11
 * 给 COMMIT_TIME_ANCHOR_RE 定下的判据一致。
 * 裸周几（「周日」）单独补一支：中文里裸周几默认指向**即将到来的那一天**；
 * 前面带「上」时排除（「上周五」是过去）。
 */
const BARE_TIME_ANCHOR_RE =
  /(?:下周[一二三四五六日天]?|这周[一二三四五六日天]|下个?月|月底|月初|明天|后天|大后天|明早|明晚|周末|春节前|元宵前|\d{1,2}\s*月\s*\d{1,2}\s*[日号]|(?<!\d)(?!0?0)(?:0?[1-9]|[12]\d|3[01])\s*[日号]|[一二三四五六七八九十]{1,2}\s*[日号]|\d+\s*天后|一周内|(?<![上前后])[周星期礼拜][一二三四五六日天])/u;

/**
 * 「要去做」的动作。
 * 单字动词在这里是安全的：它必须与上面的锚或对象引入词共现才生效。
 * 「看(?!好|来|上)」「听(?!好|说)」排除「好看/看来/听说」这类评价与虚化搭配。
 */
const BARE_ACTION_RE =
  /(?:去|回|参加|报名|报考|考试|面试|体检|复查|开会|见|看(?!好|来|上)|听(?!好|说)|买|卖|送|取|交|办|做|跑|约|找|问|说|讲|发|打|寄|带|订|付|转|还|借|学|练|上课|上班|出差|旅行|旅游|搬家|领|拿|装|修|换|租|退|填|签|预约|挂号|复诊|培训|进修|聚会|聚餐|出游)/u;

/** 对象引入词 + 具体对象（2–6 个汉字，人名/称谓/关系都落在这个区间）。 */
// 「找」的负向断言：「找到/找不/找回来」是动词短语，不是「找某人」。
const BARE_OBJECT_HEAD_RE = /(?:给|跟|和|约了?|找(?!到|不|回|出|上|下|来|去|着|过))\s*([\u4e00-\u9fff]{2,6})/u;
/** 句首版本（同上两条，加 ^ 锚定）。 */
const BARE_TIME_ANCHOR_AT_HEAD_RE = new RegExp("^" + BARE_TIME_ANCHOR_RE.source.replace(/^\^/, ""), "u");
const BARE_OBJECT_HEAD_AT_HEAD_RE = /^(?:给|跟|和|约了?|找(?!到|不|回|出|上|下|来|去|着|过))\s*([\u4e00-\u9fff]{2,6})/u;

/** 句首主语：有主语的句子不归这条规则（既有规则负责）。 */
const BARE_SUBJECT_HEAD_RE = /^(?:我|俺|咱|你|您|他|她|它|他们|她们)/u;
/**
 * 句中第一人称（v3.17.1，评测实测新增）。
 *
 * 病灶（32 条实测产物逐条复核）：BARE_SUBJECT_HEAD_RE 只挡**句首**的「我」，
 * 于是「周五下午…张姐趴桌上打盹，**我**盯着屏幕数档案盒」「周五那顿饭**我**还在回味呢」
 * 「约**我**去面皮店坐坐」这类句子被判成「无主语安排」抽了出来 —— 它们明明有主语，
 * 只是主语不在句首。凡句中带第一人称，就说明这是用户自己在讲，交给既有规则。
 */
const BARE_SELF_PRONOUN_RE = /(?:^|[^其])(?<!(?:让|叫|派|给|由|要))我|^俺|^咱/u;
/**
 * 描述性重复（v3.17.1）：明天**还得**早起 / **还得**上班 / **还得**接着搬档案。
 *
 * 判据：这些句子在说「明天又得重复同一件事」，是**状态描述**不是**安排**。
 * 真正的安排形如「明天要去参加培训」「下周末去买条鱼」—— 有新增动作，不是重复旧动作。
 * 「还得/又要/仍然/照旧/依旧/还是…」都是重复标记。
 */
const BARE_REPEAT_RE = /(?:还得|又要|仍然|仍旧|照旧|依旧|应该还是|估计又|还是这堆|还是那个)/u;
/**
 * 「留后手 / 掂量」类空话（v3.17.1）：约个饭**都得留个后手**。
 * 这类句子只有抽象名词，没有可核对的受事与动作落点，本质是感慨不是安排。
 */
const BARE_VAGUE_RE = /(?:留个?后手|掂量掂量|留个?念想|看看情况|再说吧|看情况)/u;
/**
 * 半段拼接（v3.17.1）：明天**弄完后天交**。
 * 「A 完 B 交」在缺主语时多半是从长句里切出来的施工/流程片段，不是生活安排。
 */
const BARE_PROCESS_RE = /(?:弄完|做完|写完|干完|搞完)(?:再|就|后|然后)?[^，。；]{0,6}(?:交|报|发|给)/u;
/**
 * 残句：以「去 + 单字动词」结尾且后面没有受事（「这周三下班去扛」）。
 * 完整的安排一定带受事（去扛**什么**），残句只剩光秃秃的动词。
 */
const BARE_BARE_VERB_TAIL_RE = /(?:去|去把|帮他|给她)(?:扛|弄|搞|办|干|整|拿|带|放|收|装|修|换|跑|走)[，。；\s]*$/u;
/**
 * 对话动词「说」（v3.17.1）：周四**说**手机充电一插就进 / 周**五说**无线网老掉线。
 *
 * 病灶：BARE_ACTION_RE 为了覆盖「跟小雅**说**周日去看展」引入了单字「说」，
 * 于是「周四说……」这类**转述**也被命中。区分方法：安排形态里「说」后面跟的是
 * 内容（说周日去看展），转述形态里「时间词 + 说」紧邻（周四说、周五说、周三说）。
 * 只挡「时间锚 + 说」的紧邻形态，不挡「跟某人说」。
 */
const BARE_TIME_THEN_SAY_RE = /(?:周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|明天|后天|这周|下周|月底|月初|周末)(?:下午|上午|晚上|中午)?[，、\s]*说/u;
/**
 * 过去指向的补充词（v3.17.1）：「以前」「从前」「那年」「那次」「当时」「那阵」。
 * BARE_PAST_MARK_RE 只覆盖昨天/前天/上周，「以前下夜班那感觉」漏了过去。
 */
const BARE_PAST_EXTRA_RE = /(?:以前|从前|那年|那次|当时|那阵|那会儿|那年头)/u;
/**
 * 残句特征（v3.17.1）：周日**见的那个** / 明天**应该还是这堆**。
 * 「…的 + 指示词」是名词短语的尾巴，不是完整句子。
 */
const BARE_FRAGMENT_RE = /(?:的(?:那个|这个|那些|这些|人|事|话)|了$|那位|那位子)$/u;
/**
 * 段首**第三人称叙述者**：「用户…」「主人…」「对方…」。
 * 这类文本不是用户本人的口述，而是摘要/归类出来的第三人称转述 ——
 * 抽取侧的既有规则也一律不认它们，这里同样不接（否则「用户周末去爬山」会被记成"我的安排"）。
 */
const BARE_NARRATOR_HEAD_RE = /^(?:用户|主人|对方|对方用户|该用户)/u;
/**
 * 过去指向的时间标记。
 * BARE_TIME_ANCHOR_RE 里的裸周几只保证「不是上周」，但「昨天跟客户开会」这种
 * **过去叙事**同样不该被当未来安排 —— 它另有 episodic 规则负责。
 */
const BARE_PAST_MARK_RE = /(?:昨天|前天|上周|上个星期|上礼拜|上周[一二三四五六日天]|大前天|前天|昨儿|昨晚|今早(?=.*[去看听买回发]))/u;
/** 句中出现的第二/第三人称代词：一律放弃（不把别人的事记到用户头上）。「其他」的「他」不算。 */
const BARE_PERSON_PRONOUN_RE = /(?:你们|他们|她们|(?<!其)他|她|它|你|您)/u;
/** 完成体 / 否定 / 句末语气词 / 评价词：闲聊与反问的结构特征。 */
const BARE_DONE_RE = /(?:了|过|已经|搞定|完事)/u;
/**
 * 「结果补语 + 的」是**已然的定语**（「修好的耳机」「退掉的衣服」）。
 * 无主语的时间锚句话里出现它，多半是在叙述**已经发生**的事，而不是待办
 * （「周四快递把修好的耳机送到门卫」= 已经到了，后面接「我下班顺手拿了」）。
 */
const BARE_PERFECT_ATTR_RE = /(?:好|完|成|到|掉)的[\u4e00-\u9fff]/u;
const BARE_NEGATION_RE = /(?:不|没|别|甭)/u;
// 「呗」加负向断言：它是语气词，但**「花呗/白条」是名词** —— 「月底还花呗」曾被这条误杀。
const BARE_TAIL_PARTICLE_RE = /(?:吧|啊|(?<!花)呗|哈|哦|嘛|呢|呀|啦|喽|唉|哎)[。！!…~]*$/u;
/**
 * 句末「的」= 已完成/已确认的叙述（「12月4日交的」「昨天回的」），不是待办。
 * 句末残留的标点/引号表示这段是从长文本里切出来的半句（「应解析到 28 号:」），同样不接。
 */
const BARE_FINISHED_TAIL_RE = /的$/u;
const BARE_RESIDUAL_PUNCT_RE = /^[-—•·\s]|[:：」』"”][^。！？!?]*$|[（(]?(?:episodic|semantic|commitment|profile)[,，)]/u;
const BARE_EVALUATION_RE = /(?:好看|好听|好玩|不错|挺好|真棒|厉害|辛苦|累|舒服|可惜|遗憾|没劲)/u;
/**
 * 习惯/偏好标记：「平时喜欢在周末去山里徒步」「我习惯周三健身」。
 * 这是**长期习惯**（profile/procedural），不是「这周日去看展」这种一次性安排；
 * 两者的存储与召回语义不同，混在一起会让「下周有没有安排」被旧习惯淹没。
 */
const BARE_HABIT_RE = /(?:平时|平常|通常|一般|总是|经常|常常|习惯|喜欢|爱好|爱看|爱听|爱喝|爱吃|每天都|每天)/u;
/**
 * 工程/技术文本标记。
 * 这类文本（代码、日志、版本号、测试描述）里的「明天/到/给/换」是普通词，不是生活安排；
 * 与 numeric_fact / progress_state 已有的那套守卫同一理由 —— 工程指令不属于生活记忆。
 * 判据是**字符形态**（ASCII 词、括号、斜杠、日期短横），不是内容黑名单。
 */
const BARE_TECHNICAL_RE = /(?:[A-Za-z]{2,}|[/\\]|[（）()\[\]【】]|\d{1,2}-\d{1,2})/u;
/** 对象引入词后面如果是时间词，那不是「某人」，是「星期一起」这类误切。 */
const BARE_OBJECT_TIME_RE = /(?:给|跟|和|约了?|找(?!到|不|回|出|上|下|来|去|着|过))\s*[周星期礼拜天日]/u;
/** 邀约/提议标记：「要不周末去看展？」「咱们走一个？」是商量，不是既定安排。 */
// 邀约/提议标记：「要不周末去看展？」「周日去看展，怎么样？」是商量，不是既定安排。
// 除了语气词式的「怎么样」，还要收「好吗/行吗/好不好/可以吗/你说呢/如何」这类
// 句末征询 —— 它们同样是**向对方征询**的结构标记，不是陈述。
const BARE_INVITATION_RE = /(?:咱们|要不|要不要|合计一下|怎么样|你觉得|好吗|行吗|好不好|行不行|可以吗|你说呢|如何|成吗|对不对)/u;
/**
 * 疑问词（结构判据，不是内容判据）。
 * 切句时「。！？；」会被丢掉，于是「周末去哪玩」这类**不带问号**的提问
 * 会以陈述的形态进来；这里按疑问词出现位置一律排除。宁可漏抽，不可误抽。
 */
const BARE_INTERROGATIVE_RE = /(?:什么|啥|哪|几点|几个|几号|谁|怎么|为什么|多少|如何|是否|吗)/u;

const TIME_WORDS_RE = new RegExp(TIME_WORD_SOURCE, "u");
const DATE_ENTITY_RE = new RegExp(TIME_WORD_SOURCE, "gu");

const SENTENCE_SPLIT_RE = /[。！？!?\n；;]+/u;
// 破折号/省略号也要切：中文口语常把「——」当句界（「…才作数——昨天纪要发了没」）。
// 不切的话，后半句的疑问会被吞进整句，导致整条被当成陈述入库。
const DASH_SPLIT_RE = /[—–]|[.…]{2,}/u;
const EXPLICIT_KEYWORDS = ["请记住", "记住", "记一下", "记下", "别忘了", "别忘记", "记得"];

// 疑问句/追问不应被当成事实记忆；显式“记住”不套此过滤。
const INTERROGATIVE_RE = /[?？]|什么|啥|哪[里儿个些]|多少|几点|几个|谁|怎么|为什么|如何|是否|吗/u;

/**
 * v1.0：疑问过滤的**修辞豁免**。
 *
 * 病灶（逐题核对时发现）：INTERROGATIVE_RE 只看「有没有疑问词」，不看「是不是在问」。
 * 实测被误杀的证据：
 *   · 「这周日之前**谁**劝我都不喝」（M01 轮 1633，到期类承诺 → 整条没入库）
 *   · 「**什么**时候都行，你定」「**哪**天都成」「我**什么都**不想吃」（让步/泛指）
 *
 * 判据是**句法结构**，不是词表：疑问词落在「不管/无论/随便/任何…」「谁都/什么也/哪天都」
 * 这类让步或周遍结构里时，它不是提问。真正的疑问句里疑问词承担疑问焦点（「我生日是几号」），
 * 不会带「都/也」或「不管」。
 *
 * 边界：带问号的句子一律仍判疑问（第一分支不参与豁免的判定顺序由调用方保证 ——
 * 见 runRules 里 interrogative 的两段判断）。
 */
const INTERROGATIVE_RHETORIC_RE = /(?:不[管论]|无论|随便|任何)[^，。；!?！？]{0,8}(?:谁|什么|哪[里儿个些]|几[点时个天])|(?:谁|什么|哪[里儿个些]|几[点时个天])[^，。；!?！？]{0,4}(?:都|也)(?:不|没|别|会|要|行|成|好|算|劝|说|来|去)/u;

const FAMILY_RELATIONS =
  "妈|妈妈|母亲|爸|爸爸|父亲|哥|哥哥|姐|姐姐|弟|弟弟|妹|妹妹|爷爷|奶奶|外公|外婆|姥姥|姥爷|儿子|女儿|老公|老婆|爱人|对象|男朋友|女朋友|室友|闺蜜|发小|朋友|同事|老板";

const PET_TYPES =
  "猫咪|猫猫|猫|狗狗|小狗|狗|仓鼠|兔子|兔兔|鹦鹉|鸟|金鱼|鱼|乌龟|龟|蜥蜴|蛇|羊驼|龙猫|柯基|柴犬|金毛|泰迪|橘猫|布偶猫";

const JOB_TITLES =
  "工程师|程序员|设计师|产品经理|项目经理|经理|老师|教师|医生|护士|律师|会计|学生|研究生|博士|销售|运营|客服|厨师|司机|编辑|记者|警察|公务员|摄影师|画师|作家|研究员|架构师|分析师";

const NAME_STOPWORDS = new Set(["什么", "啥", "谁", "哪里", "哪儿", "名字", "什么名字", "啥名字", "我", "你", "他", "她", "它"]);
const PLACE_STOPWORDS = /^(?:哪里|哪儿|什么地方|哪座城市|什么城市)/u;

function clip(text, max) {
  const value = String(text).replace(/\s+/gu, " ").trim();
  if (value.length <= max) return value;
  return value.slice(0, max - 1) + "…";
}

function cleanClause(text) {
  return String(text)
    .replace(/^[「『"'“”‘’]+/u, "")
    .replace(/^[，,：:、\s]+/u, "")
    .replace(/^一下/u, "")
    .replace(/^[，,：:、\s]+/u, "")
    .replace(/[」』"'“”‘’].*$/u, "")
    .replace(/[，,：:、。；;！？!?\s]+$/u, "")
    .trim();
}

function cleanName(raw) {
  const value = String(raw)
    .replace(/(喜欢|讨厌|习惯|偏好|住在|来自|今年|是|在).*$/u, "")
    .split(/[的，,。！？!?了也很和跟与\s]/u)[0];
  return value.trim().slice(0, 12);
}

function stripSentence(text) {
  return String(text).replace(/\s+/gu, " ").trim();
}

/**
 * 直呼式称呼：「跟小雅说」「和老周约了」「给李工回」「找房东确认」。
 * 只取「介词/动词 + 2~3 个汉字 + 言语/交往动词」这一结构。
 * 这是通用句式（任何对话都会用），**不是**某份语料的人名表 —— 不能靠枚举名字来做。
 */
const CALL_NAME_RE = /(?:和|跟|给|对|约了?|找了?|碰见|见到|遇到)([\u4e00-\u9fff]{2,3})(?=[说聊约发问打去到过来还]|吃饭|见面|电话)/gu;
/** 以代词/助词/副词/量词开头的一律不是人名（「我说」「你说」「了跟你」「还跟他」「这周末」）。 */
const CALL_NAME_STOP_PREFIX = /^[我你他她它您的了是有在就不没别和跟对给还也都很太更最再又刚正将把被让使这那哪谁啥几多某每]/;

function extractEntities(text) {
  const entities = [];
  const add = (value) => {
    const entity = String(value).trim();
    if (entity && !entities.includes(entity) && entities.length < MAX_ENTITIES) entities.push(entity);
  };
  const addName = (raw) => {
    const name = cleanName(raw);
    if (name && !NAME_STOPWORDS.has(name)) add(name);
  };

  const name = text.match(/(?:我叫|我的名字(?:是|叫)?|我名字(?:是|叫)?)\s*[：:]?\s*([A-Za-z\u4e00-\u9fff·]{1,20})/u);
  if (name) addName(name[1]);

  // 家人/朋友/宠物的名字：“我妈叫王秀兰”“一只猫叫年糕”“名字叫可乐”。
  const anyName = text.match(/(?:叫|名叫|名字叫)\s*([A-Za-z\u4e00-\u9fff·]{1,12})/u);
  if (anyName) addName(anyName[1]);

  const job = text.match(new RegExp(`我(?:是|做)(?:一名|一个|一位)?([^，,。；;！？!?]{1,12}?)(?:${JOB_TITLES})`, "u"));
  if (job) add(job[1]);

  // 时间词**不进 entities**：时间词是限定词，不是实体，它有自己的落点（meta.timePhrase，见本文 140 行）。
  // 旧实现把 DATE_ENTITY_RE 的命中全塞进 entities，拿真实库统计：entities 的 51% 是
  // 「今天/明天/下午/晚上」这类词，真正的人名一个都没有 —— 字段名与内容不符。
  // entities 在词面检索里带 2x 权重（retrieve.js FIELD_WEIGHT），把时间词放进来等于给
  // 「今天」这种全库高频词加倍，区分度为零。需要时间就读 meta.timePhrase / meta.resolvedAt。

  // 直呼式称呼：旧实现只认「叫/名叫」句式，「跟小雅说周日」这种一个都抽不到。
  for (const match of text.matchAll(CALL_NAME_RE)) {
    const candidate = match[1];
    if (candidate && !CALL_NAME_STOP_PREFIX.test(candidate) && !NAME_STOPWORDS.has(candidate)) add(candidate);
  }

  const placeWithVerb = text.match(
    /(?:在|去|到)(?:了)?([\u4e00-\u9fff]{2,8})(?:住|工作|上班|上学|生活|玩|旅行|出差|吃饭|见面)/u,
  );
  if (placeWithVerb) add(placeWithVerb[1]);
  else {
    const placeAtEnd = text.match(/(?:在|去|到)(?:了)?([\u4e00-\u9fff]{2,6})(?=[，,。、；;]|$)/u);
    if (placeAtEnd) add(placeAtEnd[1]);
  }
  const residence = text.match(/我(?:家)?(?:现在|目前)?(?:住在|搬到|搬家到|定居在|定居)([^，,。；;！？!?]{2,12})/u);
  if (residence && !PLACE_STOPWORDS.test(residence[1])) add(residence[1]);
  const childhood = text.match(/我小时候(?:是)?(?:在|住在|生活在)([^，,。；;！？!?]{2,12}?)(?:长大|生活|上学)/u);
  if (childhood) add(childhood[1]);
  const trip = text.match(/(?:去|到|飞往)([^，,。；;！？!?]{2,10}?)(?:出差|旅行|旅游|开会|玩)/u);
  if (trip) add(trip[1]);

  for (const match of text.matchAll(/\d{4,30}/gu)) add(match[0]);
  for (const match of text.matchAll(/\b[A-Z][A-Za-z0-9_]{1,19}\b/gu)) add(match[0]);
  return entities;
}

function makeCandidate({
  content,
  summary,
  type,
  importance,
  confidence,
  rule,
  sessionId,
  now,
  extra = {},
  subject = null,
  sourceKind = "user",
}) {
  const cleaned = stripSentence(content).slice(0, MAX_CONTENT_CHARS);
  if (!cleaned) return null;
  const summaryText = clip(summary || cleaned, MAX_SUMMARY_CHARS);
  if (!summaryText) return null;
  const meta = { rule, extractedAt: now, ...(extra || {}) };
  // 主体归属：谁的事，决定检索/渲染时怎么读（不把别人的事记到用户头上）。
  // 规则可以用 extra.subject 显式覆盖（例如助手的消息里在转述第三方的属性）。
  const explicitSubject = extra && typeof extra.subject === "string" ? extra.subject : "";
  if (!explicitSubject && subject && subject.kind && subject.kind !== "unknown") {
    meta.subject = subject.kind;
    if (subject.label) meta.subjectLabel = subject.label;
  }
  // 相对时间归一化：把"明晚/下周三/三天后"钉到绝对时间，否则几天后无法解释。
  const time = resolveRelativeTime(cleaned, now);
  if (time) {
    meta.timePhrase = time.phrase;
    meta.resolvedAt = time.at;
  }
  return {
    type,
    content: cleaned,
    summary: summaryText,
    entities: extractEntities(cleaned),
    keywords: tokenize(cleaned).slice(0, 10),
    importance,
    confidence,
    source: { kind: sourceKind, ref: sessionId || "" },
    meta,
  };
}

function matchExplicitRemember(sentence) {
  for (const keyword of EXPLICIT_KEYWORDS) {
    let index = sentence.indexOf(keyword);
    while (index !== -1) {
      const before = index > 0 ? sentence[index - 1] : "";
      const after = sentence.slice(index + keyword.length);
      const isRecall = /[我你他她它]/u.test(before) || /^(了|过|吗|呢|啊|吧)/u.test(after);
      if (!isRecall) {
        const content = cleanClause(after);
        if (content.length >= 2) return { keyword, content };
      }
      index = sentence.indexOf(keyword, index + 1);
    }
  }
  return null;
}

/**
 * 规则表：每条规则 = 识别类别 + 常见句式，命中后产出 0/1 条候选。
 * 顺序 = 优先级；同一句若有多个规则产出相同 summary，只保留最靠前的一条。
 */
const RULES = [
  {
    name: "allergy",
    type: "profile",
    importance: 0.9,
    confidence: 0.85,
    match(text) {
      const allergy = text.match(/我对([^，,。；;！？!?]{1,20})过敏/u);
      return allergy ? { summary: text } : null;
    },
  },
  {
    name: "family_relation",
    type: "profile",
    importance: 0.8,
    confidence: 0.85,
    match(text) {
      const family = text.match(
        new RegExp(
          `我(?:的)?(?:${FAMILY_RELATIONS})(?:以前|现在|曾经|曾|一直|也|还|后来)?(?:叫|名叫|名字叫|名字是|是)\\s*([A-Za-z\\u4e00-\\u9fff·]{1,12})`,
          "u",
        ),
      );
      // “我妈叫我回家吃饭”这类不是名字：名字里出现代词/疑问词时放弃。
      if (!family || /^[我你他她它啥谁哪]/u.test(family[1]) || NAME_STOPWORDS.has(family[1])) return null;
      return { summary: text };
    },
  },
  {
    name: "residence",
    type: "profile",
    importance: 0.85,
    confidence: 0.85,
    match(text) {
      const residence = text.match(/我(?:家)?(?:现在|目前)?(?:住在|搬到|搬家到|定居在|定居|住)([^，,。；;！？!?]{2,12})/u);
      if (!residence || PLACE_STOPWORDS.test(residence[1])) return null;
      return { summary: text };
    },
  },
  {
    name: "birthday",
    type: "profile",
    importance: 0.85,
    confidence: 0.85,
    match(text) {
      // v0.6.2 放宽：允许「阴历/阳历/农历」插在「生日」前后。
      // 旧写法只认「我生日…」，于是「我阴历生日九月初五」整句漏抽 ——
      // 而生日题常同时问阳历和阴历，漏一个就等于答不全。
      const birthday = text.match(
        /我(?:的|的阴历|的阳历|的农历)?(?:阴历|阳历|农历)?生日(?:是|在|：|:)?\s*([0-9一二三四五六七八九十]{1,4}\s*月\s*[0-9一二三四五六七八九十]{1,4}\s*[日号])/u,
      );
      if (birthday) return { summary: text };
      // 农历写法：「九月初五」「九月十五」——日期常用「初X」而不是「X号」。
      const lunar = text.match(
        /我(?:的)?(?:阴历|阳历|农历)生日(?:是|在|：|:)?\s*([一二三四五六七八九十]{1,3}\s*月\s*(?:初?[一二三四五六七八九十]{1,3})?\s*(?:[日号])?)/u,
      );
      if (lunar) return { summary: text };
      // 「我阴历是九月初五」「我农历九月初五」——主语后直接跟历法名。
      const lunarBare = text.match(
        /我(?:的)?(?:阴历|农历)(?:是|在|：|:)?\s*([一二三四五六七八九十]{1,3})\s*月\s*(初?[一二三四五六七八九十]{1,3})/u,
      );
      return lunarBare ? { summary: text } : null;
    },
  },
  {
    name: "birth_place_date",
    type: "profile",
    importance: 0.85,
    confidence: 0.85,
    match(text) {
      // “我出生在 1996 年 4 月”“我出生在成都”
      const birth = text.match(/我(?:是)?出生(?:在|于)?\s*([0-9]{2,4}\s*年|[一二三四五六七八九十]{2,4}年|[^，,。；;！？!?]{2,20})/u);
      return birth ? { summary: text } : null;
    },
  },
  {
    name: "private_number",
    type: "semantic",
    importance: 0.85,
    confidence: 0.9,
    match(text) {
      const secret = text.match(
        /(?<![A-Za-z0-9])(?:手机号|手机号码|电话号码|电话|微信号|微信|QQ号|QQ|身份证号|身份证后四位|银行卡号|银行卡尾号|卡号|尾号|密码|工号|员工号|学号|车牌号|邮箱|电子邮箱|email|E-mail|快递单号|订单号|护照号|社保号)(?:是|为|：|:)?\s*([0-9A-Za-z@._-]{4,30})/iu,
      );
      return secret ? { summary: secret[0], content: secret[0], importance: 0.85 } : null;
    },
  },
  {
    name: "pet",
    type: "profile",
    importance: 0.75,
    confidence: 0.8,
    match(text) {
      if (!/我/u.test(text)) return null;
      const named = text.match(
        new RegExp(`(${PET_TYPES})\\s*[，,]?\\s*(?:其中|一只|两只|三只|有个|有只)?\\s*(?:叫|名叫|名字叫|名字是)\\s*([A-Za-z\\u4e00-\\u9fff·]{1,10})`, "u"),
      );
      if (named) {
        const pet = named[1];
        const petName = cleanName(named[2]);
        if (!petName || NAME_STOPWORDS.has(petName)) return null;
        return { summary: `我的${pet}叫${petName}` };
      }
      const exists = text.match(new RegExp(`我(?:家)?(?:养了|养|有)[^，,。；;！？!?]{0,8}(?:${PET_TYPES})`, "u"));
      return exists ? { summary: text } : null;
    },
  },
  {
    name: "company",
    type: "profile",
    importance: 0.75,
    confidence: 0.8,
    match(text) {
      // “我在一家做医疗器械的公司上班”“我在银行做风控”“我在互联网公司做运营”
      const org =
        /我在[^，,。；;！？!?]{0,12}(?:公司|单位|企业|工作室|机构|集团|银行|医院|学校|大学|研究所|律所|事务所|工厂|机关|部门)[^，,。；;！？!?]{0,8}(?:上班|工作|做事|做|干|负责|任职|实习|当)/u;
      if (org.test(text)) return { summary: text };
      // 没有机构名词但说了“做风控/做运营”这类职业职责
      const duty = text.match(
        /我在([^，,。；;！？!?]{2,10}?)(?:做|干|负责)([^，,。；;！？!?]{1,12}?)(?:风控|运营|研发|设计|销售|财务|人事|法务|市场|行政|客服|产品|测试|运维|采购|教学|管理|业务|项目|开发|研究)/u,
      );
      return duty ? { summary: text } : null;
    },
  },
  {
    name: "job_title",
    type: "profile",
    importance: 0.7,
    confidence: 0.8,
    match(text) {
      const job = text.match(new RegExp(`我(?:是|做)(?:一名|一个|一位)?([^，,。；;！？!?]{1,12}?)(?:${JOB_TITLES})`, "u"));
      return job ? { summary: text } : null;
    },
  },
  {
    name: "daily_habit",
    type: "procedural",
    importance: 0.6,
    confidence: 0.8,
    match(text) {
      const daily = text.match(/我(?:几乎|基本上|差不多)?每天[^，,。；;！？!?]{2,30}/u);
      return daily ? { summary: text } : null;
    },
  },
  {
    name: "weekly_schedule",
    type: "procedural",
    importance: 0.6,
    confidence: 0.8,
    match(text) {
      // “我每周三晚上去游泳”“我每两周去一次健身房”“我每个月去一次图书馆”
      const weekly = text.match(
        /我每(?:隔)?(?:两|[一二三四五六七八九十\d])?(?:个)?(?:周|星期|礼拜|月)[^，,。；;！？!?]{1,30}/u,
      );
      return weekly ? { summary: text } : null;
    },
  },
  {
    name: "routine",
    type: "procedural",
    importance: 0.55,
    confidence: 0.75,
    match(text) {
      const routine = text.match(/我(?:通常|一般|总是|经常|平时)[^，,。；;！？!?]{2,30}/u);
      return routine ? { summary: text } : null;
    },
  },
  {
    name: "education",
    type: "profile",
    importance: 0.75,
    confidence: 0.8,
    match(text) {
      const campus = text.match(/我(?:是)?在([^，,。；;！？!?]{2,12}?)(?:读的|读|上的|念的|念|毕业)/u);
      if (campus) return { summary: text };
      const graduated = text.match(/我(?:毕业于|就读于|考上了)([^，,。；;！？!?]{2,15})/u);
      return graduated ? { summary: text } : null;
    },
  },
  {
    name: "childhood_place",
    type: "profile",
    importance: 0.8,
    confidence: 0.85,
    match(text) {
      const childhood = text.match(/我小时候(?:是)?(?:在|住在|生活在)([^，,。；;！？!?]{2,12}?)(?:长大|生活|上学)/u);
      return childhood ? { summary: text } : null;
    },
  },
  {
    name: "first_meeting",
    type: "relationship",
    importance: 0.75,
    confidence: 0.8,
    match(text) {
      const firstMeet = text.match(/(?:我们)?(?:第一次|初次)(?:见面|相遇|认识)(?:是|在|是在)?\s*([^。！？!?\n]{2,40})/u);
      return firstMeet ? { summary: text } : null;
    },
  },
  {
    name: "study",
    type: "semantic",
    importance: 0.7,
    confidence: 0.75,
    match(text) {
      const study = text.match(
        /我(?:最近|目前|现在)?(?:在|正在|刚开始|开始)(?:准备|备考|学|学习|练|练习|考|研究)([^，,。；;！？!?]{1,30})/u,
      );
      return study ? { summary: text } : null;
    },
  },
  {
    name: "travel",
    type: "episodic",
    importance: 0.6,
    confidence: 0.8,
    match(text) {
      // 承诺句优先归 commitment（“提醒我明天开会”不是出行）。
      if (/(答应|约好|说好|保证|提醒我|别忘了)/u.test(text)) return null;
      const travel = text.match(
        /我(?:下周[一二三四五六日天]?|下个?月|明天|后天|这周[一二三四五六日天]?|下周|周末|下下个?周)?[^，,。；;！？!?]{0,10}(?:出差|旅行|旅游|出行|飞往|度假|培训|进修|开会|参展|参会|报到|考试|面试|探亲|学习|就医|考察|团建)/u,
      );
      return travel ? { summary: text } : null;
    },
  },
  {
    name: "commitment",
    type: "commitment",
    importance: 0.8,
    confidence: 0.8,
    match(text) {
      const signal =
        /(答应|约好|说好|保证|承诺|许诺|发誓|欠你|欠我|还欠|记着|记一下)/u.test(text) ||
        DEBT_RE.test(text) ||
        (/(提醒我|别忘了|到时候)/u.test(text) && TIME_WORDS_RE.test(text));
      if (signal) {
        // v1.0：signal 分支也要带 dueLike —— DEBT_RE 会把「说下周三还我」从下面的
        // 「时间锚 + TODO」分支提前拉到这一支，导致 dueLike 丢失（v0.8.8 A1 单测抓到）。
        // 判据不变：有时间锚且无完成体，就是「有到期语义」的承诺。
        const dueLike = COMMIT_TIME_ANCHOR_RE.test(text) && !COMMIT_DONE_RE.test(String(text || ''));
        return { summary: text, extra: dueLike ? { status: "open", dueLike: true } : { status: "open" } };
      }
      // v0.8.8（due_day 两榜全 0% 的根因修复）：
      // **「时间锚 + 待办动作」本身就是承诺的结构判据**，不需要出现「说好/答应」这类词。
      //
      // 实测（M02 全库「日期 + 待办」类条目 175 条）：
      //   抽成 commitment 只有 28 条（16%），其余 147 条（84%）散在 episodic/semantic ——
      //   而 expireCommitments() 只遍历 type="commitment"（consolidate.js:610），
      //   于是这些条目**永远不进 dueAt 计算**，渲染层「未完成承诺」段拿不到 → due_day 必 0%。
      //
      // 判据只看结构，不看内容：
      //   · 有时间锚（下周X / 月底 / 28号 / 明天…）
      //   · 有待办动作（要去 / 得去 / 答复 / 还钱 / 复查 / 截止 …）
      //   · **没有完成体**（已经 / 搞定了 / 修好了 → 已办的事不是承诺）
      //   · 长度 6–70 字（长叙事不是承诺，避免把整段 M02 长信判成承诺）
      if (String(text || "").length < 6 || String(text || "").length > 70) return null;
      if (!COMMIT_TIME_ANCHOR_RE.test(text)) return null;
      if (!COMMIT_TODO_RE.test(text)) return null;
      if (COMMIT_DONE_RE.test(text)) return null;
      return { summary: text, extra: { status: "open", dueLike: true } };
    },
  },
  {
    // 通用：**省略主语的我方未来安排**（v1.0.8，缺陷 6）。
    //
    // 判据与理由见文件头 BARE_* 常量处的长注释。这里只强调两条工程边界：
    //   · type 与 commitment 相同 —— 同句被两条规则命中时按 `type|summary` 去重合并，不会双写；
    //   · 本规则**排在 commitment 之后**：既有规则能抽的句子行为完全不变，
    //     本规则只接管它们全都够不着的「无主语 + 未来安排」形态。
    name: "future_arrangement",
    type: "commitment",
    importance: 0.7,
    confidence: 0.7,
    //
    // ⚠️ v3.17.2（全量评测实测后）：**本规则默认关闭**。
    //
    // 四次全量 A/B（同一 M01 417 题、同一配置、冻结版重测两次逐题完全一致可作基线）：
    //   基线 202 pass  →  fix1（未收紧，增 32 条）186（−41/χ²=3.41）
    //                 →  fix2（收紧到 7 条）182/401 题（−15）
    //                 →  fix3（再收紧，含一刀切 bug）184（−37）
    //                 →  fix4（修掉一刀切 bug）194（−27，χ²=1.07 不显著）
    // 即：**这条规则本身是净负的**，伤害随收紧单调减小，修完 bug 后仍 −8 flips。
    // 机制：库里多出的每一条 commitment 都参与倒排与 MMR，会挤掉原本进块的真实证据
    // （实测块内容变化 322 题，其中 126 题行数不同 —— 不是 id 抖动）。
    // 所以默认关；要实验请显式传 enabledFutureArrangement: true。
    enabled: false,
    match(text, ctx) {
      const value = String(text || "").trim();
      // ⓪（v3.17.1）整句级否决：这条规则会被小句回退单独喂半个句子，
      //    而「句中第一人称」「重复描述」「转述」的判据只在整句里看得到。
      //    小句回退时由调用方把整句塞进 ctx.sentence。
      if (ctx && typeof ctx.sentence === "string" && rejectsFutureArrangementAtSentenceLevel(ctx.sentence)) return null;
      if (value.length < 5 || value.length > 40) return null;
      // ① 疑问与完成体：未来安排不会是提问，也不该已经是「了/过」。
      if (/[?？]/u.test(value)) return null;
      if (BARE_TAIL_PARTICLE_RE.test(value)) return null;
      if (BARE_FINISHED_TAIL_RE.test(value)) return null;
      if (BARE_RESIDUAL_PUNCT_RE.test(value)) return null;
      if (BARE_DONE_RE.test(value)) return null;
      if (BARE_PERFECT_ATTR_RE.test(value)) return null;
      // ② 疑问词与条件句：切句会丢掉问号，条件句也不该被截成「结论」。
      if (BARE_INTERROGATIVE_RE.test(value)) return null;
      if (isConditional(value)) return null;
      // ③ 主语与代词：有「我/你/他/她」的句子交给既有规则，这里一律不接，
      //    避免把别人的事记到用户头上（主语丢失问题的**反向**保护）。
      if (BARE_SUBJECT_HEAD_RE.test(value)) return null;
      if (BARE_PERSON_PRONOUN_RE.test(value)) return null;
      // ③-a' 句中第一人称 / 重复描述 / 残句 / 「时间词+说」转述（v3.17.1，评测实测补充）：
      //      这四类都是「看起来像安排、实际不是」，逐条来自 32 条实测产物的复核。
      if (BARE_SELF_PRONOUN_RE.test(value)) return null;
      if (BARE_REPEAT_RE.test(value)) return null;
      if (BARE_VAGUE_RE.test(value)) return null;
      if (BARE_PROCESS_RE.test(value)) return null;
      if (BARE_BARE_VERB_TAIL_RE.test(value)) return null;
      if (BARE_TIME_THEN_SAY_RE.test(value)) return null;
      if (BARE_PAST_EXTRA_RE.test(value)) return null;
      if (BARE_FRAGMENT_RE.test(value)) return null;
      // ③-b 第三人称叙述者：「用户…」「主人…」是摘要/归类文本，不是用户口述。
      if (BARE_NARRATOR_HEAD_RE.test(value)) return null;
      // ③-c 过去指向：昨天/前天/上周的事是 episodic，不是未来安排。
      if (BARE_PAST_MARK_RE.test(value)) return null;
      // ③-d 工程/技术文本：代码、日志、版本号里的「到/给/换」不是生活安排。
      if (BARE_TECHNICAL_RE.test(value)) return null;
      // ④ 否定、评价与习惯：闲聊/评价/长期习惯的结构特征。
      //    「今天天气不错」「我有点累」是闲聊；「平时喜欢在周末去山里徒步」是习惯，
      //    两者都不是「这周日去看展」这种一次性安排（存储与召回语义不同）。
      if (BARE_NEGATION_RE.test(value)) return null;
      if (BARE_EVALUATION_RE.test(value)) return null;
      if (BARE_HABIT_RE.test(value)) return null;
      // ⑤ 邀约：商量不是既定安排。
      //    「一起」单独出现时是商量口气（「周末一起去吧」），
      //    只有另有**具体对象**（和/跟/给某人）时才是可核对的安排，故一并要求对象引入词。
      if (BARE_INVITATION_RE.test(value)) return null;
      if (/一起/u.test(value) && !BARE_OBJECT_HEAD_RE.test(value)) return null;
      // ⑥ 意向词：打算/准备/想/计划/考虑/寻思/要 + 动作 = **意向**，不是已定的安排。
      //    「周末想去爬山」「下个月打算去看海，具体日子还没定」都属意向；
      //    意向另有 plan_state 规则（type=semantic，extra.plan）负责，不该混进承诺段。
      if (/(?:打算|准备|想|计划|考虑|寻思|要)/u.test(value)) return null;
      // ⑦ 骨架：(a) 时间锚 + 动作，或 (b) 对象引入词 + 对象 + 动作。
      if (!BARE_ACTION_RE.test(value)) return null;
      // ⑦-b 句首判据：这条规则接的是**一整句安排**，所以句子必须**从锚或对象引入词开头**。
      //     「里跟提问相关的句子补进来」「重写后仍能找到原文」这类半句虽然含锚含动作，
      //     但它们是从长文本里切出来的残句，不是用户在说自己的安排。
      if (!BARE_TIME_ANCHOR_AT_HEAD_RE.test(value) && !BARE_OBJECT_HEAD_AT_HEAD_RE.test(value)) return null;
      // ⑦-c 对象引入词后紧跟时间词（「和星期一起修」）不是对象，放弃。
      if (BARE_OBJECT_TIME_RE.test(value)) return null;
      const hasAnchor = BARE_TIME_ANCHOR_RE.test(value);
      const hasObject = BARE_OBJECT_HEAD_RE.test(value);
      if (!hasAnchor && !hasObject) return null;
      // ⑧ 只有对象、没有时间锚时，要求句子够短（否则易把长叙述的半句当安排）。
      if (!hasAnchor && value.length > 24) return null;
      const extra = { status: "open", futureArrangement: true };
      // 带未来指向的时间锚且无完成体 —— 与 commitment 同一条 dueLike 判据。
      if (hasAnchor && COMMIT_TIME_ANCHOR_RE.test(value)) extra.dueLike = true;
      return { summary: value, extra };
    },
  },
  {
    name: "preference",
    type: "profile",
    importance: 0.6,
    confidence: 0.8,
    match(text) {
      const preference = text.match(
        /(我喜欢|我不喜欢|我讨厌|我习惯|我偏好|我最喜欢|我比较喜欢|我特别喜欢|我很喜欢|我爱|我不爱|我热爱|我迷上了)([^。！？!?\n]{1,60})/u,
      );
      if (!preference) return null;
      const type = /(习惯|偏好)/u.test(preference[1]) ? "procedural" : "profile";
      return { summary: text, type };
    },
  },
  {
    name: "tolerance",
    type: "profile",
    importance: 0.7,
    confidence: 0.8,
    match(text) {
      // 耐受/厌恶：“我受不了吵闹的环境”“我吃不消加班”“我害怕打雷”
      const tolerance = text.match(
        /我(?:实在|特别|很|超|最|比较|有点|一直)?(?:受不了|受够了|忍不了|吃不消|无法忍受|很反感|反感|害怕|怕)([^，,。；;！？!?]{1,20})/u,
      );
      return tolerance ? { summary: text } : null;
    },
  },
  {
    name: "dietary",
    type: "profile",
    importance: 0.7,
    confidence: 0.8,
    match(text) {
      const dietary = text.match(/我(?:不|不太|从来不|不能|不怎么能|吃不了)(?:吃|喝|碰)([^，,。；;！？!?]{1,15})/u);
      return dietary ? { summary: text } : null;
    },
  },
  {
    name: "identity",
    type: "profile",
    importance: 0.8,
    confidence: 0.85,
    match(text) {
      const nameMatch = text.match(
        /(?:我叫|我的名字(?:是|叫)?|我名字(?:是|叫)?)\s*[：:]?\s*([A-Za-z\u4e00-\u9fff·]{1,20})/u,
      );
      if (nameMatch) return { summary: nameMatch[0], content: nameMatch[0], importance: 0.8 };
      const selfMatch = text.match(/我是(?![不否没说])([^\s，,。.!?！？]{1,12})/u);
      return selfMatch ? { summary: selfMatch[0], content: selfMatch[0], importance: 0.7 } : null;
    },
  },
  {
    name: "episodic",
    type: "episodic",
    importance: 0.5,
    confidence: 0.6,
    match(text) {
      // 时间锚：相对日/周几都算（"周三""这周三""上个周五"）；只看"那天"会把大量日常事件漏掉。
      // v1.4：补「后天/大后天/明早/明晚」。
      // 病灶（due_day 逐题核对，最典型的一条）：M01 轮 101 原文
      // 「给咪咪下单了台猫饮水机 快递**后天**到驿站」——这是该题 required 的唯一证据，
      // 而它既不在 episodic 的 hasTime 里（当时只有 今天/昨天/前天…），也不在 appointment 的
      // hasPlace(驿站) 里，于是**整条没入库**，twin 必然 0%。
      // 只补「指向未来的具体日」，不补「今晚/今天」这类当下叙事（HANDOFF 已证明那会挤占承诺段）。
      const hasTime = /(今天|昨天|前天|刚才|上次|前几天|那天|上周|周末|本周|这周|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|后天|大后天|明早|明晚|春节后|节后|过完年|正月|初[一二三四五六七八九十])/u.test(text);
      // 事件信号：完成体“了”，或明确的动作动词；纯情绪/天气形容词（今天天气不错）不会命中。
      //
      // P2-2（检修清单）：裸 /了/ 在散文里几乎必中（「今天下了点雨」「我看了」「太累了」），
      // 配合 20 多个时间词，导致低价值句全部进 episodic。实测 M02 每轮产出 3.94 条，
      // 产出条数是字数的单调函数而不是信息量的函数 —— consolidate 也没把它清掉。
      // 收紧为「了 + 非否定/非疑问/非程度补语尾巴」：
      //  - 了(?!得|不|吗|呢|吧|的) 排除「了得」「了不得」「了吗/呢/吧」「了的」
      //  - 再排除「太…了」「真…了」这类纯程度评价
      const hasEvent =
        (/了(?!得|不|吗|呢|吧|的)/u.test(text) && !/(?:太|真|好|很|特别|非常)[^，,。；;！？!?]{0,4}了/u.test(text)) ||
        // 多字动词是可靠事件信号；**单字动词不可靠** —— 实测 M02 前 400 轮里有 17 条 episodic
        // 只靠「交/办/取/买/送/接/陪/跑/爬/游/学/练/写」里的一个单字命中，
        // 其中大半不是事件（「那天怎么也得空出来回去陪他吃顿饭」「说今天要写一场打戏」）。
        // 所以单字动词要求与「了/过/完/到」这类完成体或具体宾语同现，避免散文里遍地命中。
        /(去了|去过|来到|到了|见到|见了|看了|吃了|喝了|玩了|聊了|做了|参加了|发生了|见面|旅行|出差|搬家|开始|结束|加班到|复诊|看病|体检|挂号|拿药|开会|面试|入职|离职|完成|提交)/u.test(
          text,
        ) ||
        /(?:交|办|取|买|送|接|陪|跑|爬|游|学|练|写)(?:了|过|完|到|回|上|下)/u.test(text) ||
        // 位置/状态型事件：口语句子里常省略动词（只说"某物 + 在某处"）。
        /(放在|放到|搁在|搁到|送到|寄到|放在|留在|收在|收进|塞进|挂在|放进|搬到|挪到|摆在|递给|转给|交给)/u.test(text);
      return hasTime && hasEvent && text.length >= 6 ? { summary: text } : null;
    },
  },
  {
    // 通用：预约/行程（v0.6.2 新增）。
    //
    // 为什么需要：实测「下周三我要去医院复查胃镜，早上八点」这类最典型的行程句
    // 在旧规则表里 0 命中 —— 它没有「放在/去了/见了」这类事件动词，
    // 也不带「复查」以外的完成体「了」，于是既进不了 episodic 也进不了任何槽位规则。
    // 而「什么时候要去哪儿做什么」是陪伴场景最常被追问的事实之一。
    //
    // 判据：① 时间锚（含相对日/周几/钟点）② 目的地或机构（医院/公司/学校/机场/银行…）
    //       ③ 能动性（要/得/准备/约/定/复查/办事…）。三者同时成立才入库，避免把闲聊里的地名记成行程。
    name: "appointment",
    type: "episodic",
    importance: 0.75,
    confidence: 0.7,
    match(text) {
      if (text.length < 8 || text.length > 90) return null;
      if (/[?？]/u.test(text)) return null;
      const hasTime = /(今天|明天|后天|昨天|前天|上周|下周|这周|本周|周末|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|[0-9一二三四五六七八九十]{1,2}\s*[点时]|[0-9]{1,2}\s*月\s*[0-9]{1,2})/u.test(text);
      if (!hasTime) return null;
      const hasPlace = /(医院|门诊|诊所|体检中心|公司|办公室|学校|幼儿园|机场|车站|火车站|高铁站|银行|药店|派出所|政务中心|大使馆|办证中心|牙科|口腔|美容院|健身房|图书馆|博物馆|饭店|餐厅|咖啡店|超市|菜场|菜市场)/u.test(text);
      const hasAction = /(我(?:要|得|需要|准备|打算|计划)|约(?:了|好|的)|定(?:了|在)|预约|挂号|复查|复诊|体检|看病|开会|面试|报到|入职|离职|办事|办理|取件|取货|交材料|交房租|签合同|搬家|接人|送人)/u.test(text);
      if (!hasPlace && !hasAction) return null;
      if (!hasAction) return null;
      // 优先用「时间 + 动作」的最小完整片段作为摘要：
      // 整句常常还拖着情绪和叮嘱，整句入库会让这条被长度稀释（子句级检索对本条也无效，因为它是短句）。
      return { summary: text, extra: { appointment: true } };
    },
  },
  {
    // 通用：条件/前提句。条件一旦丢掉，记忆就会变成"错的事实"（"只有休息日吃辣"→"吃辣"）。
    name: "conditional_boundary",
    type: "semantic",
    importance: 0.75,
    confidence: 0.8,
    match(text) {
      if (!isConditional(text)) return null;
      if (text.length < 6) return null;
      if (!/(?:我|你|他|她|咱)/u.test(text)) return null;
      return { summary: text, extra: { condition: true } };
    },
  },
  {
    // 通用：第三人称/亲属/角色主语的事（"我妈腰不好""朋友离异带一只猫"）。
    // 只在主体明确不是用户时生效，避免把别人的事记到用户头上。
    name: "third_party_fact",
    type: "semantic",
    importance: 0.65,
    confidence: 0.75,
    match(text, ctx) {
      const subject = ctx?.subject;
      if (!subject || subject.kind !== "third_party") return null;
      if (text.length < 6 || text.length > 80) return null;
      const hasPredicate =
        /(?:是|在|住在|做|开|卖|带|养|离异|结婚|有|喜欢|讨厌|上班|工作|上学|去|来|说|讲|叫|生病|住院|搬家|辞职|考上|毕业|岁|腰|身体|孩子|猫|狗)/u.test(
          text,
        );
      if (!hasPredicate) return null;
      return { summary: text, extra: { subject: "third_party", subjectLabel: subject.label || "" } };
    },
  },
  {
    // 通用：不带动词的碎片式忌口/排斥（"不吃芹菜""忌口香菜"）。
    // 主语是第三方时跳过，避免把别人的忌口记成用户的。
    name: "avoidance",
    type: "profile",
    importance: 0.7,
    confidence: 0.75,
    match(text, ctx) {
      const subject = ctx?.subject;
      if (subject && subject.kind === "third_party") return null;
      if (text.length > 40) return null;
      const avoidance = text.match(/(?:不太|不怎么|从来|绝对|真的|平时|一向)?不(?:吃|喝|碰|沾|用|信)([^，,。；;！？!?]{1,15})/u);
      if (!avoidance) return null;
      if (/(?:吗|呢|是不是|要不要)/u.test(text)) return null;
      return { summary: text };
    },
  },
  {
    // 通用：称呼约定（用户在特定场合与日常分别怎么称呼你）。
    name: "address_rule",
    type: "semantic",
    importance: 0.75,
    confidence: 0.8,
    match(text) {
      const naming = text.match(/(?:叫|喊|称呼)(?:你|我)([^，,。；;！？!?]{1,10})/u);
      if (!naming) return null;
      if (/^(?:什么|啥|谁|什么名字)/u.test(naming[1])) return null;
      return { summary: text, extra: { address: true } };
    },
  },
  {
    // 通用：改口 / 纠错（"改成别的日期了""先前记错了""不是A，是B"）。
    // 这类句子是"后来者为准"的关键证据，必须高优先级入库。
    name: "correction",
    type: "semantic",
    importance: 0.85,
    confidence: 0.8,
    match(text) {
      if (text.length < 5) return null;
      const corrected =
        /(记错|说错|看错|听错|搞错|弄错|改成|改到|换到|换成|改为|改回|推迟到|取消(?:了|掉))/u.test(text) ||
        /不是[^，,。；;！？!?]{1,12}(?:而是|，是|,是|是)/u.test(text);
      if (!corrected) return null;
      if (INTERROGATIVE_RE.test(text)) return null;
      return { summary: text, extra: { correction: true } };
    },
  },
  {
    // 通用：计划 / 进度（"我想做个灯箱，师傅只来量尺寸还没报价""周末打算去看桥，后来改去博物馆"）。
    name: "plan_state",
    type: "semantic",
    importance: 0.7,
    confidence: 0.75,
    match(text) {
      if (text.length < 6) return null;
      const plan = /我(?:想|打算|准备|计划|考虑|寻思)/u.test(text);
      const progress = /(还没|没来得及|已经|正在|刚(?:刚)?|下一步|回头|待定|暂缓|推迟)/u.test(text);
      if (!plan && !progress) return null;
      if (INTERROGATIVE_RE.test(text)) return null;
      const extra = { plan: true };
      if (/(还没|没来得及|待定|暂缓|推迟)/u.test(text)) extra.planState = "pending";
      else if (/(已经|刚(?:刚)?)/u.test(text)) extra.planState = "done";
      return { summary: text, extra };
    },
  },
  {
    // 通用：喜好/习惯碎片（"还爱听评书""爱喝浓茶"），不要求以"我"开头。
    name: "liking_fragment",
    type: "profile",
    importance: 0.6,
    confidence: 0.75,
    match(text, ctx) {
      const subject = ctx?.subject;
      if (subject && subject.kind === "assistant") return null;
      if (text.length > 40) return null;
      const liking = text.match(/(?:还|也|就|特别|很)?(?:爱|喜欢|爱喝|爱吃|爱听|爱看|爱玩)(?:吃|喝|听|看|玩|穿|做)?([^，,。；;！？!?]{0,20})/u);
      if (!liking) return null;
      if (INTERROGATIVE_RE.test(text)) return null;
      return { summary: text };
    },
  },
  {
    // 通用：物品/东西的落点（"某物 + 放/收/挂/送 + 在某处"）。
    // 中文口语常省略动词主语，这类句子几乎不带"了"，但它是可核查的事实。
    name: "item_location",
    type: "semantic",
    importance: 0.7,
    confidence: 0.75,
    match(text, ctx) {
      const subject = ctx?.subject;
      if (subject && subject.kind === "assistant") return null;
      if (text.length < 5 || text.length > 60) return null;
      const loc = text.match(
        /(?:放|搁|留|收|塞|挂|摆|挪|移|搬|寄|送|递|交)(?:在|到|进|给|去)了?([^，,。；;！？!?]{1,14})/u,
      );
      if (!loc) return null;
      if (INTERROGATIVE_RE.test(text)) return null;
      return { summary: text, extra: { location: true } };
    },
  },
  {
    // 通用：学历/专业（"我读的专业是 X""我本科念的是 X"）。
    // 与"我在某校读"不同，这里抓的是专业/学科这一槽位。
    name: "education_major",
    type: "profile",
    importance: 0.75,
    confidence: 0.8,
    match(text) {
      const major = text.match(
        /我(?:的)?(?:本科|大学|研究生|硕士|博士|专科|高中)?(?:读的|学的|念的|读|学|念)(?:是|的)?\s*([^，,。；;！？!?]{2,15})/u,
      );
      if (major && /(?:专业|系|文学|工程|管理|医学|法学|经济|教育|艺术|理学|科学|技术|设计|会计|金融|历史|哲学|心理|新闻|传播|计算|电子|机械|建筑|护理|师范)/u.test(major[1])) {
        return { summary: text };
      }
      const named = text.match(/我(?:的)?专业(?:是|为|：|:)?\s*([^，,。；;！？!?]{1,15})/u);
      return named ? { summary: text } : null;
    },
  },
  {
    // 通用：虚构/创作设定（故事、小说、梦、剧本里出现的内容）。
    // 这类内容必须标成"故事/梦境"，否则会被当成现实事实回答。
    name: "fiction_setting",
    type: "semantic",
    importance: 0.65,
    confidence: 0.7,
    match(text) {
      if (text.length < 5 || text.length > 120) return null;
      const creative = /(?:故事|小说|剧本|设定|情节|虚构|梦里|做梦|梦见|幻想|脑洞|写到|续写|短篇|长篇)/u.test(text);
      if (!creative) return null;
      if (INTERROGATIVE_RE.test(text)) return null;
      return { summary: text, extra: { fiction: true } };
    },
  },
  {
    // 通用：第三人称的属性碎句（年龄、职业、身体、忌口等）。
    // 主语由外层传入（同一句前半句已指明"她/我妈"），这里只认属性型谓语。
    name: "third_party_attribute",
    type: "semantic",
    importance: 0.65,
    confidence: 0.7,
    match(text, ctx) {
      const subject = ctx?.subject;
      if (!subject || subject.kind !== "third_party") return null;
      if (text.length < 3 || text.length > 80) return null;
      if (INTERROGATIVE_RE.test(text)) return null;
      const attribute =
        /\d{1,3}\s*岁/u.test(text) ||
        /(?:喜欢|爱吃|爱喝|不吃|不喝|忌口|过敏|胃|腰|血压|血糖|腿|膝盖|身体|脾气|性格|作息)/u.test(text) ||
        /(?:老师|医生|护士|司机|工人|公务员|职员|老板|店主|学生|教师|教练|会计|厨师|保安|业务员|快递员)/u.test(text) ||
        /(?:小学|中学|大学|医院|学校|公司|单位|店里|厂里)/u.test(text);
      if (!attribute) return null;
      return { summary: text, extra: { subject: "third_party", subjectLabel: subject.label || "" } };
    },
  },
  {
    // 通用：称呼场合约束（「在外人面前叫 X」「家里叫 Y」「工作群叫 Z」）。
    // 真实聊天里称呼很少写成「我的称呼是 X」，而是「什么场合 + 叫 + 名字」。
    // 只抓「场合词 + 叫/称呼 + 短名」的共现，不依赖具体名字。
    name: "address_context",
    type: "semantic",
    importance: 0.8,
    confidence: 0.75,
    match(text, ctx) {
      const subject = ctx?.subject;
      if (subject && subject.kind === "assistant") return null;
      if (text.length < 6 || text.length > 90) return null;
      if (INTERROGATIVE_RE.test(text)) return null;
      const scene = /(?:外人|别人|同事|客户|公司|工作群|群里|单位|长辈|亲戚|家里|私下|当面|正式场合|公开)/u.test(text);
      const call = /(?:叫|称呼|喊)/u.test(text);
      if (!scene || !call) return null;
      const m = text.match(/(?:叫|称呼|喊)\s*([A-Za-z\u4e00-\u9fff·]{2,8})/u);
      if (!m) return null;
      if (/^[我你他她它啥谁哪这那]/u.test(m[1])) return null;
      return { summary: text, importance: 0.8 };
    },
  },
  {
    // 通用：年龄型档案（「我今年 29」「29 岁」「97 年的」）。
    // 生日规则只抓「X 月 X 日」，年龄常写成「今年 X」「X 岁」「某某年的」，单独补一条。
    name: "age_fact",
    type: "profile",
    importance: 0.8,
    confidence: 0.78,
    match(text, ctx) {
      const subject = ctx?.subject;
      if (subject && subject.kind === "assistant") return null;
      if (text.length < 4 || text.length > 60) return null;
      if (INTERROGATIVE_RE.test(text)) return null;
      const mine = /我(?:今年|现在|已经|都)?\s*(?:[0-9]{2,3}|[一二三四五六七八九十]{2,3})\s*岁/u.test(text);
      const birthYear = /我(?:是)?\s*[0-9]{2,4}\s*年的/u.test(text);
      const explicitAge = /(?:今年|现年)\s*(?:[0-9]{2,3}|[一二三四五六七八九十]{2,3})/u.test(text) && /我/u.test(text);
      if (!mine && !birthYear && !explicitAge) return null;
      return { summary: text, importance: 0.78 };
    },
  },
  {
    // 通用：属性-取值对（带修饰语也认）。
    // 真实说话不会总用"我的生日是 X"这种标准句式，常见的是"我公历生日 7 月 12 日"
    // "今年 36""在一家做花艺的店帮忙"。这里只抓"属性词 + 取值"的共现。
    name: "attribute_pair",
    type: "profile",
    importance: 0.8,
    confidence: 0.75,
    match(text, ctx) {
      const subject = ctx?.subject;
      if (subject && subject.kind === "assistant") return null;
      if (text.length < 4 || text.length > 60) return null;
      if (INTERROGATIVE_RE.test(text)) return null;
      const monthDay = /(\d{1,2}|[一二三四五六七八九十]{1,3})\s*月\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*[日号]?/u;
      if (/(?:生日|出生)/u.test(text) && monthDay.test(text)) return { summary: text };
      if (/(?:岁|年龄|岁数)/u.test(text) && /\d{2}|[一二三四五六七八九十]{2,3}/u.test(text)) {
        if (/(?:我|他|她|咱)/u.test(text)) return { summary: text, importance: 0.75 };
      }
      if (/我(?:现在|目前)?(?:在|于)[^，,。；;！？!?]{1,16}(?:上班|工作|做事|帮忙|做|干|实习|兼职)/u.test(text)) {
        return { summary: text, importance: 0.75 };
      }
      if (/(?:离异|离婚|已婚|未婚|再婚|丧偶|有个孩子|有个儿子|有个女儿|怀孕)/u.test(text)) {
        return { summary: text, importance: 0.75 };
      }
      if (/(?:手机号|电话|微信|QQ|工号|学号|卡号|密码|邮箱)\s*[:：]?\s*[0-9A-Za-z@._-]{4,30}/iu.test(text)) {
        return { summary: text, type: "semantic", importance: 0.85 };
      }
      return null;
    },
  },
  {
    // 数值型事实（v0.6.7 新增）：年龄 / 数量 / 价格 / 时长 / 次数。
    //
    // 为什么单列一条规则：评测复核发现「数值/日期」是失分最多的单一类型（24 题），
    // 典型如「我 24 岁」「三件」「两百块」。这些句子往往极短（「我叫沈知夏，24」），
    // 既过不了 profile 规则的主语要求，也过不了 episodic 的叙事要求，最后被整句丢弃。
    name: "numeric_fact",
    type: "profile",
    importance: 0.75,
    confidence: 0.8,
    skipsInterrogativeFilter: true,
    match(text) {
      const value = String(text || "").trim();
      if (value.length < 4 || value.length > 160) return null;
      if (/[?？]/u.test(value)) return null;
      // 数字锚点：直接带量词，或「中文数字金额」（两千三 / 一万二）这种省略量词的口语式。
      const num = value.match(/(?:[0-9０-９]{1,6}|[一二三四五六七八九十百千万零两]{1,4})[^，,。；;！？!?]{0,4}(?:岁|岁半|块钱|块|元|斤|公斤|公里|米|分钟|小时|个月|年|次|件|套|层|楼|支|张|本|袋|瓶|盒|个|位|人|口|只|条|杯|碗|顿|箱|把)/u)
        || value.match(/(?:[一二三四五六七八九十零两]{1,2}(?:千|万)[一二三四五六七八九十零两]{0,2})/u);
      if (!num) return null;
      // 归属：必须是真的“谁的数”，避免把「今天两点了」这类时间词当数值事实。
      const owned = /(?:我|你|他|她|咱|俺)(?:家)?(?:今年|现在|已经|才|都)?(?:是|有|养|住|在|做了|干了|吃了|拿了|花了|买了|欠|还剩|剩|要|需要|得)/u.test(value)
        || /(?:年龄|岁数|身高|体重|工资|房租|价钱|价格|预算|期限|截止|押金|定金|首付|贷款|月供|水电|话费|学费|会费|份子)/u.test(value)
        || /(?:欠|还剩|剩|攒了|攒够|存了|花了|买了|做了|收了|交了|付了)[^，,。；;！？!?]{0,8}/u.test(value)
        || /[\u4e00-\u9fa5]{2,6}(?:两千|三百|一千|五百|八千|一万|二万|三万|十万|[0-9]{2,6}元|两百|一百)/u.test(value)
        || /(?:三|四|五|六|七|八|九|十|百|千|万){1,3}(?:块|元|岁|件|个|次|天|年)/u.test(value);
      if (!owned) return null;
      // 工程文本里的数字（版本号/文件路径/测试计数）不是生活事实：与 progress_state 同一套守卫。
      if (/(?:src|lib|test|dist|node_modules)[\\/]|\.(?:js|mjs|cjs|ts|json|yml|yaml|md)\b|node\s+--|npm\s|pnpm\s|git\s|package\.json|version\s|0\.\d+\./u.test(value)) return null;
      return { summary: value };
    },
  },
  {
    // 状态型事实（v0.6.7 新增）：某件事「已完成 / 还没完成 / 仍由谁保管」。
    //
    // 评测复核：状态类缺槽 13 题，典型「清单到底交齐没有」「钥匙还由我保管」
    // 「计划次日归还但到这会儿还没真还成」，问到「后来呢」时必须有明确状态可答。
    name: "progress_state",
    type: "semantic",
    importance: 0.7,
    confidence: 0.75,
    skipsInterrogativeFilter: true,
    match(text) {
      const value = String(text || "").trim();
      if (value.length < 6 || value.length > 180) return null;
      if (/[?？]/u.test(value)) return null;
      const done = /(?:已经|都|才|终于|昨晚|今天|刚刚)?(?:交齐|交上|交了|办完|办妥|做完|弄完|还清|还了|归还|补齐|补上|付清|结清|收尾|完成|搞定|交接完)/u.test(value);
      const pending = /(?:还|仍|尚)(?:没|未)(?:交|还|成|办|弄|做|跑|去)|(?:没|未)(?:交齐|交上|办完|弄完|还上|交|还)|一直(?:搁着|拖着|没动)|到这会儿(?:还|也)没/u.test(value)
        || /(?:仍|还)(?:由|是)(?:我|你|他|她|谁)?[\u4e00-\u9fa5]{0,6}(?:保管|负责|留着|收着|拿着)/u.test(value);
      if (!done && !pending) return null;
      // 工程指令不属于「生活状态」：实测「请把 src/extract.js 里的规则补上」会被 done 分支误判，
      // 且这类句子会污染日常记忆（v0.6.3 的 scope 隔离就是为了防它）。这里显式排除。
      if (/(?:src|lib|test|dist|node_modules)[\\/]|\.(?:js|mjs|cjs|ts|json|yml|yaml|md)\b|node\s+--|npm\s|pnpm\s|git\s|package\.json/u.test(value)) return null;
      return {
        summary: value,
        extra: done ? { plan: true, planState: "done", progress: "done" } : { plan: true, planState: "pending", progress: "pending" },
      };
    },
  },
];

/**
 * 助手侧规则（通用对话模式，不含具体语料）：
 * 旧版 `ingest()` 完全忽略助手消息，导致"助手答应过什么、给过什么、怎么称呼"都没进记忆。
 * 这里只抽三类：助手承诺、助手交付、称呼约定。
 */
// ---- assistant_assertion 的三层判定词表（通用中文现象，不含任何具体语料）----

/** 纯附和/应答：即使带锚点词也没有新信息。 */
const ASSISTANT_FILLER_RE =
  /^(?:嗯+|哦+|噢+|啊+|唔+|好|行|可以|收到|明白了?|懂了|了解了?|知道了|谢谢|多谢|哈哈+|嘿嘿|没事|没关系|随便|都行|是吗|真的|对的|是的|确实|不错|挺好|厉害|好嘞)(?:啊|呀|呢|哈|哦|啦)?[。！!…~]*$/u;

/** 只有情绪/安慰、没有可核对事实的句子。 */
const ASSISTANT_EMOTION_ONLY_RE =
  /^(?:别|不要)?(?:太|这么|那么|这么)?(?:累|困|难过|焦虑|紧张|着急|担心|辛苦|生气|委屈|舍不得)(?:了|啦|啊|呀|哦)?[。！!…~]*$/u;

/** 元对话：在复述「你刚才说的」而不是新增事实。 */
const ASSISTANT_META_RE =
  /(?:你们?刚才说|刚才说|上面说|前面说|你(?:说的|指的是)|我理解|你是说|你是指|我(?=再说一遍))/u;

/** 具体锚点：数字+量词、时间词、身份/归属句、约定与习惯类名词。 */
/**
 * 具体锚点（v0.8.2 收紧，复核意见 §2.3 P0）。
 *
 * **改动一：数字+量词分支只认真数值，不认口语量词。**
 * 原分支把「一个人」「一个客户」「一份心」这类口语量词也当锚点，实测 6331 条
 * assistant_assertion 里有 15.6% 纯粹靠「一个/一份」放行，内容是
 * 「别让薇薇一个人对着屏幕熬」这种陪聊句。它们既不是数值事实也不可核对。
 * 现在要求：阿拉伯数字，或中文数字 + 度量量词（点/号/天/周/岁/分/秒/米/斤/次/年/月/日），
 * 且排除「点多/天多」这类模糊结构。
 *
 * **改动二：删掉「注意」这个锚点词。** 它原本在「约定/习惯类」里，但
 * 「注意」大多是叮嘱（「注意别着凉」），不是约定。约定类只留真正有约束意义的词。
 */
const ASSISTANT_ANCHOR_RE =
  /(?:[0-9０-９]|(?<![第])[一二三四五六七八九十百千万两]{1,3}\s*(?:点|号|天|周|岁|分|秒|米|斤|次|年|月|日)(?!多|几))|(?:(?<![第])今天|(?<![第])明天|(?<![第])昨天|后天|前天|上周|下周|这周|周末|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|生日|月底|年底|上午|下午|晚上|中午|早上|凌晨)|(?:(?:我|你|他|她|咱)(?:们)?(?:叫|是|在|住|有|养|做|干))|(?:答应|说好|约好|承诺|保证|规矩|习惯|步骤|清单|标准|称呼|名字|口味|忌口)|(?:以后|从今|改称|只叫|就叫|一律叫)/u;

/**
 * 叮嘱/劝告（v0.8.2 新增，复核意见 §4 P0）。
 *
 * 陪聊型对话里，助手说得最多的是「别…」「记得…」「早点…」这类劝告。
 * 它们通过断言框架（别/记得/要 都在 ASSISTANT_ASSERT_RE 里），
 * 又常常带个口语量词当锚点，于是被逐句记成「事实」—— 实测 M02 的 6331 条
 * assistant_assertion 有 13.7% 是这种。
 *
 * 判据用**结构位置**（句首或分句首），不做内容黑名单：
 * 「别让薇薇一个人对着屏幕熬」是劝告，「床单忘了拿」不是 —— 区别在句式，不在词。
 */
const ASSISTANT_ADVICE_RE =
  /(?:^|[，；。！]\s*)(?:那|这|就)?(?:别|不要|不用|甭|千万|一定要|务必|最好|早点|早些|多要|少吃|少喝|先别|先喝|先吃|先睡|先歇)/u;

/**
 * 「劝告句里是否**还有**可核对事实」（v0.8.2）。
 *
 * 只加 ADVICE_RE 会把「那家店是周三休息，别白跑一趟」误杀 —— 后半是劝告，
 * 前半是真事实。正确判据是**去掉劝告部分后还剩什么**：
 *   「别白跑一趟」去掉劝告 → 剩下「那家店是周三休息」→ 有事实 → 保留
 *   「别让薇薇一个人对着屏幕熬」→ 去掉劝告 → 剩「薇薇一个人对着屏幕熬」→ 不是事实 → 拦
 *
 * 实现上不真的切句子，而是看「劝告标记词之外，是否还有 日期/数值/身份/约定 类锚点」。
 */
/**
 * 祈使结构（v0.8.2）：让/叫/请/帮 某人做某事 —— 是请求，不是陈述。
 * 「明天让晶晶上手试试」带真日期锚点，但整句仍是祈使，不是可核对事实。
 */
const ASSISTANT_IMPERATIVE_RE =
  /^(?:那|这|明天|后天|今天|下周|本周)?\s*(?:让|叫|请|帮|带着|领着|陪着)/u;

const ASSISTANT_RESIDUAL_FACT_RE =
  /(?:[0-9０-９]|(?<![第」』])[一二三四五六七八九十百千万两]{1,3}\s*(?:点|号|天|周|岁|分|秒|米|斤|次|年|月|日)(?!多|几))|(?:(?<![第])今天|(?<![第])明天|(?<![第])昨天|后天|前天|上周|下周|这周|周末|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|生日|月底|年底)|(?:(?:我|你|他|她|咱)(?:们)?(?:叫|是|在|住|有|养|做|干))|(?:答应|说好|约好|承诺|保证|规矩|习惯|步骤|清单|标准|称呼|名字|口味|忌口)|(?:学费|房租|尾款|预约|挂号|体检|复查|面试|开庭|签约)/u;

/**
 * 推测/揣度（v0.8.2 新增）：说话人自己也在猜，不是可核对的事实。
 * 「我猜你现在最堵的…」「多半是等你先走一步」。
 */
const ASSISTANT_SPECULATION_RE =
  /(?:我猜|我大概|多半是|估摸|看来是|说不定|未必|兴许|应该是吧|可能吧|要是|如果|假如|万一)/u;

/**
 * 纯评价/感叹（v0.8.2 新增）：对人或事的主观印象，不是可核对的事实。
 *
 * 判据是「评价标记 + 没有可核对的谓词」，也不做内容黑名单：
 * 「四点一到就上岗」是作息（可核对）；「比谁都敬业」是评价（不可核对）。
 * 这里用「程度副词 + 类比/评价词」的结构，而不是列举「敬业/勤快」。
 */
const ASSISTANT_EVALUATION_RE =
  /(?:比谁都|比谁|真是一?个|真是|简直|太能|够能|倒也|还真|确实挺|挺能|够意思|了不起|不简单|真有?一?套|算是|就看)/u;

/** 断言框架：把「有信息的陈述」与「随口一说」区分开的谓词/语气。 */
const ASSISTANT_ASSERT_RE =
  /(?:是|在|有|要|会|得|能|可以|应该|需要|放|收|留|改|换|定|记|叫|称呼|安排|建议|注意|别|不要|不能|已经|还没|一直|总是|每次|必须|最好|先|再|然后|把|说好|答应)/u;

/**
 * 句末疑问语气：抽取前会按「。！？；」切句，切完的句子**丢掉问号**，
 * 于是「你明天要不要早点睡？」会变成「你明天要不要早点睡」而看起来像陈述。
 * 这里按句末的疑问结构补一刀，避免把疑问句当事实入库。
 */
/**
 * 句末疑问语气（v0.8.2 修正）。
 *
 * 原来把「呢|吧|嘛」结尾一律判疑问 —— 但陈述句也常用它们作语气词：
 * 「你妈生日是三月八号，我记着呢。」「别白跑一趟吧。」都被误杀。
 *
 * 正确判据：**只有句末疑问语气词、且前面没有任何陈述性谓词**时才当疑问。
 * 这里改成「疑问语气词 + 前面 6 字内没有 是/在/有/要/会 这类陈述谓词」。
 */
const ASSISTANT_QUESTION_TAIL_RE =
  /(?:要不要|是不是|有没有|能不能|会不会|对不对|好不好|行不行|可不可以)|(?:了没|没了|去没|发没|来没|做没|成没|收到没|好了没)$/u;

/**
 * 语气词结尾（v0.8.2）：**是不是疑问要看整句有没有陈述信号**。
 *
 * 「呢/吧/嘛」在中文里既可以是疑问（「你今天去不去呢」），也可以是语气
 * （「我记着呢」「别白跑一趟吧」）。单看句尾分辨不出来。
 *
 * 判据：整句含 日期/数值/身份/约定 这类**可核对锚点**时按陈述处理；
 * 一个锚点都没有时才当疑问。这条比「按词性判断」稳，也不依赖任何具体语料。
 */
const ASSISTANT_TAIL_PARTICLE_RE = /(?:呢|吧|嘛)$/u;

const ASSISTANT_RULES = [
  {
    // 助手自述的做法/习惯（"我一般先…""第一步是…"）。
    // 这类内容是"助手自己给出的做法"的主要来源，旧规则只覆盖承诺/交付/称呼。
    name: "assistant_method",
    type: "procedural",
    importance: 0.7,
    confidence: 0.7,
    match(text) {
      if (text.length < 5 || text.length > 120) return null;
      if (/[?？]/u.test(text)) return null;
      const method =
        /(?:我(?:自己)?(?:一般|通常|习惯|会|先|平时|总是)|第一步|第二步|我的做法|我的习惯|我平时)/u.test(text);
      if (!method) return null;
      const actionable =
        /(?:先|再|然后|接着|最后|分|按|把|排|列|写|做|整理|记|放|夹|存|查|核对|清单|顺序|步骤)/u.test(text);
      if (!actionable) return null;
      return { summary: text, extra: { subject: "assistant", method: true } };
    },
  },
  {
    // 助手复述第三方的事（帮用户转述亲属/朋友的情况）。
    // 助手侧原本只抽承诺/交付/称呼，导致"别人的事"在用户没再提时完全消失。
    name: "assistant_third_party",
    type: "semantic",
    importance: 0.65,
    confidence: 0.7,
    match(text) {
      if (text.length < 5 || text.length > 120) return null;
      const rel = text.match(
        new RegExp(`你(?:的)?(${FAMILY_RELATIONS})(?:他|她)?([^，,。；;！？!?]{2,40})`, "u"),
      );
      if (!rel) return null;
      const label = rel[1];
      const body = rel[2];
      const attribute =
        /(?:不|爱|喜欢|讨厌|怕|腰|身体|血压|血糖|腿|胃|脾气|退休|上班|工作|住|在|岁|病|住院)/u.test(body);
      if (!attribute) return null;
      return {
        summary: `你${label}${body}`.trim(),
        extra: { subject: "third_party", subjectLabel: label },
      };
    },
  },
  {
    // 助手复述"用户自己的偏好/习惯"（助手替用户做的归纳）。
    // 必须带明确的极性强词（不吃/爱喝/忌口/过敏…），否则"你也多担待"这类客套会被误记成事实。
    name: "assistant_user_fact",
    type: "profile",
    importance: 0.6,
    confidence: 0.65,
    match(text) {
      if (text.length < 6 || text.length > 80) return null;
      if (!/你(?!们)/u.test(text)) return null;
      const polarity =
        /(?:不吃|不喝|不沾|不碰|忌口|过敏|受不了|爱吃|爱喝|爱听|喜欢|讨厌|习惯|只喝|只吃|从来不|一向|一直|每天|每次)/u.test(text);
      if (!polarity) return null;
      // 客套/安抚/叮嘱语不算事实。
      if (/(?:担待|辛苦|慢走|小心|注意|放心|别急|加油|早点|好好休息|不客气|谢谢|保重)/u.test(text)) return null;
      if (/[?？]/u.test(text)) return null;
      return { summary: text, extra: { subject: "user" } };
    },
  },
  {
    name: "assistant_commitment",
    type: "commitment",
    importance: 0.8,
    confidence: 0.75,
    match(text) {
      if (text.length < 4) return null;
      const signal = /(我答应|我会给你|我会|我保证|我给你|我帮你|我明天|我今晚|我后天|我下周|我来写|我来讲|我来读)/u.test(text);
      if (!signal) return null;
      if (/[?？]/u.test(text)) return null;
      return { summary: text, extra: { status: "open", subject: "assistant" } };
    },
  },
  {
    name: "assistant_delivery",
    type: "episodic",
    importance: 0.6,
    confidence: 0.7,
    match(text) {
      if (/(写好了|交了|交稿|给你写|读给你|讲给你|发你了|弄好了|念给你)/u.test(text)) {
        return { summary: text, extra: { subject: "assistant" } };
      }
      return null;
    },
  },
  {
    name: "assistant_address",
    type: "semantic",
    importance: 0.7,
    confidence: 0.75,
    match(text) {
      if (/(?:叫|喊|称呼)(?:你|我)([^，,。；;！？!?]{1,10})/u.test(text)) {
        return { summary: text, extra: { address: true, subject: "assistant" } };
      }
      return null;
    },
  },
  {
    // 助手的一般性断言（v0.6.1 新增）。
    //
    // 为什么需要：实测 714 题里 318 题的失分涉及「助手说过的话没入库」——
    // 助手侧原有 6 条规则只覆盖承诺/交付/称呼/方法/转述/用户偏好，
    // 2346 轮助手发言只抽出 163 条（每轮 0.07 条），而证据原话里有 916 条来自助手。
    // 缺的正是「助手复述/确认/记下/给出结论」这类普通陈述。
    //
    // 判定用三层通用信号（不认任何具体语料）：
    //  1) 断言框架（是/在/有/要/会/放/收/改/定/记/叫/别/注意…）；
    //  2) 具体锚点（数字+量词、时间词、「我/你+叫/是/在/住/有」、约定/习惯/清单类词）；
    //  3) 排除项（疑问、纯附和、纯情绪、元对话「你是说/我刚才说」）。
    // 三层同时成立才入库，避免把「挺好啊」「太难了」这类陪聊语气记成事实。
    name: "assistant_assertion",
    type: "semantic",
    importance: 0.55,
    confidence: 0.6,
    // 断言里允许出现「什么/多少」这类字（「你说的那个酸菜鱼不放香菜」），
    // 由规则自己严格排除真疑问句，不再走全局疑问过滤。
    skipsInterrogativeFilter: true,
    match(text) {
      const value = String(text || "").trim();
      if (value.length < 8 || value.length > 120) return null;
      if (/[?？]/u.test(value)) return null;
      // 切句后问号会被丢掉，这里按句末疑问结构再排一次。
      const tail = value.replace(/[。！!…~，,\s]+$/u, "");
      if (ASSISTANT_QUESTION_TAIL_RE.test(tail)) return null;
      // 「呢/吧/嘛」结尾：整句没有可核对锚点时才算疑问（否则是语气词，如「我记着呢」）。
      if (ASSISTANT_TAIL_PARTICLE_RE.test(tail) && !ASSISTANT_RESIDUAL_FACT_RE.test(value)) return null;
      // 纯附和/应答：没有信息量。
      if (ASSISTANT_FILLER_RE.test(value)) return null;
      // 纯情绪/安慰，不含可核对的事实。
      if (ASSISTANT_EMOTION_ONLY_RE.test(value)) return null;
      // 元对话（复述刚才说过什么），不是记忆内容。
      if (ASSISTANT_META_RE.test(value)) return null;
      // v0.8.2（复核意见 P0）：加两道排除 —— 叮嘱/劝告、推测/揣度。
      // 这两类都能通过「锚点 + 断言框架」，但在陪伴对话里它们占 assistant_assertion 的 1/4，
      // 而且**没有一条能独立回答任何问题**（劝告是条件+结论，拆开后互不相干）。
      // 劝告句只有在「去掉劝告后没有残余事实」时才拦（否则会误杀「周三休息，别白跑」）。
      // 劝告句判断（v0.8.2 第二轮）：
      //   只问「有没有残余事实」还不够 —— 「明天让晶晶上手试试，别又自己一个人蹲半天」
      //   带「明天」这个真日期锚点，但整句仍是祈使结构（让某人做某事），不是事实陈述。
      //   所以要求残余部分是**陈述结构**：得出现「是/在/有/叫/住/养/做/干」这类陈述谓词。
      //   这条正好把「那家店是周三休息，别白跑一趟」（有「是」）与「明天让晶晶上手试试」（无）分开。
      if (ASSISTANT_IMPERATIVE_RE.test(value.trim())) return null;
      if (ASSISTANT_ADVICE_RE.test(value) && !ASSISTANT_RESIDUAL_FACT_RE.test(value)) return null;
      if (ASSISTANT_SPECULATION_RE.test(value)) return null;
      // 条件推演（「他要是回过同意，你今天就有话说了」）：条件句 + 推测结论，
      // 是助手在推演，不是用户陈述过的事实。
      if (/^(?:他|她|它|你|我)?(?:要是|如果|假如|万一)/u.test(value.trim())) return null;
      if (ASSISTANT_EVALUATION_RE.test(value)) return null;
      if (!ASSISTANT_ANCHOR_RE.test(value)) return null;
      if (!ASSISTANT_ASSERT_RE.test(value)) return null;
      return { summary: value, extra: { subject: "assistant", assertion: true } };
    },
  },
];

/**
 * 对一段文本跑规则表（句子级与小句级共用）。
 * @param {string} text
 * @param {{ sessionId: string, now: number, sourceKind: "user"|"assistant", rules?: object[] }} ctx
 */
/**
 * v1.0：是否**在提问**（而不是「含疑问词」）。
 *
 * 三个取消条件，任一成立即不判疑问：
 *   ① 没有问号，且修辞豁免命中（让步/周遍结构）；
 *   ② 原文是「XX 都/也 …」的陈述（豁免正则的第二分支已覆盖）；
 *   ③ summary 与原文都不是疑问，只是抽出来的片段碰巧带了疑问词。
 *
 * 带问号（?/？）时不豁免：那是最可靠的提问信号。
 * @param {string} summary
 * @param {string} raw
 * @returns {boolean}
 */
function isInterrogative(summary, raw) {
  const s = String(summary || '');
  const r = String(raw || '');
  const hasMark = /[?？]/u.test(s) || /[?？]/u.test(r);
  if (hasMark) return true;
  const text = s || r;
  if (!INTERROGATIVE_RE.test(text)) return false;
  if (INTERROGATIVE_RHETORIC_RE.test(text)) return false;
  if (r && r !== text && INTERROGATIVE_RHETORIC_RE.test(r)) return false;
  return true;
}

/**
 * future_arrangement 的「整句级否决」判据（v3.17.1）。
 *
 * 为什么要单独抽出来：这条规则会被**小句回退**单独喂半个句子
 * （「周五下午窗口人少得能听见钟走，张姐趴桌上打盹，我盯着屏幕数档案盒」
 *  → 小句「周五下午窗口人少得能听见钟走」），此时句中第一人称等判据已经不在文本里了。
 * 所以这些判据必须能作用在**原始整句**上，由调用方在回退前预先否决。
 * @param {string} text
 * @returns {boolean} true = 该句（哪怕拆成小句）都不该被抽成未来安排
 */
function rejectsFutureArrangementAtSentenceLevel(text) {
  const value = String(text || "");
  if (!value) return false;
  // 邀约/提问（v3.17.1 从 noClauseFallback 移到这里）：
  // 整句是「周日去看展，怎么样」这种商量口气，小句回退切掉尾巴后不能变成既定安排。
  // 注意：这条判据**只属于 future_arrangement**。此前它被写成「整句不进小句回退」的一刀切，
  // 实测把 third_party_fact 的小句也一起吞掉了（turn 55「刘叔还问我要不要多带点辣子」消失，
  // 导致块里少一行、整库少一条记忆）。
  if (BARE_INVITATION_RE.test(value) || /[?？]/u.test(value)) return true;
  // 第一人称出现在句中（「…，我盯着屏幕…」）：用户在讲自己的事，交给既有规则
  if (BARE_SELF_PRONOUN_RE.test(value)) return true;
  // 重复描述（「明天还得…」「还是这堆…」）：状态描述不是安排
  if (BARE_REPEAT_RE.test(value)) return true;
  // 时间词紧邻「说」的转述形态（「周四说手机…」）
  if (BARE_TIME_THEN_SAY_RE.test(value)) return true;
  // 过去指向（「以前下夜班那感觉」）
  if (BARE_PAST_EXTRA_RE.test(value)) return true;
  return false;
}

function runRules(text, ctx) {
  const out = [];
  const subject = ctx.sourceKind === "assistant"
    ? { kind: "assistant", label: "我" }
    : subjectOf(text);
  const rules = Array.isArray(ctx.rules) ? ctx.rules : RULES;
  for (const rule of rules) {
    // v3.17.2：规则可自报 enabled:false（默认关闭，但仍保留在表里供实验与文档）。
    if (rule.enabled === false) continue;
    let result = null;
    try {
      // v3.17.1：整句上下文透传（sentence）—— 小句回退时，规则需要看到原文整句
      // 才能判断「这句到底是不是在讲用户自己的事」（future_arrangement 用它）。
      result = rule.match(text, { subject, sentence: typeof ctx.sentence === "string" ? ctx.sentence : text });
    } catch {
      result = null;
    }
    if (!result) continue;
    // 疑问过滤默认开；规则可用 skipsInterrogativeFilter 自行处理（例如助手断言里
    // 「你说的那个酸菜鱼不放香菜」含「什么」类字眼但不是疑问句，由规则内部严格排除真疑问）。
    if (!rule.skipsInterrogativeFilter && isInterrogative(result.summary, text)) continue;
    const candidate = makeCandidate({
      content: result.content || text,
      summary: result.summary,
      type: result.type || rule.type,
      importance: Number.isFinite(result.importance) ? result.importance : rule.importance,
      confidence: rule.confidence,
      rule: rule.name,
      sessionId: ctx.sessionId,
      now: ctx.now,
      extra: result.extra || {},
      subject,
      sourceKind: ctx.sourceKind,
    });
    if (candidate) out.push(candidate);
  }
  return out;
}

function candidatesFromSentence(sentence, ctx) {
  const out = [];
  const push = (candidate) => {
    if (!candidate) return;
    if (out.some((existing) => existing.summary === candidate.summary)) return;
    out.push(candidate);
  };

  // 显式"记住…"只对用户消息生效（助手说的话不是用户指令）。
  if (ctx.sourceKind === "user") {
    const explicit = matchExplicitRemember(sentence);
    if (explicit) {
      let type = "semantic";
      if (/(答应|约好|提醒|别忘|到时候|说好|保证|欠)/u.test(explicit.content)) type = "commitment";
      else if (
        new RegExp(`(?:我叫|我的名字|我是|我住|我(?:的)?(?:${FAMILY_RELATIONS})|我(?:家)?住|过敏|生日|小时候|宠物|猫|狗)`, "u").test(
          explicit.content,
        )
      ) {
        type = "profile";
      } else if (/(我喜欢|我不喜欢|我讨厌|我习惯|我偏好|我最喜欢|我爱)/u.test(explicit.content)) {
        type = "profile";
      }
      push(
        makeCandidate({
          content: explicit.content,
          summary: explicit.content,
          type,
          importance: type === "commitment" ? 0.8 : type === "profile" ? 0.75 : 0.65,
          confidence: 0.9,
          rule: `explicit_remember:${explicit.keyword}`,
          sessionId: ctx.sessionId,
          now: ctx.now,
          extra: type === "commitment" ? { status: "open" } : {},
          subject: { kind: "user", label: "我" },
          sourceKind: "user",
        }),
      );
      // 显式“记住”指令已覆盖该句，避免同句再被其它规则重复抽取。
      return out;
    }
  }

  for (const candidate of runRules(sentence, ctx)) push(candidate);
  return out;
}

/**
 * 诊断用：对单句跑一次规则表并返回每条规则的结果（供测试与面板排查）。
 * 不参与生产路径；导出只为让「为什么这句没被抽到」可被直接断言。
 * @param {string} text
 * @param {{ sourceKind?: 'user'|'assistant', now?: number }} [options]
 */
export function probeRules(text, options = {}) {
  const ctx = {
    sessionId: "",
    now: Number.isFinite(options.now) ? options.now : Date.now(),
    sourceKind: options.sourceKind === "assistant" ? "assistant" : "user",
  };
  const subject = ctx.sourceKind === "assistant" ? { kind: "assistant", label: "我" } : subjectOf(text);
  const rows = [];
  for (const rule of (ctx.sourceKind === "assistant" ? ASSISTANT_RULES : RULES)) {
    let raw = null;
    try { raw = rule.match(String(text || ""), { subject }) } catch (error) { raw = { error: String(error?.message || error) } }
    const blockedByInterrogative = Boolean(raw && !rule.skipsInterrogativeFilter
      && (INTERROGATIVE_RE.test(raw.summary || text) || INTERROGATIVE_RE.test(raw.content || text)));
    rows.push({ rule: rule.name, hit: Boolean(raw), blockedByInterrogative, summary: raw && raw.summary ? String(raw.summary).slice(0, 60) : "" });
  }
  if (options.all === true) return rows;
  return rows.filter((row) => row.hit);
}

/**
 * 从一轮对话文本抽取记忆候选（规则式，不调用 LLM）。
 *
 * 相比旧实现的三点变化：
 * 1) 句子级抽取之后，再对**小句**跑一遍规则表（长叙述句里的事实不再整条丢弃）；
 * 2) 支持 assistantText（助手承诺/交付/称呼）；
 * 3) 每条候选带 meta.subject（谁的事）与 meta.resolvedAt（相对时间换算）。
 *
 * @param {{ userText?: string, assistantText?: string, sessionId?: string, now?: number, maxCandidates?: number }} input
 * @returns {object[]} item partial 列表
 */
export function extractCandidates(input = {}) {
  const {
    userText = "",
    assistantText = "",
    sessionId = "",
    now = Date.now(),
    maxCandidates = MAX_CANDIDATES,
  } = input || {};
  const limit = Math.min(
    MAX_CANDIDATES_HARD_CAP,
    Math.max(1, Number.isFinite(maxCandidates) ? Math.floor(maxCandidates) : MAX_CANDIDATES),
  );
  const candidates = [];
  const seen = new Set();
  const add = (list) => {
    for (const candidate of list) {
      const key = `${candidate.type}|${candidate.summary}`;
      if (seen.has(key)) continue;
      // 整句已经抽到的内容，不再被小句重复抽一遍（避免父子串重复入库）。
      if (candidates.some((existing) => existing.type === candidate.type && existing.summary.includes(candidate.summary))) continue;
      seen.add(key);
      candidates.push(candidate);
      if (candidates.length >= limit) return true;
    }
    return false;
  };

  // v3.17.2：默认关闭的规则（目前只有 future_arrangement，评测实测净负）可按需开启。
  // 传 enableRules: ['future_arrangement'] 或 enabledFutureArrangement: true。
  const enableSet = new Set(
    Array.isArray(input.enableRules) ? input.enableRules.map(String) : [],
  );
  if (input.enabledFutureArrangement === true) enableSet.add("future_arrangement");
  const ruleTable = enableSet.size === 0
    ? RULES
    : RULES.map((rule) => (enableSet.has(rule.name) ? { ...rule, enabled: true } : rule));

  const userTextValue = typeof userText === "string" ? userText : "";
  if (userTextValue.trim()) {
    const userCtx = { sessionId, now, sourceKind: "user", rules: ruleTable };
    const sentences = userTextValue
      .split(SENTENCE_SPLIT_RE)
      .map((sentence) => sentence.trim())
      .filter(Boolean);
    // 1) 整句优先（保留"整句即事实"的语义与既有行为）
    const explicitCovered = [];
    for (const sentence of sentences) {
      const list = candidatesFromSentence(sentence, userCtx);
      if (list.some((candidate) => String(candidate.meta?.rule || "").startsWith("explicit_remember"))) {
        explicitCovered.push(sentence);
      }
      if (add(list)) return candidates;
    }
    // 2) 整句没抽到的，再逐小句跑一遍；显式"记住"已覆盖的小句不再重复抽。
    //
    // v1.0.8（缺陷 6 收尾）：**邀约/提问整句不做小句回退**。
    //
    // 病灶：输入「周日去看展，怎么样」时，整句含邀约标记（「怎么样」），
    // future_arrangement 正确拒掉；但小句回退把尾巴「怎么样」切掉，
    // 剩下的半句「周日去看展」又被抽成一条 commitment —— 商量口气被记成了既定安排。
    // 这正是 reviewer 说的「切掉限定语就变成错的事实」。
    //
    // 判据只认**结构**：整句命中邀约标记或带问号 → 该句内的小句一律不回退。
    // 普通小句回退（「交房租」「拿快递」这种本身即完整事实的短句）行为完全不变 ——
    // 那里没有邀约标记也没有问号，不会进这张表。

    // v3.17.1：**整句级否决也要保护小句回退**。
    // 「周五下午窗口人少得能听见钟走，张姐趴桌上打盹，我盯着屏幕数档案盒」
    // 整句因「句中第一人称」被拒，但小句「周五下午窗口人少得能听见钟走」里
    // 第一人称已经不在文本里了 —— 于是半句被抽成一条 commitment。
    // 判据与 future_arrangement 内部完全同一份（见 rejectsFutureArrangementAtSentenceLevel）。
    for (const clause of splitClauses(userTextValue, { maxChars: CLAUSE_SOFT_MAX })) {
      if (explicitCovered.some((sentence) => sentence.includes(clause))) continue;
      const owner = sentences.find((sentence) => sentence.includes(clause)) || "";
      // v3.17.1：整句级否决**只作用于 future_arrangement**，所以不在这里一刀切，
      // 而是把整句塞进 ctx 让规则自己判断 —— 否则 appointment / commitment 的
      // 小句回退会被一起挡掉（实测：「下周三我要去医院复查胃镜，早上八点。」
      // 的小句回退是 appointment 那条候选的唯一来源）。
      if (add(runRules(clause, { ...userCtx, sentence: owner }))) return candidates;
    }
  }

  const assistantTextValue = typeof assistantText === "string" ? assistantText : "";
  if (assistantTextValue.trim()) {
    const assistantCtx = { sessionId, now, sourceKind: "assistant", rules: ASSISTANT_RULES };
    const sentences = assistantTextValue
      .split(SENTENCE_SPLIT_RE)
      .map((sentence) => sentence.trim())
      .filter(Boolean);
    for (const sentence of sentences) {
      if (add(runRules(sentence, assistantCtx))) return candidates;
    }
    // v0.8.2（复核意见 §2.5）：assistant 侧**不做小句级回退**。
    //
    // 为什么：小句回退会把条件与结论拆开，只把「结论」记成一条记忆。
    // 实测「他要是没回话，那两天就不算定死」整句是有上下文的条件推演，
    // 但小句级抽出的是「那两天就不算定死」——脱离条件后它既不可核对、也不可检索，
    // 只是半句话。这正是复核意见说的「一段连贯劝告被拆成 6 条互不相干的断言」的机制。
    //
    // 用户侧保留小句回退（那里小句往往本身就是一个完整事实：
    // 「交房租」「拿快递」这类），不合在一起改。
  }

  return candidates.slice(0, limit);
}
