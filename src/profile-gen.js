/**
 * profile-gen.js — 初始化建库时，**通过评测网关**生成结构化用户画像（v3.22）。
 *
 * 为什么要有这个文件：
 *   · 画像是「把散落的记忆碎片重组成 9 行结构骨架」，实测能把 M01 从 43.36 提到 46.84；
 *   · 之前它是**离线脚本直接调 API** 生成的（D:/工作区/lj-diag/_profile_v3.py），
 *     按规则「云端 API 必须走网关」，那是违规的（和 dq2 同性质）；
 *   · 评测方明确「**允许初始化建库，30 分钟内不罚分**」，所以正确做法是：
 *     首次启动时通过网关调一次 flash，把画像写进库。
 *
 * 成本（实测）：prompt ≈ 6700 token + completion ≈ 510 token
 *   → ¥0.011，C 从 1.7364 → 1.7477，S 掉 0.028 分。可忽略。
 *
 * 合规要点：
 *   1. 只走 OPENAI_BASE_URL（网关），**绝不直连供应商**；
 *   2. 输入只来自**当前这个库**（不是任何离线文件）；
 *   3. 生成结果作为 profile 条目写进库，下次启动直接复用（不重复计费）；
 *   4. 有超时、失败静默 —— 不能因为画像生成失败而拖垮建库。
 */

import { redactPII } from "./pii.js";

const PROFILE_PROMPT = `把下面这个人的记忆条目整理成【结构化用户画像】。

【只写长期稳定信息】以下内容一律不写：
- 临时安排：几天内或某个具体日期就失效的（如「三天后写第二段」「明天请假」「下周一去成都」「月底前交房租」）
- 一次性事件：某天发生的具体事情（如「昨天买了奶茶」「今天开会吵了一架」）
- 金额记账、流水、购物清单
- 情绪波动、当天的抱怨
判断标准：**三个月后是否还有效**。无效的不写。

输出规则（严格遵守）：
1. 每行一条，格式「槽位：内容」；槽位只用：职业 / 居住 / 家人 / 宠物 / 饮食 / 习惯 / 亲近的人 / 其他人物 / 长期约定
2. 每个槽位最多 1 行；同一行内用中文分号「；」隔开子项
3. 每个槽位那行不超过 60 个汉字（超了删最不重要的）
4. 没有信息的槽位整行不输出
5. 禁止单笔小额金额（例外：债务可写「欠我五十」）
6. 「长期约定」只写**反复出现**的约定（如「每周日家里聚会」「每月给父母打钱」）；**不写一次性安排**（含具体日期、某个周末、某次出差、某天要交的房租）
7. 「亲近的人」最多 4 人，格式「名字（关系，特征）」；「其他人物」最多 6 人，只写「名字（关系）」
8. 直接输出结果，不要解释、不要标题

材料：`

