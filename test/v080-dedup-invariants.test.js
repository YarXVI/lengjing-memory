// v0.8.0: findNearDuplicate 不变量测试（开发计划 §3）
//
// 验收判据全部是**与题库无关的不变量**，不用「按 0.75 命中」或 M01 分数。
// 理由：tokenize 是字级 2-gram，改一个字会摧毁左右两个 bigram，相似度是离散台阶
// （1.000 / 0.778 / 0.765 / 0.750 / 0.733 / 0.714），句长一变判定就翻转。
// 所以 0.75 只能当「近似提示阈值」，不能当合并判据。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MemoryStore, normalizeText } from '../src/store.js'
import { tokenize } from '../src/tokenize.js'

const T = 0.75

function jaccard(a, b) {
  const A = new Set(tokenize(a))
  const B = new Set(tokenize(b))
  let inter = 0
  for (const t of A) if (B.has(t)) inter += 1
  const union = A.size + B.size - inter
  return union > 0 ? inter / union : 0
}

/** 固定种子，保证可复现（不留随机性）。 */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// 通用槽位词表，**不取自任何评测题面**
const HEAD = ['上个月', '昨天', '前天', '这个月', '上周', '上周末']
const WHEN = ['下午', '上午', '晚上', '中午', '清晨']
const ACT = ['到菜市场还体检报告帮房东', '去图书馆拿体检报告替我妈', '去图书馆买体检报告跟同事',
  '去社区医院拿体检报告给老王', '来公司交材料帮同事', '去银行取钱给朋友']
const CHARS = '一二三四五六七八九上下前后左右大小'

async function bigStore(count) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-inv-'))
  const store = new MemoryStore({ dir })
  await store.init()
  const rnd = mulberry32(11)
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
  for (let i = 0; i < count; i += 1) {
    const body = pick(HEAD) + pick(WHEN) + pick(ACT) + '（' + i + '）'
    store.add({ type: 'episodic', content: body, summary: body })
  }
  return { dir, store, rnd }
}

