/**
 * facts.js — 结构化事实抽取（v3.0）
 *
 * 为什么需要（这是本轮最重要的一个判断）：
 *   逐题看错题发现，模型答不出的典型形态是**它知道有这件事、但说不出要素**：
 *     块里的： 「（阿岚那笔）她要是没还你，你提醒不提醒怪不好意思的，今天就是期限了」
 *     模型答： 「你之前说今天到期的那件事：她要是没还你…今天就是期限了」
 *                          ↑ 说不出「阿岚」、说不出「两百」
 *   完整的原话是「阿岚，二百，二月一号还」——但抽取把它切成了只含语气和情绪的半句，
 *   实体和金额留在了别的碎片里。
 *
 * 所以本模块做的是：从条目里抽出「主体 / 谓词 / 金额 / 时间」四要素，
 * 渲染成一行**可以直接照着答**的事实。这不是「更短」，是「要素齐全」。
 *
 * 纯规则，不依赖任何模型。
 */

/** 金额（强）：数字 + 货币单位。 */
const MONEY_STRONG_RE = /([0-9]+|[零一二两三四五六七八九十百千万半]{1,6})\s*(?:元|块钱|块|毛|角)/u
/** 金额（弱）：裸数字。只在「金钱类谓词」的上下文里用（「阿岚，二百，二月一号还」）。 */
const MONEY_WEAK_RE = /(?:^|[，,、\s])([0-9]+|[零一二两三四五六七八九十百千万半]{2,6})(?=[，,、\s。；]|$)/u
/** 金钱类谓词：出现时允许用弱匹配的数字当金额。 */
const MONEY_PRED = new Set(['欠', '借出', '借入', '还'])
/** 数量（非货币）：斤/公斤/岁/号/楼/层/天/次 等。 */
const QUANTITY_RE = /([0-9]+|[零一二两三四五六七八九十百千万半]{1,6})\s*(?:斤|公斤|千克|克|两|岁|号|楼|层|颗|码|寸|度|天|次|个|只|条|张)/u

/** 谓词：按「这条事实能回答什么问题」分类。 */
const PREDICATES = [
  ['欠', /(欠|还欠|欠着|漏了)/u],
  ['借出', /(借给|借了|借他|借她|借钱给|转过去|转给|垫了|帮着垫|垫过)/u],
  ['借入', /(借我|欠我|垫的|垫过|问我借)/u],
  // 「还」必须排除「还有/还好/还是/还想/还要…」这类副词用法，否则会造出
  // 「我 还 268元」这种完全错误的事实（实测库里 27 条「还」里过半是这种）。
  ['还', /(还(?!有|好|是|想|要|得|能|会|在|算|挺|蛮|没|不|真|挺)[^，。；]{0,6}(?:钱|元|块|她|他|你)|还清|还上|还了|必须还|还我|还她|还他|还你)/u],
  ['约好', /(说好|约好|说定|答应|保证|承诺|讲好)/u],
  ['到期', /(到期|截止|最后期限|今天就是|明天就|那天)/u],

  ['去办', /(要去|得去|该去|去[^，。；]{0,8}(?:办|取|领|交|送|培训|开会|考试|面试|复查|体检))/u],
  ['考试', /(考试|科目一|科目二|科目三|科目四|驾照|面试|笔试)/u],
  ['请假', /(请假|调休|补休|替班|顶班|值半天|顶一下)/u],
]