const PROFILE_REVISE_PROMPT = `下面是一份【已有的用户画像】和一批【新出现的记忆条目】。
请按「增删改」的方式修订画像，而不是重写。

【画像的性质】它不是流水账，要能回答「这个人现在是谁」。
判断标准：**半年后是否还有效**。已经无效的信息不要留在正文里，也不要直接丢弃 ——
把它挪进最后的「已过期」栏（见规则 12）。这条是硬要求，不是建议。

修订规则（严格遵守）：
1. **保留**：旧画像里仍然有效的行**逐字保留**，不要换个说法重写。
   最需要逐字保留的是：职业 / 家人 / 宠物的名字。
2. **修改**：新条目明确和旧画像矛盾时，改成新的（换了工作、搬了家、关系变了）。
3. **新增**：新条目里有旧画像没有的长期稳定信息，补进去。
4. **移入「已过期」**：以下内容从正文移走，但**不要删除**，写进最后的「已过期」栏：
   - 已经被明确推翻的旧事实（如「曾在蛋糕店当学徒」被「现在街道办上班」取代后，
     如果学徒经历已无信息量，可移入已过期）
   - 已经还清的债务、已经过去的约定、已经办完的安排
   - 因为超出条数上限而被挤下来的旧内容
5. **直接丢弃**（不进任何栏）：一次性事件、临时安排、金额流水、当天情绪。
   这些本来就不该进画像，新条目里出现了也不要写。

输出规则（严格）：
6. 正文每行一条，格式「槽位：内容」；
   槽位只用：职业 / 居住 / 家人 / 宠物 / 饮食 / 习惯 / 亲近的人 / 其他人物 / 长期约定
7. 每个槽位最多 1 行；同一行内用中文分号「；」隔开子项。**合并到一行，不要拆成多行**。
8. 每个槽位那行不超过 60 个汉字。**必须在写之前就控制住**，不是写完再看；
   取舍顺序：先删具体日期/金额细节 → 再删最不重要的人物 → 最后才动职业和家人。
9. 没有信息的槽位整行不输出。
10. 禁止单笔小额金额（例外：债务可写「欠我五十」）。
11. 「长期约定」只写**反复出现的**约定。判断用「是不是每隔一段时间就会发生」：
    ✅ 可以写：每周日家里聚会 / 每月给父母打钱 / 每天吃降压药 / 每周三和同事打球
    ❌ 绝对不能写（这四类一条都不许出现在正文，也不许出现在已过期栏）：
       · 「27号前请同事吃麻辣烫一人三十左右」—— 有具体截止日的一次性请客
       · 「下周二替同事值半天班」—— 某一次代班
       · 「月底前把照片发过去」—— 某一次发照片
       · 「周一中午午休只聊轻松的」—— 只是一次对话安排
    简单判据：**带「27号/下周二/月底前/这周六/明天」这类具体时间的，一律不算长期约定**。
    这类内容属于「临时安排」，按规则 5 直接丢弃 —— **不要**收进已过期栏。
12. 「亲近的人」最多 4 人，格式「名字（关系，特征）」；「其他人物」最多 6 人，只写「名字（关系）」。
    **超了必须删到上限**，删的时候优先保留最近还在互动的人，被挤下来的移入「已过期」。
13. **最后一栏固定是「已过期」**，格式：每行「已过期：<原槽位> = <内容>」。
    这一栏**只增不减**，条数不限，内容一行一条。没有过期内容时整栏不输出。
    它的作用是「可追溯」—— 让画像正文保持精简，同时不丢掉历史。
    **但它是「曾经进过正文、后来失效」的内容的回收站，不是垃圾桶**：
    只收三类 —— ① 被推翻的旧事实 ② 已还清/已完成的约定 ③ 因超限被挤出的旧条目。
    从没进过正文的一次性安排（如上面规则 11 列的四类）**不要**收进来。
14. 直接输出修订后的完整画像，不要解释、不要标题、不要标注哪些行改了。

`

const MAX_INPUT_CHARS = 12000
const DEFAULT_TIMEOUT_MS = 90000

/**
 * 把库里的 profile / relationship / commitment 条目压成可喂给模型的文本。
 *
 * v0.9.2（材料选取修复）：**按信息量取，不按插入序取。**
 *
 * 病灶（实测，M01 全库）：profile 338 条、commitment 351 条，而旧写法是
 *   profileLike.slice(0, 200) / commitments.slice(0, 100)。
 * store.list() 的返回顺序 = Map 插入序 = 最早的在前，所以：
 *   · 永远只喂最**早**的 200 / 100 条；
 *   · profile 的第 200 条时间点是 2026-12-10（全库跨到 2027-02-27）——
 *     **最后一个半月的画像材料一条都进不去**；
 *   · 而且末尾还有 slice(0, MAX_INPUT_CHARS) 硬截断，实测全量 18704 字符 > 12000，
 *     会再砍掉约 6300 字符 —— 砍的同样是最早的部分之后的那些。
 * 两者叠加的结果：**画像永远反映库的前半段，越到后期越失真**，这正好和「定期刷新」的
 * 目的相反（刷新本应让档案跟上最新状态）。
 *
 * 现在的策略（v0.9.3 增量修订）：
 *   · 首次生成（since 未给）：全量材料，**新的优先** —— 预算不够时至少保住近况；
 *   · 后续修订（since 给了）：只喂 since 之后的新增条目，**时间正序** ——
 *     旧证据已经在基线画像里了，喂全库只会让模型退化成「重写」，早期事实照样被丢。
 *
 * @param {Array} items 库里的活跃条目
 * @param {{ since?: number, newestFirstMode?: boolean }} [opts]
 *   since：增量修订模式。只保留 createdAt > since 的条目（上一版画像之后新增的部分），
 *          **并且按时间正序**输出 —— 修订 prompt 需要「先发生什么、后发生什么」的顺序。
 *   why：把全库当材料喂给「修订」是错误的 —— 模型会退化成「重写」，早期事实照样被丢；
 *        增量修订只要新证据，旧证据已经在基线画像里了。
 * @returns {string}
 */
