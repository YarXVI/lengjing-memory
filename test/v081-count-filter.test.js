// v0.8.1: D3 count filter —— 无后缀同质语料的召回完备性（补丁单 §4 I2b）
//
// 为什么这条必须单独存在：
//   0.8.0 的 I2 语料带唯一后缀（`第 b{i} 条`），那个后缀产生的 bigram 在全库 df=1，
//   候选池只有 1–2 条，**永远不会触发 cap** —— 测试从构造上替实现绕开了缺陷。
//   补丁单实测：无后缀同质 14k 库漏检率 9.7%，且是**确定性**漏检（目标入库晚就永远召不回）。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MemoryStore } from '../src/store.js'
import { tokenize } from '../src/tokenize.js'

const T = 0.75
const HEAD = ['上个月', '昨天', '前天', '这个月', '上周', '上周末']
const WHEN = ['下午', '上午', '晚上', '中午', '清晨']
const ACT = ['到菜市场还体检报告帮房东', '去图书馆拿体检报告替我妈', '去图书馆买体检报告跟同事',
  '去社区医院拿体检报告给老王', '来公司交材料帮同事', '去银行取钱给朋友',
  '去超市买牛奶给邻居', '去邮局寄包裹给同学', '去修理厂取车给家人']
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

test('I2b 无后缀同质语料召回完备（同族条目数 > cap 时不得按入库顺序丢弃）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-i2b-'))
  const store = new MemoryStore({ dir })
  await store.init()
  try {
    // 无唯一后缀：只有 HEAD×WHEN×ACT 的组合，同族条目数远超 cap(800)
    const ITEMS = 9000
    for (let i = 0; i < ITEMS; i += 1) {
      const body = HEAD[i % HEAD.length]
        + WHEN[Math.floor(i / HEAD.length) % WHEN.length]
        + ACT[Math.floor(i / (HEAD.length * WHEN.length)) % ACT.length]
      store.add({ type: 'episodic', content: body, summary: body })
    }
    const rnd = mulberry32(23)
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
    let eligible = 0
    const missed = []
    for (let i = 0; i < 200 && eligible < 40; i += 1) {
      const baseText = pick(HEAD) + pick(WHEN) + pick(ACT)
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
    // 防空转：eligible 太少时测试等于什么都没测
    assert.ok(eligible >= 30, '达标变体太少(' + eligible + ')，测试无效')
    assert.equal(missed.length, 0, '无后缀语料漏检 ' + missed.length + ' 条: ' + JSON.stringify(missed.slice(0, 3)))
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('I2b 语料本身必须不带唯一后缀（否则测试会重新变空转）', () => {
  // 这条是「测试有效性」的元断言：一旦有人给同质语料加上唯一编号，
  // 就会重新引入 df=1 锚点，把缺陷掩盖掉。
  const SOURCE = fs.readFileSync(new URL('../eval/dedup-bench.mjs', import.meta.url), 'utf8')
  const homoBlock = SOURCE.slice(SOURCE.indexOf('I2b 召回完备'), SOURCE.indexOf('D1 精确路径单独计时'))
  assert.ok(homoBlock.length > 0, '找不到 I2b 段落')
  assert.ok(!/第 b\d*' \+ i \+ ' 条/.test(homoBlock), 'I2b 语料又带上了唯一后缀')
  assert.ok(!/\+ i \+/.test(homoBlock), 'I2b 语料里出现了 i 这类唯一编号')
})
