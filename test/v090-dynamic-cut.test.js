// v0.9.0 P1: dynamicCut —— 按精排分动态截断
//
// 病灶（实测 0.8.16 全量 + M01 真库 29 题扫描）：
//   · 块内精度只有 1.1%（707 行块内容里仅 8 行是 evidence）；
//   · 排名第一的行也只有 13.8% 概率是 evidence —— 排序从第 1 行起就没有区分力；
//   · 检索分（RRF 融合分）对 evidence 与噪声几乎无差异；
//   · 精排分（cross-encoder logit）差异极大：evidence p50 = +3.32、噪声 p50 = −2.27。
//
// 所以判据只能是「精排分够不够」，不是「名次够不够前」。
// 这是「按分数截断」而不是「按名次截断」——两者在预算固定的块里结果完全不同。
//
// v1.0 修订（离线 96 题扫描）：absFloor 只管「排序优先级」，不再兼任「容量闸门」。
//
// 2026-11-28：**删除「用未精排条目补满到 kMax」这条路径**（原 fillToKMax / 产品键
// dynamicCutFill）。修好 target 计算让补位真正生效后，M01 全量实测 49.41 → 44.27
// （−5.14），其中补位贡献 −3.40：80ms 精排窗口只覆盖前 4–8 条，补进来的是没有精排分的
// 尾部队列，直接稀释块内精度。现在只保留「过 absFloor 的条目 + 保底 kMin」这一条路径
// （即原 dynamicCutFill:false 的行为）。`fillMode:'legacy'` 分支保留，仅供 A/B 与复现历史。

import test from 'node:test'
import assert from 'node:assert/strict'
import { dynamicCut, DYNAMIC_CUT_DEFAULTS } from '../src/context.js'

const mk = (id, score) => (score === undefined ? { id, content: 'x' } : { id, content: 'x', rerankScore: score })

// ---------------------------------------------------------------- legacy 回退分支（fillMode:'legacy'）
test('v0.9.0: 低于 absFloor 的条目被剪掉', () => {
  const items = [mk('a', 3.5), mk('b', 2.1), mk('c', -1.0), mk('d', -2.5)]
  const out = dynamicCut(items, { absFloor: 1.0, kMin: 1, kMax: 8 })
  assert.deepEqual(out.map((x) => x.id), ['a', 'b'], '只应保留 ≥1.0 的两条')
})

test('v0.9.0: 全部低于 absFloor 时保底 kMin 条（D5，不能空块）', () => {
  const items = [mk('a', -1.0), mk('b', -2.0), mk('c', -3.0)]
  const out = dynamicCut(items, { absFloor: 1.0, kMin: 3, kMax: 8, fillMode: 'legacy' })
  assert.equal(out.length, 3, '保底应保留 kMin=3 条，实际 ' + out.length)
  assert.deepEqual(out.map((x) => x.id), ['a', 'b', 'c'], '保底时按分数降序')
})

test('v0.9.0: 过 floor 的不足 kMin 时用无精排分条目保底到 kMin（floor 模式）', () => {
  // 2026-11-28：原用例走 legacy + fillToKMax:false 验证「补到 kMin」；该开关删除后，
  // 生产路径（floor）的 kMin 保底只从**无精排分**条目补，故改用无分数条目表达同一约束
  // （floor 模式不再从「低于 floor 的 scored」补，那会让 absFloor 形同虚设）。
  const items = [mk('a', 3.0), { id: 'nos1', content: 'x' }, { id: 'nos2', content: 'x' }]
  const out = dynamicCut(items, { absFloor: 1.0, kMin: 2, kMax: 8 })
  assert.equal(out.length, 2, '只有 1 条达标，应补到 kMin=2')
  assert.deepEqual(out.map((x) => x.id), ['a', 'nos1'], '无分数条目按入参顺序接尾')
})

test('v0.9.0: 超过 kMax 时按分数截到 kMax', () => {
  const items = []
  for (let i = 0; i < 15; i += 1) items.push(mk('m' + i, 10 - i))
  const out = dynamicCut(items, { absFloor: 0, kMin: 3, kMax: 8, fillMode: 'legacy' })
  assert.equal(out.length, 8, '应截到 kMax=8')
  assert.deepEqual(out.map((x) => x.id), ['m0','m1','m2','m3','m4','m5','m6','m7'])
})

test('v0.9.0: 无分数条目（精排降级/超时未覆盖）不参与阈值，只在名额未满时补位', () => {
  const items = [mk('a', 2.0), { id: 'nos', content: 'x' }]
  // 达标 1 条，kMin=3 → 用无分数条目补到 3？但只有 2 条总候选
  const out = dynamicCut(items, { absFloor: 1.0, kMin: 3, kMax: 8, fillMode: 'legacy' })
  assert.equal(out.length, 2, '总候选只有 2 条，不应凭空多出')
  assert.ok(out.some((x) => x.id === 'a'), '有分数的应保留')
})