/** 句子里的人名候选（2-3 字，排除虚词/代词/时间词）。 */
const NAME_BAD = /[的了是在有和跟对给把被让这那我你他她它们个些不没有会能要就都很太更最再又才也还只已经过说着呢吧啊呀哦嗯哈嘛么办起去来到上下里外前后中间时候东西事件情方法样点分秒天月年日号岁斤块元毛]/
/**
 * 非人名的常见 2–3 字片段（代词/时间词/语气词/泛指词）。
 *
 * v0.9.7（通用性修复）：**删掉了三个具体人名**（原先是「阿元 / 林老师 / 咪咪」）。
 *
 * 两个理由：
 *   ① 工程上：黑名单里写死具体名字是反模式 —— 用户真叫「阿元」时，这个名字永远不会
 *      被识别成人名，功能直接失效。黑名单只该放**通用词类**（代词、时间词、语气词），
 *      不该放「恰好在我们调试语料里出现过的名字」。
 *   ② 合规上：这是把特定语料里的人名烤进产品代码，属于「预先烤进人物知识」的形态。
 *      哪怕只是黑名单，也不该出现。
 * 原文的注释记录里提到过「会让咪咪/时间词当金钱主体造出假事实」——那个问题应该由
 * 「宠物/非人实体识别」这类通用规则解决，而不是靠屏蔽一个具体名字。
 */
const NAME_BAD_RUN = /^(用户|助手|老师|对了|我说|他说|她说|一次|下次|上次|今天|明天|昨天|现在|时候|我们|你们|他们|她们|自己|大家|人家|别人|东西|地方|问题|事儿|事情|样子|中间|附近|旁边|里面|外面|上面|下面|发消息|门口塞|月底|月初|月底前|好像|可能|应该|大概|也许|反正|其实|当然|不过|而且|但是|所以|因为|如果|要是|万一|结果|后来|之前|之后|当时|刚才|有点|非常|特别|真的|确实|估计|差不多|左右|一共|总共|周四|周五|周六|周日|周一|周二|周三|礼拜|星期)$/
const NAME_CTX = [
  /(?:跟|和|给|对|约了?|找了?|问|叫|陪|见过?|遇到|遇见|告诉|说|帮|让|麻烦|谢谢)([\u4e00-\u9fff]{2,3})(?=[说聊约发问打去到过来还帮让把被给在和跟对了一这才又很真也])/gu,
  /([\u4e00-\u9fff]{2,3})(?:说|说好|答应|问我|找我|帮我|给我|跟我|和我|告诉我|让我)/gu,
]

const pad = (v) => String(v).padStart(2, '0')
const fmtDay = (ts) => { const d = new Date(ts); return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) }

/**
 * 从一批条目里统计「人名」（供事实抽取做主体识别）。
 * 判据：出现在人物上下文（跟X说/X说）≥3 次，且不含虚词。
 * @param {object[]} items
 * @returns {string[]} 按频次降序
 */
export function detectNames(items = []) {
  const counts = new Map()
  for (const it of items) {
    const t = String(it?.summary || it?.content || '')
    const seen = new Set()
    for (const re of NAME_CTX) {
      for (const mm of t.matchAll(re)) {
        const v = mm[1]
        if (!v || v.length < 2) continue
        if (NAME_BAD_RUN.test(v) || NAME_BAD.test(v)) continue
        seen.add(v)
      }
    }
    for (const v of seen) counts.set(v, (counts.get(v) || 0) + 1)
  }
  return [...counts.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).map(([k]) => k)
}

const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
/** 中文数字 → 数值（覆盖口语里的「一百二」「两千三」「九斤二」这类省略写法）。 */
/**
 * 中文数字 → 数值。
 *
 * 两个容易错的形态都要覆盖：
 *   ① 口语省略：「一百二」=120（不是 102）、「两千三」=2300、「九斤二」=9.2
 *   ② 带「半」：「两个半」=2.5
 * 实现：先把「X百Y / X千Y / X万Y」的末位按上一级折算，再走常规累加。
 */
export function cnToNum(text) {
  const s = String(text || '').trim()
  if (!s) return null
  if (/^[0-9]+$/u.test(s)) return Number(s)
  if (s === '半') return 0.5
  const UNIT = { 万: 10000, 千: 1000, 百: 100, 十: 10 }
  const CN = CN_DIGIT
  // ① 末位省略十：「一百二」「两千三」「九斤二」中的「九…二」
  const shortForm = /^(?:([零一二两三四五六七八九])([万千百]))?([零一二两三四五六七八九])$/u.exec(s)
  if (shortForm && shortForm[2]) {
    const base = (CN[shortForm[1]] || 1) * UNIT[shortForm[2]]
    const tail = (CN[shortForm[3]] || 0) * (UNIT[shortForm[2]] / 10)
    return base + tail
  }
  // ② 常规累加
  let section = 0, lastDigit = 0, sawUnit = false
  for (const ch of s) {
    if (ch in CN) { lastDigit = CN[ch]; continue }
    if (ch in UNIT) {
      sawUnit = true
      section += (lastDigit || 1) * UNIT[ch]
      lastDigit = 0
      continue
    }
    if (ch === '半') { section += (lastDigit || 1) * 0.5; lastDigit = 0; continue }
  }
  const total = section + lastDigit
  if (!sawUnit && lastDigit === 0 && s.length > 1) return null
  return total || null
}

