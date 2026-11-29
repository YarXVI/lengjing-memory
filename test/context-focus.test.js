// context-focus.test.js — v0.6.0 聚焦渲染 / 片段渲染 / 段行数上限的回归测试
//
// 背景：v0.5.0 的 memoryLine() 调用了从未定义过的 focusedSummaryText()，
// 而 shrinkLine() 又把 focus 传成 ""，于是「聚焦渲染」在线上从未真正生效。
// 这组测试直接盯住三件事：focus 真的生效、clause 真的只渲染命中片段、
// 以及「不带新选项时的输出与旧行为逐字符一致」（防止修 bug 时改坏老路径）。
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildMemoryBlock, buildSectionedBlock, estimateTokens } from '../src/context.js'

const DAY = 86400000
const NOW = new Date(2026, 8, 24, 12, 0, 0).getTime() // 2026-09-24 本地时间

const summaryItem = (overrides = {}) => ({
  id: 'mem_summary',
  type: 'episodic',
  createdAt: NOW,
  updatedAt: NOW,
  importance: 0.7,
  summary: '09-16–09-22 会话：用户说最近在准备考试，周末的安排还没定。',
  content: [
    '会话摘要（09-16–09-22，12 条用户消息）：',
    '- 用户说最近在准备考试，周末的安排还没定。',
    '- 用户提到下个月打算去看海，具体日子还没定。',
    '- 用户顺手修好了家里的旧风扇。',
  ].join('\n'),
  meta: { kind: 'session-summary', startedAt: NOW - 6 * DAY, endedAt: NOW },
  ...overrides,
})

// ---------------------------------------------------------------- focus

test('focus: 摘要条目按提问在 content 里挑出相关句，拼在 summary 后面', () => {
  const item = summaryItem()
  const block = buildMemoryBlock([item], { now: NOW, compact: true, maxTokens: 500, focus: '看海的日子定了吗' })
  assert.ok(block.includes('下个月打算去看海'), '应把 content 里跟提问相关的句子补进来，实际：' + block)
  assert.ok(block.includes('准备考试'), 'summary 自身内容应保留')
  assert.ok(!block.includes('旧风扇'), '不相关的句子不应被带进来：' + block)
  // 补进来的句子不能和 summary 重复（同一句出现两次会把预算浪费掉）。
  assert.equal((block.match(/准备考试/gu) || []).length, 1, 'summary 已有的句子不应重复：' + block)
})

test('focus: 摘要里没有的全文在 content 里时，不带 focus 就看不到（证明 focus 是必要的）', () => {
  const item = summaryItem()
  const plain = buildMemoryBlock([item], { now: NOW, compact: true, maxTokens: 500 })
  assert.ok(!plain.includes('看海'), '不带 focus 时不应凭空补句：' + plain)
  const focused = buildMemoryBlock([item], { now: NOW, compact: true, maxTokens: 500, focus: '看海' })
  assert.ok(focused.includes('看海'), '带 focus 时应补出相关句：' + focused)
})

test('focus: 提问在 content 里完全沾不上时原样返回 summary', () => {
  const item = summaryItem()
  const block = buildMemoryBlock([item], { now: NOW, compact: true, maxTokens: 500, focus: '量子色动力学' })
  assert.equal(block, '- (episodic, 2026-09-24) 09-16–09-22 会话：用户说最近在准备考试，周末的安排还没定。')
})

test('focus: 内部异常必须退回 summary，绝不把整块记忆带崩', () => {
  const item = summaryItem()
  // focus 是一个 toString 会抛错的对象：focusedSummaryText 内部 try/catch 必须兜住。
  const badFocus = { toString() { throw new Error('boom') } }
  let block = ''
  assert.doesNotThrow(() => { block = buildMemoryBlock([item], { now: NOW, compact: true, maxTokens: 500, focus: badFocus }) })
  assert.ok(block.includes('准备考试'), '异常时应退回 summary 文本，实际：' + block)
})

test('focus: summary 被 clip 到 120 字时，content 里的全文仍能被挑出来', () => {
  // 模拟真实入库形态：summary 是 200 字被 clip 成 120 字 + '…'，全文只在 content 里。
  const full = Array.from({ length: 20 }, (_, index) => `用户描述的第${index + 1}件日常小事`).join('，')
  const clipped = full.slice(0, 119) + '…'
  const tail = '用户提到下个月要带家人去看海，座位已经订好了。'
  const item = {
    id: 'mem_clip',
    type: 'episodic',
    createdAt: NOW,
    importance: 0.6,
    summary: clipped,
    content: `会话摘要：\n- ${full}。\n- ${tail}`,
    meta: { kind: 'session-summary' },
  }
  const block = buildMemoryBlock([item], { now: NOW, maxTokens: 600, focus: '看海的座位订了吗' })
  assert.ok(block.includes('座位已经订好了'), '被 clip 掉的全文句子应能从 content 补出来：' + block)
})

