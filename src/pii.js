/**
 * pii.js — PII 脱敏（v0.9.0 P5；v3.x 归一化增强；v3.x2 过度脱敏与白名单放行面修复）。
 *
 * 分寸原则（沿用本项目一贯判据）：
 *   **不因出现「密码/身份证」这类词就丢记忆**，只做**类型化脱敏**——
 *   事实本身可能正当，要做的是「进 LLM / 出工具 / 进日志前掩码，检索链路内部仍用原文」。
 *
 * 白名单的设计动机：「我老婆电话是多少」这类 query 需要**原样返回**，
 * 一刀切掩码会让这类问题永远答不出。所以按「query 所求的 PII 类型」放行——
 * 但**放行面必须收窄到「与 query 指代相关的那一处」**，见 canAllowOne 的注释。
 *
 * 脱敏位置：**出口**（Prompt 装配出口、工具返回、debug 日志）。检索/打分/排序内部一律用原文，
 * 否则「电话」被掩成 *** 后连相关性都算不准。
 *
 * v3.x（归一化）——为什么必须做：
 *   旧实现的 5 条正则全部要求**连续 ASCII 数字**，实测 7 种写法 100% 绕过：
 *     `138 1234 5678`（空格）、`138-1234-5678`（连字符）、`１３８１２３４５６７８`（全角）、
 *     `一三八一二三四五六七八`（中文数字）、`6222 0202 0000 1111 111`（分组银行卡）、
 *     `110101 19900101 1234`、`1101011990\n01011234`（跨行）。
 *   现在先做**保位置归一化**（长度与下标一一对应，另带 map 回原位置），
 *   再在归一化文本上匹配、把命中区间映射回原文替换 —— 原文里非 PII 的部分一个字节都不动。
 *
 * v3.x2（本次）——归一化的副作用必须收住：
 *   删掉数字间分隔符让「138 1234 5678」可辨，但也把**几个独立的数字组拼成了一个假号码**。
 *   实测（今天引入的回归）：
 *     `她 2026-11-28 13812345678 来的`  → 旧输出 `她 *** 来的`（日期被吞，期望只掩手机号）
 *     `成绩是 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 分` → 旧输出 `成绩是 *** 分`（期望原样不变）
 *     `- 2026-11-28 20261128001 这两条不是号码` → 旧输出 `- *** 这两条不是号码`（期望原样不变）
 *   根因：`2026`+`11`+`28` 三组（8 位）加上后面的 11 位电话，拼出 19 位 → 命中 16–19 位银行卡规则。
 *   修法（选「结构约束」而非「跨度上限」）：归一化时仍合并，但**记下合并点在哪儿**（soft 软断点），
 *   命中后要求它**对齐到原始数字组的边界**，再要求**分组形状像目标类型**：
 *     手机号 `138 1234 5678`         → 分组 [3,4,4]           → 认
 *     银行卡 `6222 0202 0000 1111 111` → 分组 [4,4,4,4,3]（4 个 4 位组）→ 认
 *     日期+电话 `[4,2,2,11]` / `[1,1,1,…]` → 形状不像任何一类 → **拒绝**（日期与普通数字因此保住）
 *   为什么不用「拼接跨度上限」：手机号跨度 13、银行卡跨度 23、`2026-11-28 13812345678` 跨度 20——
 *   20 夹在 13 与 23 之间，单靠跨度分不开（需求原文也已指出这一点）。
 *   为什么不用「只允许 ` -` 作分隔」：反例里正是 ` -` 与空格，分开不了。
 *   为什么结构约束最稳：它判的是「真实号码的书写习惯」，而不是「长度落点碰巧对不对」。
 */

/** 默认处理策略。 */
export const PII_DEFAULTS = Object.freeze({
  /** 是否启用脱敏（默认开；关掉用于 A/B 或调试）。 */
  enabled: true,
  /** 是否允许 query 所求类型放行（默认开）。 */
  allowRequested: true,
})

const MASK = '***'

// ---------------------------------------------------------------------------
// 归一化：把「同一串数字的 N 种写法」压成同一串 ASCII 数字
// ---------------------------------------------------------------------------