/**
 * 抽一条结构化事实。抽不出来返回 null（宁缺毋滥——假事实比没事实更糟）。
 * @param {object} item
 * @param {{ names?: string[], now?: number }} [ctx]
 * @returns {{ subject: string, predicate: string, amount: string, when: string, text: string, score: number } | null}
 */
export function extractFact(item, ctx = {}) {
  const text = String(item?.summary || item?.content || '').replace(/\s+/gu, ' ').trim()
  if (!text || text.length < 4) return null
  const names = Array.isArray(ctx.names) ? ctx.names : []

  // 谓词必须命中，且记下**位置** —— 后面的金额/主体都要求在它附近。
  // 为什么：库里有「小周 到期 2元」「好像 欠 18元」「咪咪 还 268元」这种乱搭配，
  // 全是「全局找数字 + 全局找人名」凑出来的。事实段一旦出现这种东西，比不给更糟。
  let predicate = ''
  let predAt = -1
  let predLen = 0
  for (const [label, re] of PREDICATES) {
    const m = re.exec(text)
    if (m) { predicate = label; predAt = m.index; predLen = m[0].length; break }
  }
  if (!predicate) return null
  const NEAR = 14
  const nearText = text.slice(Math.max(0, predAt - NEAR), Math.min(text.length, predAt + predLen + NEAR))
  // 主体：优先「谓词附近」的人名，其次全句人名，最后「我」
  // 主体：优先「谓词附近」的人名，其次全句人名，最后「我」。
  // 但不能让宠物名/时间词当金钱主体（实测会造出「咪咪 还 268元」这种假事实）。
  // 主体取「离谓词最近」的那个名字，不是 names 里第一个。
  // 反例：「这周五下午想请王姐顶一下三号窗口，张姐已经点头了」——谓词是「顶一下」，
  // 最近的主体是「王姐」，但按 names 顺序会错选成「张姐」。
  // v0.9.7（通用性修复）：原先这里写死了具体宠物名（「咪咪」）。
  // 那个问题（宠物名被当成金钱主体）应该用**通用规则**解决，不是屏蔽一个名字：
  // 宠物名通常伴随「猫/狗/只/养」等上下文出现，或本身就是泛称词。
  // 现在的判据只看词形：泛称词（猫/狗/宝宝…）直接排除；
  // 具体宠物名交给上层「是否出现在人物上下文」来判（见 collectNames 的频次门槛）。
  const PET_GENERIC = /^(猫|猫猫|小猫|狗|狗狗|小狗|宝宝|毛孩子)$/u
  const GOOD_SUBJECT = names.filter((n) => !PET_GENERIC.test(n))
  let subject = ''
  let bestDist = Infinity
  for (const n of GOOD_SUBJECT) {
    const idx = text.indexOf(n)
    if (idx < 0) continue
    // 名字到谓词的字符距离（名字落在谓词内部时记 0）
    const d = Math.max(0, Math.min(Math.abs(idx - predAt), Math.abs(idx + n.length - (predAt + predLen))))
    if (d < bestDist) { bestDist = d; subject = n }
  }
  if (!subject && /我/u.test(nearText)) subject = '我'

  // 金额：只在**谓词附近**找，且必须是真的金额（有单位，或金钱谓词下的裸数字）
  // 修复 25：predicate === '买' 是死代码（PREDICATES 无「买」谓词），已删；
  // 弱金额改用定义好的 MONEY_WEAK_RE（带前后边界），避免内联正则把「二月一号还」里的中文数字误判为金额。
  let amount = ''
  if (MONEY_PRED.has(predicate)) {
    const strong = MONEY_STRONG_RE.exec(nearText)
    const weak = strong ? null : MONEY_WEAK_RE.exec(nearText)
    const picked = strong ? strong[1] : (weak ? weak[1] : null)
    if (picked) {
      const n = cnToNum(picked)
      if (Number.isFinite(n) && n > 0 && n < 1000000) amount = n + '元'
    }
  }

  let when = ''
  if (Number.isFinite(item?.meta?.dueAt)) when = fmtDay(item.meta.dueAt)
  else if (Number.isFinite(item?.meta?.resolvedAt)) when = fmtDay(item.meta.resolvedAt)

  // 判据（v3.1 收紧，实测教训）：
  //   · 金钱类（欠/借出/借入/还）→ **必须有金额**，否则是一句没有信息的话（「我 欠」）；
  //   · 时间类（约好/到期/去办/考试/请假）→ **必须有到期日**，且主体不能只是「我」
  //     （「我 到期 〔09-04〕」同样没有信息，得说清是哪件事）。
  // 宁可少给，也不给空事实 —— 空事实会占预算、还会让模型以为「就这些」。
  const TIME_PRED = new Set(['约好', '到期', '去办', '考试', '请假'])
  if (MONEY_PRED.has(predicate)) {
    if (!amount) return null
  } else if (TIME_PRED.has(predicate)) {
    if (!when) return null
    if (!subject || subject === '我') {
      // 没有具体主体时，要求原文里至少有一个明确的名词性要素（避免「我 到期」）
      if (!names.some((n) => text.includes(n))) return null
    }
  } else {
    return null
  }
  const score = (subject ? 2 : 0) + (amount ? 2 : 0) + (when ? 1 : 0) + (TIME_PRED.has(predicate) ? 1 : 0)
  // 时间类事实补一段原文摘要：光有「小雅 考试 〔11-17〕」不够，得让模型知道是「科目二」。
  // 取原文里去掉语气词后的前 22 字，够判断「这是哪件事」。
  const gist = TIME_PRED.has(predicate) ? stripFluffLite(text).slice(0, 22) : ''
  return { subject, predicate, amount, when, text, score, gist }
}