// ---------------------------------------------------------------- clause

test('clause: 长条目渲染命中片段，形如 - (episodic, 日期) 09-16–09-22 会话：<片段>', () => {
  const item = summaryItem()
  const block = buildMemoryBlock([item], {
    now: NOW,
    compact: true,
    maxTokens: 500,
    clauseFocus: { mem_summary: { text: '用户提到下个月打算去看海，具体日子还没定' } },
  })
  assert.equal(block, '- (episodic, 2026-09-24) 09-16–09-22 会话：用户提到下个月打算去看海，具体日子还没定')
})

test('clause: 非紧凑前缀保留 id，span 取不到时只加「会话：」标签', () => {
  const item = summaryItem({ summary: '用户说最近在准备考试，周末的安排还没定。' })
  const block = buildMemoryBlock([item], {
    now: NOW,
    maxTokens: 500,
    clauseFocus: { mem_summary: { text: '用户提到下个月打算去看海' } },
  })
  assert.equal(block, '- [mem_summary] (episodic, 2026-09-24) 会话：用户提到下个月打算去看海')
})

test('clause: 普通条目（无会话前缀）只渲染片段正文，不贴错标签', () => {
  const long = '用户住在苏州，' + '平时喜欢在周末去山里徒步。'.repeat(12)
  const item = { id: 'mem_plain', type: 'semantic', createdAt: NOW, summary: long, content: long }
  const block = buildMemoryBlock([item], {
    now: NOW,
    maxTokens: 600,
    clauseFocus: { mem_plain: { text: '平时喜欢在周末去山里徒步' } },
  })
  assert.equal(block, '- [mem_plain] (semantic, 2026-09-24) 平时喜欢在周末去山里徒步')
})

test('clause: 对短条目不生效（正文不 > 3×片段长度），仍渲染整条', () => {
  const item = { id: 'mem_short', type: 'semantic', createdAt: NOW, summary: '用户喜欢乌龙茶', content: '用户喜欢乌龙茶' }
  const block = buildMemoryBlock([item], {
    now: NOW,
    maxTokens: 500,
    clauseFocus: new Map([['mem_short', { text: '乌龙茶' }]]),
  })
  assert.equal(block, '- [mem_short] (semantic, 2026-09-24) 用户喜欢乌龙茶')
})

test('clause: 支持 Map 形态的 clauseFocus，且空文本视为没有片段', () => {
  const item = summaryItem()
  const viaMap = buildMemoryBlock([item], {
    now: NOW,
    compact: true,
    maxTokens: 500,
    clauseFocus: new Map([['mem_summary', { text: '用户提到下个月打算去看海' }]]),
  })
  assert.ok(viaMap.includes('打算去看海'))
  assert.ok(!viaMap.includes('准备考试'), '片段渲染不应再带整条 summary：' + viaMap)

  const empty = buildMemoryBlock([item], {
    now: NOW,
    compact: true,
    maxTokens: 500,
    clauseFocus: { mem_summary: { text: '   ' } },
  })
  assert.equal(empty, buildMemoryBlock([item], { now: NOW, compact: true, maxTokens: 500 }), '空片段应退回旧渲染')
})

test('clause: 片段自带 span 时优先用片段的 span', () => {
  const item = summaryItem({ summary: '没有时间前缀的摘要正文，内容足够长足够长足够长足够长' })
  const block = buildMemoryBlock([item], {
    now: NOW,
    compact: true,
    maxTokens: 500,
    clauseFocus: { mem_summary: { text: '用户提到下个月打算去看海', span: '10-01–10-03' } },
  })
  assert.equal(block, '- (episodic, 2026-09-24) 10-01–10-03 会话：用户提到下个月打算去看海')
})

// ---------------------------------------------------------------- shrinkLine 保留 focus / clause