/** 全角数字 ０（U+FF10）。 */
const FULLWIDTH_ZERO = 0xff10
/**
 * 中文数字 → ASCII。
 *
 * 刻意**不含**「十百千万亿两」：它们带位值/量词语义（「二十」逐字转会变成「210」，
 * 「两个」不是数字），所以既不做单字映射，也当作「这不是电话号码」的信号（见下）。
 */
const CN_DIGIT = Object.create(null)
CN_DIGIT['零'] = '0'
CN_DIGIT['〇'] = '0'
CN_DIGIT['一'] = '1'
CN_DIGIT['二'] = '2'
CN_DIGIT['三'] = '3'
CN_DIGIT['四'] = '4'
CN_DIGIT['五'] = '5'
CN_DIGIT['六'] = '6'
CN_DIGIT['七'] = '7'
CN_DIGIT['八'] = '8'
CN_DIGIT['九'] = '9'

/** 位值/量词字：紧挨着数字串出现时说明是正常表述（「二十」「一万五」），本段不转。 */
const CN_UNIT_RE = /[十百千万亿两]/u

/**
 * 数字之间可被忽略的分隔符：空白（含普通空格/制表/换行/全角空格）与各种连字符。
 * **只有两侧都是数字时**才删，所以「花了 120 块，12月4日」这类文本不受影响。
 */
const SEPARATOR_RE = /[\s\-－—–‐]/u

/** 中文数字串的最短转换长度：手机号 11 位、身份证 15/18 位、银行卡 16–19 位 → 7 足够保守。 */
const MIN_CN_RUN = 7

const isAsciiDigit = (ch) => typeof ch === 'string' && ch >= '0' && ch <= '9'

/** 快速放行：一个「可能是 PII」的字符都没有时，直接返回原文（dlog 是高频路径）。 */
const QUICK_RE = /[\d０-９@]|密码|口令|密钥/u
const CN_RUN_RE = /[零〇一二三四五六七八九]{7,}/u

/**
 * 做保位置归一化。
 *
 * 返回 `{ norm, map, soft }`：
 *   · `norm` 是归一化后的文本；
 *   · `map[i]` 是 `norm[i]` 在**原文**里的下标（用于把命中区间还原回去）；
 *   · `soft[i] === 1` 表示 `norm[i]` 与 `norm[i-1]` 之间原本隔着一个**被删掉的分隔符**
 *     （即原文在这里是「数字 | 分隔符 | 数字」——一个真实的数字组边界）。
 *     它是「并发被合并」的账本：规则命中后要按它判断这串数字是**一个号码**还是**几段独立的数字**。
 *
 * 第一步（字符级，1:1，长度不变）：全角数字→半角、连续中文数字→ASCII 数字。
 * 第二步（会删字符）：删除**两侧都是数字**的分隔符，并记下 soft 软断点。
 *
 * @param {string} src
 * @returns {{ norm: string, map: number[], soft: number[] }}
 */