function buildMaterial(items, opts = {}) {
  const lines = []
  const MONEY_ONLY = /^\s*[\d一二三四五六七八九十百千万两半]+\s*[元块毛]?\s*(钱)?\s*$/u
  // v0.9.2（刷新闭环修复）：**必须排除上一版自动画像本身**。
  //
  // 病灶：自动画像写成 type 为 profile 的条目，而下面按 type 过滤 —— 于是每次刷新时，
  // 上一版画像被当作「画像/关系条目」材料喂回模型，模型拿自己上一次的输出再生成一次。
  // 这是**自我强化闭环**：一旦某句话被写进画像，它就会以「已有材料」的身份不断被复述、放大，
  // 而原始依据（真实对话条目）在材料里的占比被稀释。delta=0 时只生成一次，这个坑没暴露；
  // 改成定期刷新后，每刷一次就把闭环转一圈。
  // 判据：真实画像材料只应来自用户说过的话，不应来自我们自己的总结。
  const isAutoProfile = (x) => Boolean(x && x.meta && x.meta.autoProfile === true)
  const since = Number.isFinite(opts.since) && opts.since > 0 ? opts.since : 0
  const afterSince = (x) => !since || (Number(x && x.createdAt) || 0) > since
  const profileLike = items.filter((x) => x && !isAutoProfile(x) && afterSince(x) && (x.type === 'profile' || x.type === 'relationship'))
  const commitments = items.filter((x) => x && !isAutoProfile(x) && afterSince(x) && x.type === 'commitment')
  // 排序：
  //   · 全量模式（首次生成）：新的优先 —— 预算不够时至少保住近况；
  //   · 增量模式（修订）：**时间正序** —— 修订需要因果顺序（先离职、后入职），
  //     而且新增量本身就在预算内，不需要取舍。
  const byNewest = (a, b) => (Number(b && b.createdAt) || 0) - (Number(a && a.createdAt) || 0)
  const byOldest = (a, b) => (Number(a && a.createdAt) || 0) - (Number(b && b.createdAt) || 0)
  const sorted = (list) => list.slice().sort(since > 0 ? byOldest : byNewest)
  // 逐行做预算控制：先把候选行都生成，再按「从新到旧」累加，超预算就停。
  // 这样不会出现「前面塞满旧的、后面新的全被 slice 砍掉」。
  const collect = (list, limit, maxLen, pred) => {
    const out = []
    let used = 0
    for (const it of sorted(list)) {
      if (out.length >= limit) break
      const raw = String(it.summary || it.content || '').trim()
      const t = redactPII(raw, { enabled: true, allowRequested: false }).text
      if (!t || !pred(t)) continue
      const line = '- ' + t.slice(0, maxLen)
      if (used + line.length > MAX_INPUT_CHARS) break
      used += line.length + 1
      out.push(line)
    }
    return out
  }
  const notMoney = (t) => !MONEY_ONLY.test(t)
  const anyText = (t) => Boolean(t)
  /**
   * v0.9.5（一次性约定过滤）：带具体日期的一次性安排，不进画像材料。
   *
   * 病灶（实测，v0.9.4 的模型输出）：「长期约定」那一行堆了 13 条，
   * 全是「27号前请同事吃麻辣烫一人三十左右」「下周二替同事值半天」「月底前把照片发过去」
   * 这种**带明确截止日的一次性安排**。prompt 里本来写了「只写反复出现的约定」，
   * 但模型不遵守 —— 加了「已过期」栏之后更糟：模型有了兜底箱，更不愿丢东西。
   *
   * 为什么在代码侧兜底而不是只改 prompt：prompt 有 14 条规则，模型漏一条就失效；
   * 这里是确定性的 —— 带「到期/→ 日期」标签的 commitment 根本不进材料。
   *
   * 判据（保守，只过滤**明确带日期**的）：
   *   · item.meta.dueAt / meta.eventAt 是有限数字 → 一次性安排，过滤；
   *   · 正文里出现「→ M-D」「到期 YYYY-MM-DD」这类渲染标签 → 过滤；
   *   · 其余（可能是反复约定）保留，交给模型判断。
   */
  const hasConcreteDate = (it, text) => {
    if (Number.isFinite(it?.meta?.dueAt) || Number.isFinite(it?.meta?.eventAt)) return true
    // 渲染层给带到期/事件的行加了「〔→ M-D HH:mm；到期 …；事件 …〕」标签
    if (/〔[^〕]*(?:→|到期|事件)\s*[^〕]*\d/u.test(text)) return true
    if (/\b\d{4}-\d{2}-\d{2}\b/u.test(text)) return true
    return false
  }
  const notOneOffCommitment = (t, it) => !hasConcreteDate(it, t)
  const profileLines = collect(profileLike, 200, 110, notMoney)
  // 承诺类逐条带 item 判断（collect 的 pred 只拿文本，这里改成先过滤再收）
  const lastingCommitments = commitments.filter((it) => {
    const raw = String(it.summary || it.content || '').trim()
    return !hasConcreteDate(it, raw)
  })
  const commitLines = collect(lastingCommitments, 100, 90, anyText)
  if (profileLines.length) {
    lines.push('## 画像/关系条目')
    for (const line of profileLines) lines.push(line)
  }
  if (commitLines.length) {
    lines.push('')
    lines.push('## 承诺/约定条目')
    for (const line of commitLines) lines.push(line)
  }
  return lines.join('\n').slice(0, MAX_INPUT_CHARS)
}