test('shrinkLine: 单行上限下 focus 仍然生效（v0.5.0 的根因回归）', () => {
  const item = summaryItem()
  const withFocus = buildMemoryBlock([item], { now: NOW, compact: true, maxTokens: 500, lineMaxTokens: 200, focus: '看海' })
  const withoutFocus = buildMemoryBlock([item], { now: NOW, compact: true, maxTokens: 500, lineMaxTokens: 200 })
  assert.ok(withFocus.includes('看海'), 'lineMaxTokens 生效时 focus 不能被丢掉：' + withFocus)
  assert.ok(!withoutFocus.includes('看海'), '对照：不带 focus 不应补句：' + withoutFocus)
  assert.ok(estimateTokens(withFocus) <= 200, '单行仍应受 lineMaxTokens 约束')
})

test('shrinkLine: 单行上限下 clause 仍然生效，且截断的是片段本身', () => {
  const long = '这一段是背景，' + '背景说明内容很长的填充句。'.repeat(20) + '用户提到下个月打算去看海，具体日子还没定。'
  const item = { id: 'mem_long', type: 'episodic', createdAt: NOW, summary: long, content: long }
  const block = buildMemoryBlock([item], {
    now: NOW,
    maxTokens: 400,
    lineMaxTokens: 30,
    clauseFocus: { mem_long: { text: '用户提到下个月打算去看海，具体日子还没定。' } },
  })
  assert.equal(block.split('\n').length, 1)
  assert.ok(block.startsWith('- [mem_long] (episodic, 2026-09-24) '), '前缀应保留：' + block)
  assert.ok(block.includes('用户提到下个月打算去看海'), '片段内容应保留：' + block)
  assert.ok(!block.includes('背景说明'), '整条正文不应再渲染：' + block)
  assert.ok(estimateTokens(block) <= 30, '片段行仍应压进单行上限，实际 ' + estimateTokens(block))
})

// ---------------------------------------------------------------- 段行数硬上限

test('sectionLines: 指定段的行数硬上限生效，且不受段预算影响', () => {
  const items = Array.from({ length: 5 }, (_, index) => ({
    id: 'mem_q' + index,
    type: 'semantic',
    summary: '用户喜欢乌龙茶' + index,
    importance: 0.5,
    createdAt: NOW,
  }))
  const sections = [{ key: 'query', title: '相关记忆', items }]
  const capped = buildSectionedBlock(sections, { maxTokens: 2000, now: NOW, sectionLines: { query: 2 } })
  assert.equal(capped.kept.query, 2, '应只保留 2 行，实际 ' + capped.kept.query)
  assert.equal(capped.block.split('\n').length, 2)
  assert.ok(capped.tokens < buildSectionedBlock(sections, { maxTokens: 2000, now: NOW }).tokens)

  const uncapped = buildSectionedBlock(sections, { maxTokens: 2000, now: NOW })
  assert.equal(uncapped.kept.query, 5, '不带 sectionLines 时行为不变')
})

test('sectionLines: 上限 0 / 未列出的段不限制，其他段照常渲染', () => {
  const a = Array.from({ length: 3 }, (_, index) => ({ id: 'mem_a' + index, type: 'semantic', summary: '档案' + index, createdAt: NOW }))
  const b = Array.from({ length: 3 }, (_, index) => ({ id: 'mem_b' + index, type: 'semantic', summary: '相关' + index, createdAt: NOW }))
  const result = buildSectionedBlock(
    [{ key: 'pin', title: '固定档案', items: a }, { key: 'query', title: '相关记忆', items: b }],
    { maxTokens: 2000, now: NOW, sectionLines: { pin: 0, query: 2 } },
  )
  assert.equal(result.kept.pin, 3, '0 表示不限制')
  assert.equal(result.kept.query, 2)
})

// ---------------------------------------------------------------- 旧行为一致性

// 旧实现的等价副本：v0.5.1 的 memoryLine（focus 只在无 meta.kind 时被忽略）。
// 用它逐字符比对，确保新选项缺省时没有任何隐性变化。
const formatDate = (ts) => {
  const date = new Date(Number.isFinite(ts) ? ts : Date.now())
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}
const legacyMemoryLine = (item, now, options = {}) => {
  const summary = String(item.summary || item.content || '').replace(/\s+/gu, ' ').trim()
  const type = item.type || 'semantic'
  const date = formatDate(item.createdAt || now)
  const prefix = options.compact ? `- (${type}, ${date}) ` : `- [${item.id}] (${type}, ${date}) `
  return `${prefix}${summary}`
}