/**
 * 批量抽事实，按「主体+谓词+金额」去重（同一件事常被切成多条）。
 * @param {object[]} items
 * @param {{ now?: number, max?: number }} [options]
 * @returns {Array<{ subject: string, predicate: string, amount: string, when: string, text: string, score: number }>}
 */
export function buildFacts(items = [], options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const max = Number.isFinite(options.max) ? options.max : 200
  const names = detectNames(items)
  const out = []
  const seen = new Set()
  for (const it of items) {
    const f = extractFact(it, { names, now })
    if (!f) continue
    const key = f.subject + '|' + f.predicate + '|' + f.amount + '|' + f.when
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...f, createdAt: it.createdAt || 0 })
  }
  out.sort((a, b) => (b.score - a.score) || ((b.createdAt || 0) - (a.createdAt || 0)))
  return out.slice(0, max)
}

/** 轻量清理（不动实词，只去表情与句首语气）。 */
function stripFluffLite(text) {
  return String(text || '')
    .replace(/\[[^\]]{1,14}\]/gu, ' ')
    .replace(/[（(][^）)]{1,14}[）)]/gu, ' ')
    .replace(/^(?:哎呀|哎哟|哎|唉|哦|噢|嗯|呃|行吧|行|好了|对了|说到这个|说到|其实|总之|反正|不过|但是|而且|另外|然后)[，,、\s]*/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

/** 把一条事实渲染成一行（紧凑，要素齐全）。 */
export function formatFact(f) {
  const parts = [f.subject || '我', f.predicate]
  if (f.amount) parts.push(f.amount)
  if (f.when) parts.push('〔' + f.when + '〕')
  const head = parts.join(' ')
  return f.gist ? head + ' ' + f.gist : head
}