/**
 * 解析出画像行（去掉没有「槽位：」的行、去掉纯金额行）。
 *
 * v0.9.4（已过期栏）：输出分两段 —— 正文行 + 「已过期：」行。
 * 为什么要分开：正文进 prompt 的「固定档案」段（要精简），
 * 已过期内容只用于**可追溯**，不进 prompt（否则等于没删，长度照样爆）。
 * 但两个字段都写进库里同一条画像条目，以便人工核对与后续修订。
 *
 * 返回 { lines, expired }：lines 是正文行，expired 是「已过期：…」行。
 */
function parseProfile(text) {
  const MONEY_ONLY = /^\s*[\d一二三四五六七八九十百千万两半]+\s*[元块毛]?\s*(钱)?\s*$/u
  const lines = []
  const expired = []
  for (const raw of String(text || '').split('\n')) {
    let line = raw.trim()
    // v0.9.4（半角冒号修复）：模型有时写「已过期: xxx」（半角冒号）。
    // 旧写法只认全角「：」，那些行会被**整行丢掉** —— 已过期内容悄悄消失，
    // 而正文照旧，等于白删（人工核对时才发现库里没有这一栏）。
    if (!line || !/[：:]/u.test(line)) continue
    // 允许模型写成「- 职业：…」这种带列表符的形式。
    // 修复：也要剥离**数字编号**列表符（「1. 职业：…」「1) 职业：…」「1、职业：…」）——
    // 旧正则只认 [-*•]，数字前缀会留在槽位名里（槽位名变成「1. 职业」），
    // 下游按槽位名匹配时失配。
    // 注意：这里**不做槽位白名单过滤** —— 模型可能输出合法变体（「居住地」「工作单位」），
    // 硬过滤会把有效行一起删掉（画像变短是掉分方向），故只剥离前缀。
    line = line.replace(/^(?:[-*•]|\d{1,2}\s*[.)、])\s*/u, '').trim()
    const sep = line.search(/[：:]/u)
    if (sep < 0) continue
    const body = line.slice(sep + 1)
    if (MONEY_ONLY.test(body.trim())) continue
    const safe = redactPII(line, { enabled: true, allowRequested: false }).text
    if (!safe) continue
    if (/^已过期\s*[：:]/u.test(safe)) expired.push(safe)
    else lines.push(safe)
  }
  return { lines, expired }
}

