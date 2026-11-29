// v0.8.21: 回退 0.8.19 的星期词补充
//
// 0.8.19 实测退步：M01 A 37.99 → 34.89（−3.10）、M02 34.45 → 30.12（−4.33），
// 块大小几乎未变（1983/1945 vs 1986/1945）——不是「装不下」，
// 是更多低价值条目挤掉了高价值条目。
//
// 我 0.8.19 的依据（入库率 62%→85%）本身的测量是对的，
// **但入库率不是目标——块内 required 覆盖率才是。** 入库多了，块里反而少了。
//
// 星期词作为「时间锚」仍然正确，但它不该同时被当作「这条值得记」的判据。
// 真要支持「周一前备好」这类句子，正确做法是只给 commitment 类型用，不给 episodic 用。
// 那需要单独设计，不在本版。

import test from 'node:test'
import assert from 'node:assert/strict'
import { shouldStoreEpisodic } from '../src/consolidate.js'

test('v2.2: 星期词**重新**成为 episodic 的时间锚（推翻 0.8.21 的回退）', () => {
  // 0.8.19 加回星期词掉了 M01 −3.10 / M02 −4.33，0.8.21 撤掉。
  // 但 2.x 的条件变了：块容量从 12 条到 300 条（稀释风险大幅下降），
  // 且入库仍要求 ACTION_VERB_RE 同时命中。实测条目数只 +0.6%（3297→3317）。
  // 逐题证据：轮 3271「让我周一前备好」是 due_day 的关键证据，旧规则下整条不入库。
  const text = '对了张姐又发消息了，说培训要带两张一寸照片，办证用的，让我周一前备好'
  assert.equal(shouldStoreEpisodic(text), true, '含「周一」+ 动作词「备好」应入库')
})

test('v0.8.21: 原有时间锚仍然有效（回归）', () => {
  assert.equal(shouldStoreEpisodic('今天下午去档案室替小周值半天'), true)
  assert.equal(shouldStoreEpisodic('昨天搬了六箱档案'), true)
  assert.equal(shouldStoreEpisodic('下周要去区政务中心培训'), true)
  assert.equal(shouldStoreEpisodic('明天上午去复查'), true)
})

test('v2.2: 源码里**必须**含星期词锚（推翻 0.8.21 的防回退断言）', async () => {
  // 见上一条：条件变了（块容量 300 条 + 仍需动作词），本条改为断言「有」。
  const fsmod = await import('node:fs')
  const src = fsmod.readFileSync(new URL('../src/consolidate.js', import.meta.url), 'utf8')
  const codePart = src.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n')
  assert.ok(codePart.includes('周[一二三四五六日天]'), 'TIME_ANCHOR_RE 缺少星期词锚')
})