test('v0.9.0: 完全没有分数时原样返回前 kMax（调用方本不该走到这里）', () => {
  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]
  const out = dynamicCut(items, { absFloor: 1.0, kMin: 3, kMax: 2, fillMode: 'legacy' })
  assert.equal(out.length, 2, '无分数时应直接截到 kMax')
})

test('v0.9.0: 空输入返回空，不抛', () => {
  assert.deepEqual(dynamicCut([], {}), [])
  assert.deepEqual(dynamicCut(null, {}), [])
})

test('v0.9.0: 同分保持入参顺序（稳定排序）', () => {
  const items = [mk('a', 2.0), mk('b', 2.0), mk('c', 2.0)]
  const out = dynamicCut(items, { absFloor: 1.0, kMin: 1, kMax: 8, fillMode: 'legacy' })
  assert.deepEqual(out.map((x) => x.id), ['a', 'b', 'c'])
})

// ---------------------------------------------------------------- v1.0 新语义（默认 floor 模式）
test('v1.0: 默认参数（absFloor=1.0 / kMin=3 / kMax=12）', () => {
  assert.equal(DYNAMIC_CUT_DEFAULTS.absFloor, 1.0)
  assert.equal(DYNAMIC_CUT_DEFAULTS.kMin, 3)
  assert.equal(DYNAMIC_CUT_DEFAULTS.kMax, 12)
  // 2026-11-28：fillToKMax（产品键 dynamicCutFill）已彻底删除，DEFAULTS 里不应再出现该键。
  assert.equal(Object.hasOwn(DYNAMIC_CUT_DEFAULTS, 'fillToKMax'), false, 'fillToKMax 应已删除')
})

test('v1.0: 不再用未精排条目补满 kMax（dynamicCutFill 已删除，2026-11-28）', () => {
  // 本用例原断言「6 条有分 + 18 条无分、kMax=12 → 装满 12 条」。
  // A/B 实测该补位使 M01 全量 49.41 → 44.27（补位贡献 −3.40），功能整体删除；
  // 现在只保留过 absFloor 的 3 条（s0=2.0 / s1=1.5 / s2=1.0），无分条目不进块。
  const items = []
  for (let i = 0; i < 6; i += 1) items.push(mk('s' + i, 2 - i * 0.5))
  for (let i = 0; i < 18; i += 1) items.push({ id: 'u' + i })
  const out = dynamicCut(items, { absFloor: 1.0, kMin: 3, kMax: 12 })
  assert.equal(out.length, 3, 'kMax=12 也不补位，只保留过 floor 的 3 条，实际 ' + out.length)
  assert.deepEqual(out.map((x) => x.id), ['s0', 's1', 's2'], '只保留有精排分且过 absFloor 的')
})

test('legacy: 补满到 kMax（低于 floor 的排后面，仍保留）', () => {
  // 2026-11-28：这条断言的是 legacy 分支的历史补位语义（absFloor 被抵消），
  // 生产路径（floor）已不再补满到 kMax，见上面的「不再用未精排条目补满 kMax」。
  // 2 条达标 + 2 条低分 + 1 条无分数 = 5 条候选，kMax=8 → 全部保留
  const items = [mk('a', 3.0), mk('b', 1.5), mk('c', -1.0), mk('d', -2.0), { id: 'e' }]
  const out = dynamicCut(items, { absFloor: 1.0, kMin: 1, kMax: 8, fillMode: 'legacy' })
  assert.deepEqual(out.map((x) => x.id), ['a', 'b', 'c', 'd', 'e'],
    '过 floor 的在前，低分按分数序，无分数按入参序接尾')
})

test('legacy: 补位只在 kMax 之内，不会超过', () => {
  const items = []
  for (let i = 0; i < 20; i += 1) items.push(mk('m' + i, 5 - i))
  const out = dynamicCut(items, { absFloor: 4.5, kMin: 1, kMax: 4, fillMode: 'legacy' })
  assert.equal(out.length, 4, '应补满到 4 条')
  assert.deepEqual(out.map((x) => x.id), ['m0', 'm1', 'm2', 'm3'])
})

test('legacy: 精排只覆盖前几条时，未被覆盖的候选能补进块（仅 legacy 分支）', () => {
  // 真实链路形态：topN=8 打分，其余无分数；legacy 分支把 kMax=12 装满。
  // 生产路径（floor）不补位，同样输入只返回 3 条 —— 见上面的新用例。
  const items = []
  for (let i = 0; i < 6; i += 1) items.push(mk('s' + i, 2 - i * 0.5))
  for (let i = 0; i < 18; i += 1) items.push({ id: 'u' + i })
  const out = dynamicCut(items, { absFloor: 1.0, kMin: 3, kMax: 12, fillMode: 'legacy' })
  assert.equal(out.length, 12, 'kMax=12 应装满 12 条，实际 ' + out.length)
  assert.deepEqual(out.slice(0, 6).map((x) => x.id), ['s0','s1','s2','s3','s4','s5'], '有分数的排前')
  assert.deepEqual(out.slice(6).map((x) => x.id), ['u0','u1','u2','u3','u4','u5'], '无分数按检索名次接尾')
})