function normalizeForPII(src) {
  const n = src.length
  // ---- 第一步：字符级等价映射（长度与下标保持一一对应）----
  const chars = new Array(n)
  let i = 0
  while (i < n) {
    const ch = src[i]
    const code = src.charCodeAt(i)
    if (code >= FULLWIDTH_ZERO && code <= FULLWIDTH_ZERO + 9) {
      chars[i] = String.fromCharCode(48 + (code - FULLWIDTH_ZERO))
      i += 1
      continue
    }
    if (CN_DIGIT[ch] !== undefined) {
      let j = i
      while (j < n && CN_DIGIT[src[j]] !== undefined) j += 1
      const runLength = j - i
      // 「疑似号码上下文」刻意保守：整段 ≥ 7 字，且左右都不是位值字。
      // 于是「一二三四五六七八九十」这类正常表述保持原样（含「十」→ 整段不转）。
      const prev = i > 0 ? src[i - 1] : ''
      const next = j < n ? src[j] : ''
      const convertible = runLength >= MIN_CN_RUN && !CN_UNIT_RE.test(prev) && !CN_UNIT_RE.test(next)
      for (let k = i; k < j; k += 1) chars[k] = convertible ? CN_DIGIT[src[k]] : src[k]
      i = j
      continue
    }
    chars[i] = ch
    i += 1
  }
  // ---- 第二步：去掉数字之间的分隔符（138 1234 5678 / 138-1234-5678 / 跨行身份证）----
  //
  // v3.x2：这里**仍然合并**（不合并就认不出被分隔书写的号码），但把「在哪儿合并的」记下来。
  // 是否承认「合并出来的这个号码」交给规则层（groupLengthsAt + 各类型的结构判据）决定，
  // 因为只有规则层才知道「银行卡该长什么样、手机号该长什么样」。
  const out = []
  const map = []
  const soft = []
  let pendingBreak = false
  let k = 0
  while (k < n) {
    const ch = chars[k]
    if (SEPARATOR_RE.test(ch)) {
      const last = out.length > 0 ? out[out.length - 1] : ''
      if (isAsciiDigit(last)) {
        let j = k
        while (j < n && SEPARATOR_RE.test(chars[j])) j += 1
        if (j < n && isAsciiDigit(chars[j])) {
          pendingBreak = true
          k = j
          continue
        }
      }
    }
    soft.push(pendingBreak ? 1 : 0)
    pendingBreak = false
    out.push(ch)
    map.push(k)
    k += 1
  }
  return { norm: out.join(''), map, soft }
}

// ---------------------------------------------------------------------------
// 数字组结构：区分「同一个号码被分隔书写」与「几个独立数字被拼成假号码」
// ---------------------------------------------------------------------------

const isDigitAt = (s, idx) => idx >= 0 && idx < s.length && isAsciiDigit(s[idx])

/**
 * 命中区间是否**对齐到原始数字组的边界**，并返回它跨过的各组长度（按 soft 软断点切）。
 *
 * 对齐的两种情形：命中起点是某个组的组首（前面不是数字，或这里原本有分隔符），
 * 命中终点是某个组的组尾（后面不是数字，或那里原本有分隔符）。
 * 不对齐 = 从组内某处开始/结束 = 拿到的只是某个数字的一部分，一律否决。
 *
 * @param {string} norm
 * @param {number[]} soft
 * @param {number} start norm 下标
 * @param {number} end norm 下标（不含）
 * @returns {number[] | null} 各组合长度；未对齐返回 null
 */
function groupLengthsAt(norm, soft, start, end) {
  // 「国家码 + 手机号」边界：+8613812345678 / 008613812345678 里，手机号 138 前面是
  // 国码末位数字（6），不是号码的一部分。只看「起点前是否恰好是一个完整国码前缀」来放行，
  // 避免「从一串数字中间开始匹配」的误判把整串漏掩（v3.x3 修复 +86 无分隔符漏脱敏）。
  if (isDigitAt(norm, start - 1) && !soft[start]) {
    // 修复：只检查**紧邻**前缀，不是全文前缀。
    // 病灶（v0.9.10 引入）：旧写法 norm.slice(0, start) 取的是「从文本开头到这个命中点」的
    // 整个前缀，正则却只匹配 ^(?:\+|00)?86$ —— 前面只要有任何字符（一个汉字、一个标点）
    // 就永远不匹配 → 返回 null → 号码完全不被掩。
    // 实测：「电话+8613812345678」原文不动（masked:[]），而行首「+8613812345678」正常。
    // 现在取紧邻的至多 5 个字符，并要求 86 前面不是数字（避免把「2686...」误判成国码）。
    const prefix = norm.slice(Math.max(0, start - 5), start)
    if (!/(?:^|[^\d])(?:\+|00)?86$/u.test(prefix)) return null
  }
  if (isDigitAt(norm, end) && !soft[end]) return null
  const lens = []
  let cur = 0
  for (let i = start; i < end; i += 1) {
    if (i > start && soft[i]) { lens.push(cur); cur = 0 }
    cur += 1
  }
  lens.push(cur)
  return lens
}