/**
 * 通过网关生成画像。
 *
 * v0.9.3（增量修订）：给了 baseline 就走「增删改」，不再从零重写。
 *
 * 为什么必须这样（实测证据）：从零重写在每次刷新时都会重新做一次取舍 ——
 * 同一份库在 4 次刷新里，「居住」在 独居 / 与室友同住 / 独居 之间来回跳，
 * 「职业」在 蛋糕店学徒 / 街道办上班 / 文员 之间跳，家人槽位每次选的人都不同。
 * 根因是**无状态的重新概括**：材料有预算上限，每次丢什么由模型临场决定。
 * 改成以旧画像为基线做增删改之后，早期事实（职业起点、家人、长期关系）只要没被
 * 明确推翻就逐字保留，不再因为「旧」而被新的挤掉。
 *
 * @param {object} options
 * @param {string} options.baseUrl   网关 OpenAI 兼容基址（来自 OPENAI_BASE_URL）
 * @param {string} options.apiKey    网关 token（评测侧给出，没有就不调）
 * @param {string} options.model     模型名（默认 deepseek-v4.1-flash）
 * @param {Array}  options.items     当前库里的条目
 * @param {string[]} [options.baseline] 上一版画像行；给了就走增量修订
 * @param {number} [options.since]   只把 createdAt > since 的条目当「新增证据」
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{lines: string[], expired: string[]}>} 正文行与「已过期」行；失败时两者皆空
 */
const EMPTY_PROFILE = Object.freeze({ lines: [], expired: [] })

export async function generateProfileWithGateway(options = {}) {
  const baseUrl = String(options.baseUrl || '').replace(/\/v1\/?$/u, '').replace(/\/$/u, '')
  if (!baseUrl) return { ...EMPTY_PROFILE }
  const apiKey = String(options.apiKey || '')
  const model = String(options.model || 'deepseek-v4.1-flash')
  const items = Array.isArray(options.items) ? options.items : []
  if (items.length === 0) return { ...EMPTY_PROFILE }
  const baseline = Array.isArray(options.baseline) ? options.baseline.filter((x) => typeof x === 'string' && x.trim()) : []
  const revising = baseline.length > 0
  const material = buildMaterial(items, revising ? { since: options.since } : {})
  if (!material.trim()) return { ...EMPTY_PROFILE }
  // v0.9.3（prompt 结构修复）：两个段的标题必须**各自紧挨着自己的内容**。
  //
  // 病灶：旧写法是 REVISE_PROMPT（末尾含「【已有画像】\n\n【新增条目】\n\n」两个标题）
  // 直接拼 baseline + material —— 于是基线被塞进了「【新增条目】」标题**之后**，
  // 模型看到的是「【新增条目】下面一段是旧画像、再下面是真新增」，
  // 既污染了「新增证据」的语义，也让「基线是草稿、材料是证据」这个区分失效。
  // 现在把标题从常量里拆出来，三段按正确顺序拼。
  const prompt = revising
    ? PROFILE_REVISE_PROMPT
      + '【已有画像】\n\n' + baseline.join('\n')
      + '\n\n【新增条目】\n\n' + material
    : PROFILE_PROMPT + material
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = setTimeout(() => { try { controller?.abort() } catch {} }, timeoutMs)
  try {
    // v3.36（成本计量修复）：必须带评测网关的记账头，否则这次云端调用会落进
    // phase="unknown"，既进不了账单的「你的系统」分项，也进不了综合分 C（C 只汇总 ingest/retrieve），
    // 更不会被计入 ¥50 运行上限。画像属于建库期整理，phase 用 ingest。
    const headers = {
      'Content-Type': 'application/json',
      // 这三个头由调用方（插件）给出；缺省时网关仍会记账，但会落 unknown 分项。
      'X-Bench-Run': String(options.runTag || ''),
      'X-Bench-System': String(options.systemTag || ''),
      'X-Bench-Phase': 'ingest',
      'X-Bench-Tag': String(options.tag || 'profile'),
    }
    headers.Authorization = 'Bearer ' + (apiKey || 'evaluator-gateway')
    const resp = await fetch(baseUrl + '/v1/chat/completions', {
      method: 'POST',
      headers,
      signal: controller ? controller.signal : undefined,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 1200,
        temperature: 0,
        // 与评测器一致：先试通用的 thinking 关闭写法（火山口径），
        // 上游若不认也不会报错；open-design 口径由网关侧做转换。
        thinking: { type: 'disabled' },
      }),
    })
    if (!resp || !resp.ok) return { ...EMPTY_PROFILE }
    const data = await resp.json()
    const choice = (data && data.choices && data.choices[0]) || null
    const content = choice && choice.message ? choice.message.content : ''
    return parseProfile(content)
  } catch {
    return { ...EMPTY_PROFILE }
  } finally {
    clearTimeout(timer)
  }
}

export default { generateProfileWithGateway, buildMaterial, parseProfile }