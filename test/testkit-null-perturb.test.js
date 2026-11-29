import test from 'node:test'
import assert from 'node:assert/strict'
import { nullShuffleTail } from '../src/context.js'

const lines = Array.from({ length: 40 }, (_, i) => `- 09-${String(i + 1).padStart(2, '0')} 第 ${i} 行`)

test('nullShuffleTail: seed 0 = 原样返回', () => {
  assert.deepEqual(nullShuffleTail(lines, { seed: 0 }), lines)
})

test('nullShuffleTail: 前 headKeep 行不动，其余是同一组行的重排', () => {
  const out = nullShuffleTail(lines, { seed: 7, headKeep: 20 })
  assert.deepEqual(out.slice(0, 20), lines.slice(0, 20))
  assert.notDeepEqual(out.slice(20), lines.slice(20))
  assert.deepEqual(out.slice().sort(), lines.slice().sort())
})

test('nullShuffleTail: 同种子同输入 → 同输出（确定性）；换种子 → 不同输出', () => {
  const a = nullShuffleTail(lines, { seed: 7 })
  const b = nullShuffleTail(lines, { seed: 7 })
  const c = nullShuffleTail(lines, { seed: 8 })
  assert.deepEqual(a, b)
  assert.notDeepEqual(a, c)
})

test('nullShuffleTail: 尾部不足 2 行时不动', () => {
  const short = lines.slice(0, 21)
  assert.deepEqual(nullShuffleTail(short, { seed: 3, headKeep: 20 }), short)
})