/**
 * 银行卡的结构判据。
 *
 * 真实卡号按 4 位分组书写：`6222 0202 0000 1111 111` → `[4,4,4,4,3]`。
 * 因此接受：① 原文就是连续一串（`lens.length === 1`，没有拼接 → 不存在假号码风险）；
 *          ② 至少有 3 个 4 位组（`[4,4,4,4]` / `[4,4,4,4,3]` / `[4,4,4,4,4]` 这类）；
 *          ③ 组数 ≥ 4 且每组都是 3 或 4 位（3 位分组的少见写法）。
 * 拒绝：`2026-11-28 13812345678` 拼出的 `[4,2,2,11]`（2 位、11 位组露馅）、
 *      `1 2 3 4 …` 的 `[1,1,1,…]`（每组 1 位）—— 这两类正是「过度脱敏」的实测反例。
 *
 * @param {number[]} lens
 */
function looksLikeBankcard(lens) {
  if (lens.length <= 1) return true
  let fourCount = 0
  let all34 = true
  for (const len of lens) {
    if (len === 4) fourCount += 1
    if (len !== 3 && len !== 4) all34 = false
  }
  return fourCount >= 3 || (lens.length >= 4 && all34)
}

/**
 * 身份证的结构判据：连续单组（15/18 位），或「≤3 组且每组 ≥3 位」。
 * 要保住的既有写法：`110101 19900101 1234` → `[6,8,4]`、跨行折断 `1101011990\n01011234` → `[10,8]`。
 * 要拒的假号码：`[4,2,2,11]` 有 2 位组且组数 4 > 3 —— 日期+电话拼出的 18/19 位。
 *
 * @param {number[]} lens
 */
function looksLikeIdcard(lens) {
  return lens.length <= 3 && lens.every((len) => len >= 3)
}

/**
 * 手机号的结构判据：连续单组，或「≤4 组且每组 ≥2 位」。
 * 要保住的写法：`138 1234 5678` → `[3,4,4]`、`138-1234-5678` 同、跨行折断 `[7,4]`。
 * 要拒的假号码：`[1,1,1,…]`（逐位空格写出来的「1 3 8 1 2 3 …」不该被拼成手机号）。
 * 注意这里**故意比银行卡宽松**（宁可多掩）：手机号的分组习惯远没有银行卡统一。
 *
 * @param {number[]} lens
 */
function looksLikePhone(lens) {
  return lens.length <= 4 && lens.every((len) => len >= 2)
}

// ---------------------------------------------------------------------------
// query 白名单：只放行「与 query 指代相关的那一处」
// ---------------------------------------------------------------------------

/**
 * 称谓词（第一/第三人称与常见亲属、身边人称呼）。
 * **长的放前面**，避免「咱们」被「咱」先截断。
 *
 * 已知无害的误判：「其他」里的「他」、「吉他」里的「他」也会被当成称谓。
 * 影响只体现在「句子被认为有称呼」，最终走向与「拿不到对应关系」相同（保守放行），不会误掩。
 */
const ADDRESS_WORDS = Object.freeze([
  '咱们', '本人', '自己', '对象', '老伴', '媳妇', '爱人', '老婆', '老公',
  '父亲', '母亲', '儿子', '女儿', '孩子', '朋友', '同事', '老板', '领导',
  '先生', '女士', '师傅',
  '我', '咱', '他', '她', '爸', '妈', '娃',
])

const ADDRESS_ALL_RE = new RegExp(ADDRESS_WORDS.join('|'), 'gu')
const ADDRESS_ANY_RE = new RegExp(ADDRESS_WORDS.join('|'), 'u')

/**
 * 「X 的 手机/电话/号码 …」里的 X 当姓名候选。
 * 覆盖 `张三的手机`、`张三手机`（无「的」）两种写法；
 * 3 字贪婪匹配会把「我老婆电话」里的「我老婆」也抓出来，随后被「含称谓词 → 不是姓名」剔除。
 */
const NAME_CANDIDATE_RE = /([\u4e00-\u9fa5]{2,3})(?=的?(?:手机|电话|号码|联系方式|邮箱|密码|身份证|卡号|账号|微信))/gu

/** 句子边界。**逗号也算**：`张三的手机 1…，李四的手机 1…，我的手机 1…` 必须被切成三句。 */
const SENTENCE_BREAK_RE = /[。．.！!？?；;，,\n]/u