test('I1 完全相同必命中（3k 背景）', async () => {
  const { dir, store } = await bigStore(3000)
  try {
    const TEXT = '上个月下午到菜市场还体检报告帮房东'
    const saved = store.add({ type: 'semantic', content: TEXT, summary: TEXT })
    const hits = store.findNearDuplicate(TEXT, { threshold: T, maxCandidates: 200 })
    assert.ok(hits.length > 0, '完全相同的文本没命中')
    assert.equal(hits[0].id, saved.id)
    assert.equal(hits[0].similarity, 1)
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('I1 完全相同必命中（14k 背景）', async () => {
  const { dir, store } = await bigStore(14000)
  try {
    const TEXT = '昨天上午去图书馆拿体检报告替我妈'
    const saved = store.add({ type: 'semantic', content: TEXT, summary: TEXT })
    const hits = store.findNearDuplicate(TEXT, { threshold: T, maxCandidates: 200 })
    assert.ok(hits.some((h) => h.id === saved.id && h.similarity === 1), '14k 下完全相同没命中')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('I4 归一化等价：仅空白/全半角/结尾标点不同 → 判为完全相同', async () => {
  assert.equal(normalizeText('今天去银行取钱。'), normalizeText('今天去银行取钱'))
  assert.equal(normalizeText('今天  去银行取钱'), normalizeText('今天去银行取钱'))
  assert.equal(normalizeText('ＡＢＣ１２３'), normalizeText('ABC123'))
  assert.equal(normalizeText('今天去银行取钱！'), normalizeText('今天去银行取钱'))

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-inv-norm-'))
  const store = new MemoryStore({ dir })
  await store.init()
  try {
    const saved = store.add({ type: 'semantic', content: '今天去银行取钱', summary: '今天去银行取钱' })
    const hits = store.findNearDuplicate('今天  去银行取钱。', { threshold: T, maxCandidates: 200 })
    assert.ok(hits.some((h) => h.id === saved.id && h.similarity === 1), '归一化后没判成完全相同')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('I2 召回完备：200 次随机单字符替换，凡 J ≥ T 必须召回，eligible ≥ 100', async () => {
  const { dir, store, rnd } = await bigStore(3000)
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
  let eligible = 0
  const missed = []
  try {
    for (let i = 0; i < 200; i += 1) {
      const base = pick(HEAD) + pick(WHEN) + pick(ACT)
      const saved = store.add({ type: 'episodic', content: base, summary: base })
      const at = Math.floor(rnd() * base.length)
      // 替换**单个字符**（不是整个词槽）：tokenize 是字级 2-gram，
      // 按词槽替换时 200 组里 J ≥ 0.75 的是 0 组，测试会退化成空转。
      const variant = base.slice(0, at) + CHARS[Math.floor(rnd() * CHARS.length)] + base.slice(at + 1)
      if (variant === base) continue
      const j = jaccard(base, variant)
      if (j < T) continue
      eligible += 1
      const hits = store.findNearDuplicate(variant, { threshold: T, maxCandidates: 200 })
      if (!hits.some((h) => h.id === saved.id)) missed.push({ base, variant, j: j.toFixed(3) })
    }
    // 防空转：变体全部不达标时测试会「全绿但什么都没测」
    assert.ok(eligible >= 100, '达标变体太少(' + eligible + ')，测试无效')
    assert.equal(missed.length, 0, '漏召回 ' + missed.length + ' 条: ' + JSON.stringify(missed.slice(0, 3)))
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('I3 不因词频失效：改掉「最稀有且查询独有」的字，仍必须召回', async () => {
  // 构造：原条目 + 大量共享前缀背景，使「被改字符产生的 bigram」在库里不存在（df=0），
  // 只有原条目独有。旧实现若只取最稀有 token 当种子，候选集会退化。
  const { dir, store } = await bigStore(300)
  try {
    const base = '上个月下午到菜市场还体检报告帮房东'
    const saved = store.add({ type: 'semantic', content: base, summary: base })
    const variant = base.replace('下', '五')   // '下' 是首字的第二个字，改后会毁掉两个 bigram
    const j = jaccard(base, variant)
    assert.ok(j >= T, '预置条件不成立：J=' + j)
    const hits = store.findNearDuplicate(variant, { threshold: T, maxCandidates: 200 })
    assert.ok(hits.some((h) => h.id === saved.id), '改掉最稀有的字后漏检（J=' + j.toFixed(3) + '）')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('I5 不误合并：三点→二点、十号→十一号 不得被当成同一句', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-inv-i5-'))
  const store = new MemoryStore({ dir })
  await store.init()
  try {
    const A = store.add({ type: 'episodic', content: '下周二下午三点去社区医院拿体检报告', summary: '下周二下午三点去社区医院拿体检报告' })
    const B = store.add({ type: 'episodic', content: '下周二下午二点去社区医院拿体检报告', summary: '下周二下午二点去社区医院拿体检报告' })
    // 归一化后必须是**不同**的键（不能因为差一个字就被当成同一句）
    assert.notEqual(normalizeText('下周二下午三点去社区医院拿体检报告'), normalizeText('下周二下午二点去社区医院拿体检报告'))
    const hits = store.findNearDuplicate('下周二下午三点去社区医院拿体检报告', { threshold: 1, maxCandidates: 200 })
    assert.ok(!hits.some((h) => h.id === B.id), '「二点」被当成「三点」的完全相同')
    assert.ok(hits.some((h) => h.id === A.id), '自己反而没命中')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('I6 确定性：同一输入连续 100 次，返回顺序与集合一致', async () => {
  const { dir, store } = await bigStore(3000)
  try {
    const TEXT = '上个月下午到菜市场还体检报告帮房东'
    // 造 3 条同族近似（不同改法），检验排序是否稳定
    store.add({ type: 'semantic', content: TEXT, summary: TEXT })
    store.add({ type: 'semantic', content: TEXT.replace('菜市场', '超市'), summary: TEXT.replace('菜市场', '超市') })
    store.add({ type: 'semantic', content: TEXT.replace('房东', '室友'), summary: TEXT.replace('房东', '室友') })
    const first = store.findNearDuplicate(TEXT, { threshold: T, maxCandidates: 200 })
    const sig = JSON.stringify(first.map((h) => [h.id, h.similarity]))
    for (let i = 0; i < 100; i += 1) {
      const again = store.findNearDuplicate(TEXT, { threshold: T, maxCandidates: 200 })
      assert.equal(JSON.stringify(again.map((h) => [h.id, h.similarity])), sig, '第 ' + (i + 1) + ' 次返回顺序不一致')
    }
    // 必须按相似度降序
    for (let i = 1; i < first.length; i += 1) {
      assert.ok(first[i - 1].similarity >= first[i].similarity, '返回没有按相似度降序')
    }
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})
