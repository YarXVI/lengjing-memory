#!/usr/bin/env node
// eval/dedup-bench.mjs —— findNearDuplicate 的本地合成库性能基准（开发计划 D6）
//
// 原则：
//   · 造 14,000 条合成记忆，**全部使用通用词表，不取自任何评测题面**；
//   · 同时跑 I2（召回完备）：性能不能靠漏检换来；
//   · 不放进 test/ 主套件（它跑 14k 建库，分钟级，会让日常 `npm test` 变慢）。
//
// 用法：
//   node eval/dedup-bench.mjs
//   node eval/dedup-bench.mjs --items 14000 --rounds 200

import { pathToFileURL } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const { MemoryStore, normalizeText } = await import(pathToFileURL(path.join(here, '..', 'src', 'store.js')).href)
const { tokenize } = await import(pathToFileURL(path.join(here, '..', 'src', 'tokenize.js')).href)

const args = process.argv.slice(2)
const num = (name, fallback) => {
  const i = args.indexOf('--' + name)
  return i >= 0 && Number(args[i + 1]) > 0 ? Number(args[i + 1]) : fallback
}
const ITEMS = num('items', 14000)
const ROUNDS = num('rounds', 200)
const T = 0.75

// 通用槽位词表（不取自题库）
const HEAD = ['上个月', '昨天', '前天', '这个月', '上周', '上周末', '去年', '月初']
const WHEN = ['下午', '上午', '晚上', '中午', '清晨', '傍晚']
const ACT = [
  '到菜市场还体检报告帮房东', '去图书馆拿体检报告替我妈', '去图书馆买体检报告跟同事',
  '去社区医院拿体检报告给老王', '来公司交材料帮同事', '去银行取钱给朋友',
  '去超市买牛奶给邻居', '去邮局寄包裹给同学', '去修理厂取车给家人',
]
const CHARS = '一二三四五六七八九上下前后左右大小'

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function jaccard(a, b) {
  const A = new Set(tokenize(a)), B = new Set(tokenize(b))
  let inter = 0
  for (const t of A) if (B.has(t)) inter += 1
  const union = A.size + B.size - inter
  return union > 0 ? inter / union : 0
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bench-'))
const store = new MemoryStore({ dir })
await store.init()
const rnd = mulberry32(17)
const pick = (arr) => arr[Math.floor(rnd() * arr.length)]

console.log('=== 建库 ' + ITEMS + ' 条（通用词表）===')
const tBuild0 = Date.now()
for (let i = 0; i < ITEMS; i += 1) {
  const body = pick(HEAD) + pick(WHEN) + pick(ACT) + '（第 ' + i + ' 条）'
  store.add({ type: 'episodic', content: body, summary: body })
}
console.log('建库耗时 ' + (Date.now() - tBuild0) + ' ms，库大小 ' + store.items.size)

// ---- 性能：p95 ----
console.log('')
console.log('=== findNearDuplicate 耗时（' + ROUNDS + ' 次随机查询）===')
const samples = []
for (let i = 0; i < ROUNDS; i += 1) {
  const q = pick(HEAD) + pick(WHEN) + pick(ACT)
  const t0 = process.hrtime.bigint()
  store.findNearDuplicate(q, { threshold: T, maxCandidates: 200 })
  samples.push(Number(process.hrtime.bigint() - t0) / 1e6)
}
samples.sort((a, b) => a - b)
const p = (q) => samples[Math.min(samples.length - 1, Math.floor(samples.length * q))].toFixed(2)
console.log('  p50=' + p(0.5) + 'ms  p95=' + p(0.95) + 'ms  p99=' + p(0.99) + 'ms  max=' + samples[samples.length - 1].toFixed(2) + 'ms')
const p95 = Number(p(0.95))

// ---- I2：召回完备（性能不能靠漏检换来）----
// ---- I2：带唯一后缀（旧口径，保留以便对照）----
console.log('')
console.log('=== I2 召回完备（带唯一后缀，旧口径）===')
let eligible = 0
const missed = []
for (let i = 0; i < 200; i += 1) {
  const baseText = pick(HEAD) + pick(WHEN) + pick(ACT) + '（第 b' + i + ' 条）'
  const saved = store.add({ type: 'episodic', content: baseText, summary: baseText })
  const at = Math.floor(rnd() * baseText.length)
  const variant = baseText.slice(0, at) + CHARS[Math.floor(rnd() * CHARS.length)] + baseText.slice(at + 1)
  if (variant === baseText) continue
  const j = jaccard(baseText, variant)
  if (j < T) continue
  eligible += 1
  const hits = store.findNearDuplicate(variant, { threshold: T, maxCandidates: 200 })
  if (!hits.some((h) => h.id === saved.id)) missed.push({ baseText, variant, j: j.toFixed(3) })
}
console.log('  达标变体 ' + eligible + ' / 漏召回 ' + missed.length)
for (const m of missed.slice(0, 5)) console.log('    漏检 J=' + m.j + ' ' + JSON.stringify(m.baseText) + ' -> ' + JSON.stringify(m.variant))

// ---- I2b（v0.8.1 补丁单 §4）：无后缀同质语料 —— 这是 0.8.0 的盲区 ----
//
// 为什么必须单独做这一档：带唯一后缀时 `第 b{i} 条` 产生全库 df=1 的 bigram，
// 候选池只有 1–2 条，**永远不会触发 cap** —— 测试从构造上替实现绕开了缺陷。
// 无后缀时同族条目数 > cap，旧实现在这里会确定性地漏检。
console.log('')
console.log('=== I2b 召回完备（无后缀同质语料）===')
let eligibleB = 0
const missedB = []
const HOMO = new MemoryStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bench-homo-')) })
await HOMO.init()
for (let i = 0; i < ITEMS; i += 1) {
  // 只按组合循环，**不加任何唯一后缀/ID**
  const body = HEAD[i % HEAD.length] + WHEN[Math.floor(i / HEAD.length) % WHEN.length] + ACT[Math.floor(i / (HEAD.length * WHEN.length)) % ACT.length]
  HOMO.add({ type: 'episodic', content: body, summary: body })
}
const rnd2 = mulberry32(23)
const pick2 = (arr) => arr[Math.floor(rnd2() * arr.length)]
// 重点测「改掉 WHEN 里的字」——这类替换产生 df=0 的 rare bigram，只能靠高频 posting 的并集
for (let i = 0; i < 200 && eligibleB < 40; i += 1) {
  const baseText = pick2(HEAD) + pick2(WHEN) + pick2(ACT)
  const saved = HOMO.add({ type: 'episodic', content: baseText, summary: baseText })
  const at = Math.floor(rnd2() * baseText.length)
  const variant = baseText.slice(0, at) + CHARS[Math.floor(rnd2() * CHARS.length)] + baseText.slice(at + 1)
  if (variant === baseText) continue
  const j = jaccard(baseText, variant)
  if (j < T) continue
  eligibleB += 1
  const hits = HOMO.findNearDuplicate(variant, { threshold: T, maxCandidates: 200 })
  if (!hits.some((h) => h.id === saved.id)) missedB.push({ baseText, variant, j: j.toFixed(3) })
}
console.log('  达标变体 ' + eligibleB + ' / 漏召回 ' + missedB.length + (eligibleB >= 30 ? '' : '  ← eligible 少于 30，测试无效'))
for (const m of missedB.slice(0, 5)) console.log('    漏检 J=' + m.j + ' ' + JSON.stringify(m.baseText) + ' -> ' + JSON.stringify(m.variant))
// 无后缀库单独测 p95（补丁单要求与带后缀场景分开列）
// 注意：无后缀库只有 270 种组合，随机拼出来的句子**常常正好是库里已有的原文**，
// 那样会被 D1 精确路径直接短路，测不到 D3 的真实成本（第一版就踩了这个坑：
// 报出 p95=0.02ms，快得不像话）。所以这里**刻意让查询文本不在库里**（改一个字），
// 逼它走 D3 的 count filter 路径。
const homoSamples = []
for (let i = 0; i < ROUNDS; i += 1) {
  const seed = pick2(HEAD) + pick2(WHEN) + pick2(ACT)
  const at = Math.floor(pick2([0.1,0.3,0.5,0.7,0.9].map(x=>x)) * seed.length)
  const q = seed.slice(0, at) + pick2(CHARS.split('')) + seed.slice(at + 1)
  const t0 = process.hrtime.bigint()
  HOMO.findNearDuplicate(q, { threshold: T, maxCandidates: 200 })
  homoSamples.push(Number(process.hrtime.bigint() - t0) / 1e6)
}
homoSamples.sort((a, b) => a - b)
const hp = (q) => homoSamples[Math.min(homoSamples.length - 1, Math.floor(homoSamples.length * q))].toFixed(2)
console.log('  无后缀库 p50=' + hp(0.5) + 'ms  p95=' + hp(0.95) + 'ms  p99=' + hp(0.99) + 'ms')
const p95b = Number(hp(0.95))
HOMO.close()

// ---- 精确路径（D1）单独计时：它不依赖剪枝 ----
console.log('')
console.log('=== D1 精确路径单独计时（规范化文本哈希表）===')
const exactSamples = []
const exactText = pick(HEAD) + pick(WHEN) + pick(ACT)
for (let i = 0; i < ROUNDS; i += 1) {
  const t0 = process.hrtime.bigint()
  store.findNearDuplicate(exactText, { threshold: T, maxCandidates: 200 })
  exactSamples.push(Number(process.hrtime.bigint() - t0) / 1e6)
}
exactSamples.sort((a, b) => a - b)
console.log('  p50=' + exactSamples[Math.floor(exactSamples.length * 0.5)].toFixed(2) + 'ms  p95=' + exactSamples[Math.floor(exactSamples.length * 0.95)].toFixed(2) + 'ms')

store.close()
fs.rmSync(dir, { recursive: true, force: true })

// ---- 判定 ----
const ok = p95 < 50 && p95b < 50 && missed.length === 0 && missedB.length === 0 && eligible >= 100 && eligibleB >= 30
console.log('')
console.log('=== 判定 ===')
console.log('  I7 p95 < 50ms（带后缀）  : ' + (p95 < 50 ? 'PASS' : 'FAIL') + '  (' + p95 + 'ms)')
console.log('  I7 p95 < 50ms（无后缀）  : ' + (p95b < 50 ? 'PASS' : 'FAIL') + '  (' + p95b + 'ms)')
console.log('  I2 漏检 = 0              : ' + (missed.length === 0 ? 'PASS' : 'FAIL') + '  (' + missed.length + ' 条)')
console.log('  I2b 漏检 = 0             : ' + (missedB.length === 0 ? 'PASS' : 'FAIL') + '  (' + missedB.length + ' 条)')
console.log('  I2 eligible >= 100       : ' + (eligible >= 100 ? 'PASS' : 'FAIL') + '  (' + eligible + ')')
console.log('  I2b eligible >= 30       : ' + (eligibleB >= 30 ? 'PASS' : 'FAIL') + '  (' + eligibleB + ')')
console.log('  总体                     : ' + (ok ? 'PASS' : 'FAIL'))
process.exit(ok ? 0 : 1)
