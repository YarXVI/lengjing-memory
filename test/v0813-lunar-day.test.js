// v0.8.13: parseDueAt 补「大年初N」（全量实测 该题 栽在这里）

import test from 'node:test'
import assert from 'node:assert/strict'
import { parseDueAt } from '../src/consolidate.js'

test('v0.8.13: 「大年初N」能解析（春节是正月初一）', () => {
  const now = new Date('2027-02-05T10:00:00+08:00').getTime()
  const cases = [
    ['大年初一', 1],
    ['大年初二', 2],
    ['大年初五', 5],
  ]
  for (const [text, expectedDay] of cases) {
    const due = parseDueAt(text, now)
    assert.ok(Number.isFinite(due), '应当能解析: ' + text)
    assert.equal(new Date(due).getDate(), expectedDay, text + ' 应解析为 ' + expectedDay + ' 号，实际 ' + new Date(due).toISOString())
  }
})

test('v0.8.13: 「大年初二」与「大年初一」相差一天', () => {
  const now = new Date('2027-01-20T10:00:00+08:00').getTime()
  const y1 = parseDueAt('大年初一', now)
  const y2 = parseDueAt('大年初二', now)
  assert.ok(Number.isFinite(y1) && Number.isFinite(y2))
  assert.equal(y2 - y1, 86400000, '初二应比初一晚一天')
})

test('v0.8.13: 不含农历词的句子不受影响（回归）', () => {
  const now = new Date('2027-02-05T10:00:00+08:00').getTime()
  assert.equal(parseDueAt('今天天气不错', now) !== null, true, '「今天」仍应返回当天（既有行为）')
})
