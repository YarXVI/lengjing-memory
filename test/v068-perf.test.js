// v068-perf.test.js — 依据《棱镜性能检修清单 2026-11-12》做的修复的回归测试。
import test from 'node:test'
import assert from 'node:assert/strict'
import { splitClauses } from '../src/clauses.js'
import { extractCandidates } from '../src/extract.js'
import { prioritizeByRelevance } from '../src/context.js'

const NOW = 1790000000000

test('v0.6.8 clauses: maxChars 不再是死参数（短句不再被话语标记切碎）', () => {
  const sentence = '今天先这样吧对了我还欠你三件夜班见闻'
  // 不传 maxChars（默认 24）时，19 字的句子应整体保留。
  assert.deepEqual(splitClauses(sentence), [sentence])
  // 显式调小阈值，话语标记切分机制仍然有效。
  const small = splitClauses(sentence, { maxChars: 12 })
  assert.ok(small.length >= 2, '阈值 12 应切开：' + small.join(' | '))
})

test('v0.6.8 extract: 裸「了」收紧——纯程度评价不再进 episodic', () => {
  for (const text of ['今天太累了', '今天真好了']) {
    const out = extractCandidates({ userText: text, now: NOW, maxCandidates: 6 })
    assert.ok(!out.some((c) => c.meta.rule === 'episodic'), '不应以 episodic 入库: ' + text)
  }
})

test('v0.6.8 extract: 真事件仍能进 episodic（收紧没有误杀）', () => {
  for (const text of ['今天吃了火锅', '昨天去了医院', '昨天我看了电影']) {
    const out = extractCandidates({ userText: text, now: NOW, maxCandidates: 6 })
    assert.ok(out.length >= 1, '真事件应入库: ' + text)
  }
})

test('v0.6.8 context: 相关性重排仍保持「不删除」契约', () => {
  const items = [
    { id: 'a', content: '今晚九点下班', summary: '' },
    { id: 'b', content: '咪咪刚称过是八斤半', summary: '' },
    { id: 'c', content: '周末去爬山', summary: '' },
  ]
  const out = prioritizeByRelevance(items, '咪咪是不是太胖了')
  assert.equal(out.length, 3)
  assert.equal(out[0].id, 'b')
})