/**
 * 抽取一段文本里的「称呼」与「姓名」。
 * @returns {{ titles: Set<string>, names: Set<string> }}
 */
function parseTitles(text) {
  const s = String(text || '')
  const titles = new Set()
  const names = new Set()
  ADDRESS_ALL_RE.lastIndex = 0
  let m
  while ((m = ADDRESS_ALL_RE.exec(s)) !== null) titles.add(m[0])
  NAME_CANDIDATE_RE.lastIndex = 0
  while ((m = NAME_CANDIDATE_RE.exec(s)) !== null) {
    let cand = m[1]
    if (cand.endsWith('的')) cand = cand.slice(0, -1)
    if (cand.length < 2) continue
    // 候选里含称谓词（「我老婆」「他的」）说明这是称呼短语不是姓名，剔除
    if (ADDRESS_ANY_RE.test(cand)) continue
    titles.add(cand)
    names.add(cand)
  }
  return { titles, names }
}

/** 取正文中 `from` 所在的句子区间 `[start, end)`。 */
function sentenceAround(src, from) {
  let start = from
  while (start > 0 && !SENTENCE_BREAK_RE.test(src[start - 1])) start -= 1
  let end = from
  while (end < src.length && !SENTENCE_BREAK_RE.test(src[end])) end += 1
  return [start, end]
}

/**
 * 白名单的**逐处**判定：query 问的是谁的电话，就只放行那一处的电话。
 *
 * 实测缺陷（今天修）：文本
 *   `张三的手机 13812345678，李四的手机 13998887777，我的手机 13700001111。`
 * query `"我的手机号是多少？"` —— 旧实现是「整条 phone 规则被跳过」，
 * 结果三个号码**全部明文输出**（`masked === []`）；query 换成「海南的天气」时才正常掩码。
 * 问一个人的号码，块内所有人的号码都被放行，放行面过大。
 *
 * 判定顺序：
 *   ① 句子或 query 任一侧没有任何称呼 → 拿不到对应关系；
 *   ② 有交集（「我的手机」vs「我的手机号」/「我老婆电话」vs「我老婆电话」）→ 放行这一处；
 *   ③ 无交集，但**有一侧点的是具体姓名**（「张三的手机」vs 本句的「我的手机」）→ 掩：
 *      双方都点名了人，且点的不是同一个，就是别人；
 *   ④ 其余无交集情形（query 说「我老婆」、句子里写「她」）→ 保守放行。
 *
 * **取舍（必须写清）**：①④ 选的是「保守放行」而不是「保守脱敏」。
 * 理由：用户此刻正在问这条信息，多掩会让答案永远出不来——「我老婆电话是多少」这条
 * 既有白名单语义（v0.9.0 起就钉在测试里）一掩就废；而「答不出」比「多给」更糟。
 * 代价被 ③ 兜住：只要有一方是具体姓名且对不上，就仍然掩码，
 * 所以「问张三却给出李四/我的号码」不会发生。
 *
 * @param {string} src 原文
 * @param {{ titles: Set<string>, names: Set<string> }} asked query 的称呼/姓名集合
 * @param {number} from 命中在原文中的起点
 * @returns {boolean} true = 这一处放行（不掩）
 */
function canAllowOne(src, asked, from) {
  if (!asked || asked.titles.size === 0) return true
  const [sFrom, sTo] = sentenceAround(src, from)
  const sentence = parseTitles(src.slice(sFrom, sTo))
  if (sentence.titles.size === 0) return true
  for (const t of sentence.titles) if (asked.titles.has(t)) return true
  // 无交集：只要有一方点的是**具体姓名**，就说明问的不是这一个人 → 掩。
  if (asked.names.size > 0 || sentence.names.size > 0) return false
  return true
}