test('旧行为一致: 不带 clauseFocus / focus 时逐字符等于 v0.5.1 的渲染', () => {
  const items = [
    { id: 'a', type: 'episodic', createdAt: NOW, summary: '用户周末去爬山' },
    { id: 'b', type: 'profile', createdAt: NOW, summary: '用户叫小林', compact: true },
    { id: 'c', type: 'semantic', createdAt: NOW, content: '只有 content 的条目' },
    { id: 'd', type: 'semantic', createdAt: NOW, summary: '带标注的条目', meta: { subject: 'third_party', subjectLabel: '妈妈', resolvedAt: NOW } },
  ]
  for (const item of items) {
    for (const compact of [false, true]) {
      const legacy = legacyMemoryLine(item, NOW, { compact })
      const current = buildMemoryBlock([item], { now: NOW, compact, maxTokens: 1000 })
      // 带标注的条目会多出〔…〕后缀，这是 v0.5.1 已有的行为，用 startsWith 校验前缀与正文。
      assert.ok(current === legacy || current.startsWith(legacy), `${item.id} compact=${compact} 渲染与旧版不一致：\n旧: ${legacy}\n新: ${current}`)
    }
  }
})

test('旧行为一致: buildSectionedBlock 的返回结构与分账在没有新选项时不变', () => {
  const items = Array.from({ length: 4 }, (_, index) => ({ id: 'mem' + index, type: 'semantic', summary: '记忆内容' + index, createdAt: NOW }))
  const result = buildSectionedBlock([{ key: 'query', title: '相关记忆', items }], { maxTokens: 2000, now: NOW })
  assert.deepEqual(Object.keys(result).sort(), ['block', 'kept', 'tokens', 'used'])
  assert.equal(result.kept.query, 4)
  assert.equal(result.tokens, estimateTokens(result.block))
})

// ---------------------------------------------------------------- 边界

test('边界: 空串 / null / 非字符串 focus 不抛错，也不产生多余输出', () => {
  const item = summaryItem()
  assert.equal(buildMemoryBlock([item], { now: NOW, maxTokens: 500, focus: '' }), buildMemoryBlock([item], { now: NOW, maxTokens: 500 }))
  assert.doesNotThrow(() => buildMemoryBlock([item], { now: NOW, maxTokens: 500, focus: null }))
  assert.doesNotThrow(() => buildMemoryBlock([item], { now: NOW, maxTokens: 500, focus: 42 }))
  // 没有 content 的摘要条目：focusedSummaryText 应原样返回 summary。
  const noContent = { id: 'mem_nc', type: 'episodic', createdAt: NOW, summary: '只有摘要没有全文', meta: { kind: 'session-summary' } }
  assert.equal(
    buildMemoryBlock([noContent], { now: NOW, maxTokens: 500, focus: '随便问问' }),
    '- [mem_nc] (episodic, 2026-09-24) 只有摘要没有全文',
  )
})

test('边界: buildMemoryBlock 的 maxLines 直接生效（段行数上限的另一条入口）', () => {
  const items = Array.from({ length: 6 }, (_, index) => ({ id: 'mem' + index, type: 'semantic', summary: '内容' + index, createdAt: NOW }))
  const capped = buildMemoryBlock(items, { now: NOW, maxTokens: 2000, maxLines: 3 })
  assert.equal(capped.split('\n').length, 3)
  assert.equal(buildMemoryBlock(items, { now: NOW, maxTokens: 2000 }).split('\n').length, 6, 'maxLines 缺省不限制')
})

test('边界: 首行就超预算时，focus 仍然能把相关句压进预算内', () => {
  const item = summaryItem()
  // 首行兜底压缩沿用旧排版（不带 compact），这里只校验「不超预算、前缀仍在、内容非空」。
  const block = buildMemoryBlock([item], { now: NOW, compact: true, maxTokens: 25, focus: '看海' })
  assert.ok(block.startsWith('- ['), '前缀应保留：' + block)
  assert.ok(estimateTokens(block) <= 25, '应压进预算，实际 ' + estimateTokens(block))
})

test('边界: focus 补句总长受限（不会一次吃光整段预算）', () => {
  const longTail = '用户提到下个月打算带全家人一起去看海，' + '细节说得很长很长。'.repeat(40)
  const item = summaryItem({ content: '会话摘要：\n- 用户说最近在准备考试。\n- ' + longTail })
  const block = buildMemoryBlock([item], { now: NOW, compact: true, maxTokens: 500, focus: '看海' })
  // 补进来的整句被截到 120 字以内：整行远小于「summary + 全文」。
  assert.ok(block.length < 400, '补句应被限长，实际长度 ' + block.length)
})
