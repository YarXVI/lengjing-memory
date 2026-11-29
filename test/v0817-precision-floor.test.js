// v0.8.17: blockPrecisionFloor 0.45 → 0.25（相对分闸门削掉了大量证据）
//
// 病灶（结构，非题库）：applyPrecisionFloor 只保留 score >= top1*floor 的候选。
//   floor=0.45 时，M01 真库（1057 条）50 道真实 query 里 **22 题**候选被砍到 10 条以下
//     （最少只剩 1 条）；
//   floor=0    时，**46 题**拿满 16 条；
//   floor=0.25 时，**37 题**拿满 16 条，只有 6 题被削。
//
// 这不是「砍尾巴」，是大面积砍掉证据 —— 而 aggregate/legacy 的证据覆盖本来只有 0.25–0.45，
// 再被削一遍就彻底进不了块。这是「证据覆盖 60% 缺失」的一个结构性来源。
//
// 判据：0.25 与 searchPrecisionFloor 对齐（同一套相对分语义，两处阈值不该差一倍）。
// 不看任何题库内容，可 A/B（BRIDGE_CFG='{"blockPrecisionFloor":0.45}' 回到旧值）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULTS } from '../index.js'
import { applyPrecisionFloor } from '../src/hybrid.js'

test('v0.8.18: blockPrecisionFloor 回退到 0.45（0.8.17 的 0.25 是明确退步）', () => {
  // 0.8.17 实测 M02 −7.25、总耗时 +10 分钟，注入量却没变（块早已满载）。
  // 教训：改「输入多少」之前先确认「输出是否已满载」。
  assert.equal(DEFAULTS.blockPrecisionFloor, 0.45, 'blockPrecisionFloor 应回退 0.45')
  assert.equal(DEFAULTS.searchPrecisionFloor, 0.25, 'searchPrecisionFloor 保持 0.25（工具路径，与块路径不同）')
})

test('v0.8.17: applyPrecisionFloor 的行为本身不变（只改默认值，不改算法）', () => {
  const entries = [
    { item: { id: 'a' }, score: 1.0 },
    { item: { id: 'b' }, score: 0.5 },
    { item: { id: 'c' }, score: 0.2 },
    { item: { id: 'd' }, score: 0.1 },
  ]
  // floor=0.45 → 保留 score >= 0.45：a, b
  assert.equal(applyPrecisionFloor(entries, 0.45).length, 2)
  // floor=0.25 → 保留 score >= 0.25：a, b
  assert.equal(applyPrecisionFloor(entries, 0.25).length, 2)
  // floor=0.1 → 保留全部 4 条
  assert.equal(applyPrecisionFloor(entries, 0.1).length, 4)
  // floor=0 → 不裁
  assert.equal(applyPrecisionFloor(entries, 0).length, 4)
  // 永远至少留 top1（不能清空）
  const extreme = [{ item: { id: 'x' }, score: 1.0 }, { item: { id: 'y' }, score: 0.01 }]
  assert.equal(applyPrecisionFloor(extreme, 0.9).length, 1, '闸门只砍尾巴，至少留 top1')
})

test('v0.8.18: 0.25 比 0.45 保留更多候选（算法本身不变，只是默认值回退）', () => {
  // 构造一条分数梯度，0.45 与 0.25 应当给出不同结果
  const entries = []
  for (let i = 0; i < 16; i += 1) entries.push({ item: { id: 'm' + i }, score: 1.0 - i * 0.04 })
  const at45 = applyPrecisionFloor(entries, 0.45).length
  const at25 = applyPrecisionFloor(entries, 0.25).length
  assert.ok(at25 >= at45, '0.25 应保留不少于 0.45 的候选，实际 ' + at25 + ' vs ' + at45)
  assert.ok(at25 > at45, '在这个梯度上 0.25 应当严格保留更多，实际 ' + at25 + ' vs ' + at45)
})