/** 各类 PII 的匹配规则。顺序敏感：长模式在前，避免被短模式吃掉。 */
const RULES = [
  {
    type: 'idcard',
    // 18 位身份证（含 X 结尾）/ 15 位旧证。
    // **长模式必须在前**：`\d{15}` 若先试，会在 18 位串上只吃 15 位；位检查否决后
    // lastIndex 已经前移，真身份证就漏了（这类「先吃到短子串」的漏掩很难在用例里看出来）。
    re: /(\d{18}|\d{17}[Xx]|\d{15})/gu,
    numeric: true,
    structure: looksLikeIdcard,
    mask: () => MASK,
    requested: /(身份证|证件号|证件号码)/u,
  },
  {
    type: 'bankcard',
    // 16–20 位连续数字（银行卡号）。
    // v3.x2：① 去掉 `(?<!\d)`/`(?!\d)` —— 归一化后日期与电话会连成一片，
    //   lookaround 会把真手机号/真卡号一起挡掉；边界改由 groupLengthsAt 的组对齐负责。
    //   ② 上限放到 20：`订单号 1234 5678 9012 3456 7890`（5×4 位）形状就是银行卡，应当掩。
    //   ③ 加 structure 约束，见 looksLikeBankcard 的注释（这才是修过度脱敏的地方）。
    re: /(\d{16,20})/gu,
    numeric: true,
    structure: looksLikeBankcard,
    mask: () => MASK,
    requested: /(银行卡|卡号|账号|账户号)/u,
  },
  {
    type: 'phone',
    // 中国大陆手机号；中间四位掩码。v3.x2：同 bankcard，去掉 lookaround、改组对齐 + 结构判据。
    re: /(1[3-9]\d)(\d{4})(\d{4})/gu,
    numeric: true,
    structure: looksLikePhone,
    mask: (m0, p1, p2, p3) => p1 + '****' + p3,
    requested: /(电话|手机|号码|联系方式|打给|拨)/u,
  },
  {
    type: 'email',
    // 邮箱；本地部分只留首字符。
    //
    // 修复（P0，ReDoS）：旧写法 /([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/gu 的
    // 本地部分与域名部分都能跨越 '.'，配合外层 exec 的逐位回退构成平方级回溯。
    // 实测（本机）：'a.'×20000+'@'（40001 字符）770ms；×40000（80001 字符）2969ms；
    // 再带中文尾巴 **6544ms**。而 memory_get 的出口是**单条全文**、完全不受块预算保护。
    //
    // 修法：① 本地部分按「点分段」限制（每段 1–64 字符、至多 8 段），
    //      ② 域名同样分段，③ 总长度天然被段数 × 段长卡住。
    re: /([A-Za-z0-9%+-]{1,64}(?:\.[A-Za-z0-9%+-]{1,64}){0,8})@([A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24})/gu,
    mask: (m0, local, domain) => (local.length <= 1 ? MASK : local[0] + MASK) + '@' + domain,
    requested: /(邮箱|邮件地址|email|发邮件)/u,
  },
  {
    type: 'password',
    // 「密码是 X」「密码：X」「密码 X」三种写法都要认。
    //
    // 空格形式（'密码 XJ7K2MQP4'）此前漏脱敏：旧正则只认「是为:：」这三种标记符。
    // 现在允许「标记符」**或**「至少一个空白」，但**不**允许两者都没有 ——
    // 否则「我的密码忘了」会被当成「密码=忘了」而误掩正常文本。
    re: /(密码|口令|密钥)(\s*[是为:：]\s*|\s+)([^\s，。；,;]{2,})/gu,
    mask: (m0, label, glue, value) => {
      // 空格分隔形态额外要求「值像密码」（含 ASCII 字母/数字）：
      // 「密码 忘了」这种口语不该被掩，但密码值几乎总是 ASCII。
      const explicitMarker = /[是为:：]/u.test(glue)
      if (!explicitMarker && !/[A-Za-z0-9]/u.test(value)) return m0
      return label + glue + MASK
    },
    requested: /(密码|口令|密钥)/u,
  },
]

/**
 * 对文本做 PII 脱敏。
 *
 * @param {string} text
 * @param {{ query?: string, enabled?: boolean, allowRequested?: boolean }} [options]
 * @returns {{ text: string, masked: Array<{type: string, count: number}> }}
 */
