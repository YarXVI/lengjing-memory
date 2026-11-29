// v0.8.16: startOfDayMs 未定义 —— 0.8.13 引入、连坏三版、导致 77% 的题记忆块为空
//
// 事故链（这是本项目最严重的一次静默失败）：
//   0.8.13 给 context.js 的 lineTags 加了 startOfDayMs(...) 调用（区分今天/明天到期），
//   但插入辅助函数定义的 replace 没匹配上锚点 —— 调用写了，定义没写。
//   后果：任何带 dueAt 的条目渲染时抛 ReferenceError
//   → renderAgentMemory 外层 catch（只 log.warn）→ return ''
//   → 记忆块整块为空，但**没有任何测试红、没有任何报错冒到上层**。
//
// 实测损失：0.8.15 全量 809 题里，【长期记忆】段在 77%（M01）/ 93%（M02）的题上为空；
// prompt 总长从 0.8.12 的 3508 掉到 1552（正好差一个块的大小）；
// M01 A 分 37.15 → 33.53 → 32.01 连续两版下滑。
//
// 本测试的判据不是「代码里有 startOfDayMs 这个名字」，而是**实际渲染带 dueAt 的条目并断言不抛**。
// 这样以后再漏定义、或改坏这个函数，都会红在这里。

import test from 'node:test'
import assert from 'node:assert/strict'
import { buildMemoryBlock } from '../src/context.js'

const DAY = 86400000

test('v0.8.16: 带 dueAt 的条目渲染不得抛异常（startOfDayMs 必须存在）', () => {
  const now = new Date('2026-11-13T10:00:00+08:00').getTime()
  const items = [
    { id: 'a', type: 'commitment', content: '下周去培训', summary: '下周去培训', createdAt: 1, meta: { status: 'open', dueAt: now + 7 * DAY } },
    { id: 'b', type: 'commitment', content: '明天还钱', summary: '明天还钱', createdAt: 1, meta: { status: 'open', dueAt: now + DAY } },
    { id: 'c', type: 'commitment', content: '今天交表', summary: '今天交表', createdAt: 1, meta: { status: 'open', dueAt: now } },
    { id: 'd', type: 'commitment', content: '已过期', summary: '已过期', createdAt: 1, meta: { status: 'expired', dueAt: now - DAY } },
  ]
  // 0.8.13~0.8.15 时这里会抛 ReferenceError: startOfDayMs is not defined
  const blk = buildMemoryBlock(items, { maxTokens: 400, now })
  assert.ok(blk && blk.length > 0, '带 dueAt 的条目必须能渲染出块，实际为空或抛异常')
  assert.ok(blk.includes('今天到期'), '当天到期应渲染「今天到期」')
  assert.ok(blk.includes('明天到期'), '明天到期应渲染「明天到期」')
  assert.ok(blk.includes('到期 2026-11-20') || blk.includes('到期'), '更远的应渲染普通「到期」')
})

test('v0.8.16: 三类到期标签的日粒度判定正确', () => {
  const today = new Date('2026-11-13T00:00:00+08:00').getTime()
  const mk = (id, dueAt) => ({ id, type: 'commitment', content: 'x', summary: 'x', createdAt: 1, meta: { status: 'open', dueAt } })
  const blk = buildMemoryBlock([
    mk('t', today + 3600000),        // 今天 01:00
    mk('m', today + 25 * 3600000),   // 明天 01:00
    mk('f', today + 8 * DAY),        // 8 天后
  ], { maxTokens: 400, now: today + 60000 })
  const lines = blk.split('\n')
  assert.equal(lines.length, 3, '三条都应渲染，实际 ' + lines.length)
  assert.ok(lines[0].includes('今天到期'))
  assert.ok(lines[1].includes('明天到期'))
  assert.ok(lines[2].includes('到期') && !lines[2].includes('今天') && !lines[2].includes('明天'))
})

test('v0.8.16: 源码里 startOfDayMs 必须有定义（调用与定义配对）', async () => {
  const fsmod = await import('node:fs')
  const src = fsmod.readFileSync(new URL('../src/context.js', import.meta.url), 'utf8')
  const calls = (src.match(/startOfDayMs\(/gu) || []).length
  const defs = (src.match(/function startOfDayMs\(/gu) || []).length
  assert.ok(calls > 0, '前提：应当存在调用')
  assert.equal(defs, 1, 'startOfDayMs 必须有且仅有 1 处定义（调用 ' + calls + ' 次）')
})