export function redactPII(text, options = {}) {
  const src = String(text || '')
  const enabled = options.enabled === undefined ? PII_DEFAULTS.enabled : options.enabled !== false
  if (!enabled || !src) return { text: src, masked: [] }
  const allowRequested = options.allowRequested === undefined
    ? PII_DEFAULTS.allowRequested
    : options.allowRequested !== false
  const query = String(options.query || '')
  // 高频路径（dlog / 工具返回）的快速放行：没有任何可疑字符就不做归一化与 5 条正则。
  if (!QUICK_RE.test(src) && !CN_RUN_RE.test(src)) return { text: src, masked: [] }

  const { norm, map, soft } = normalizeForPII(src)
  // query 所求的类型只解析一次；**具体哪一处放行**在命中处用 canAllowOne 判定。
  const askedTitles = (allowRequested && query && RULES.some((r) => r.requested.test(query)))
    ? parseTitles(query)
    : null
  const hits = []
  const masked = []
  for (const rule of RULES) {
    // 白名单前提：query 确实在求这一类（「我老婆电话是多少」要求这类可答）。
    const typeAllowed = askedTitles !== null && rule.requested.test(query)
    let count = 0
    // 规则正则都是带 g 的复用实例：每次进入前复位，exec 走到 null 时也会自动归零。
    rule.re.lastIndex = 0
    let m
    while ((m = rule.re.exec(norm)) !== null) {
      if (!m[0]) { rule.re.lastIndex += 1; continue }
      const start = m.index
      const end = start + m[0].length
      // 国家码 + 手机号误判为身份证：008613812345678 是 15 位数字，不是身份证。
      // 命中区间以国码开头（0086 / +86 / 86）时跳过 idcard，交给后面的 phone 规则处理。
      // （v3.x3 修复 0086 整串被误掩成 *** 的过度脱敏。）
      if (rule.type === 'idcard' && /^(?:\+|00)?86/u.test(norm.slice(start, start + 4))) {
        if (rule.re.lastIndex > start + 1) rule.re.lastIndex = start + 1
        continue
      }
      // 数字类规则：必须对齐到原始数字组边界，且分组形状像该类号码。
      // （v3.x2 修复过度脱敏：`她 2026-11-28 13812345678 来的` 拼出的 19 位不是银行卡。）
      if (rule.numeric) {
        const lens = groupLengthsAt(norm, soft, start, end)
        if (!lens || !rule.structure(lens)) {
          // 回退一格再试：贪婪匹配可能先吃到「位置不对的子串」，
          // 若不回退，真号码会因 lastIndex 已前移而漏掩。
          if (rule.re.lastIndex > start + 1) rule.re.lastIndex = start + 1
          continue
        }
      }
      // 交叉类型去重：18 位身份证同时满足 bankcard 的 16–19 位，先命中的（idcard）优先。
      if (hits.some((hit) => start < hit.end && end > hit.start)) continue
      const replacement = rule.mask(...m)
      // 规则可自行放弃（如「密码 忘了」）：返回原串 = 不记命中、不改原文。
      if (replacement === m[0]) continue
      // 白名单按**这一处**判定，而不是整条规则跳过。
      if (typeAllowed && canAllowOne(src, askedTitles, map[start])) continue
      hits.push({ start, end, replacement })
      count += 1
    }
    if (count > 0) masked.push({ type: rule.type, count })
  }
  if (hits.length === 0) return { text: src, masked: [] }

  // 把归一化坐标还原成原文坐标，**只替换命中的区间** —— 分隔符、标点、其余文字全部原样保留。
  hits.sort((a, b) => a.start - b.start)
  let out = ''
  let cursor = 0
  for (const hit of hits) {
    const from = map[hit.start]
    const to = map[hit.end - 1] + 1
    if (from < cursor) continue
    out += src.slice(cursor, from) + hit.replacement
    cursor = to
  }
  out += src.slice(cursor)
  return { text: out, masked }
}

/** 判断 query 是否在请求某类 PII（供调用方显式放行）。 */
export function requestedPIIType(query) {
  const q = String(query || '')
  for (const rule of RULES) if (rule.requested.test(q)) return rule.type
  return null
}

export default { redactPII, requestedPIIType, PII_DEFAULTS }
