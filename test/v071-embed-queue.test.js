// v071-embed-queue.test.js — 向量队列不再丢条目（waitVectors 撞超时的根因）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reserveByType, defaultIsNumeric } from '../src/context.js'

test('v0.7.1 reserveByType: 承诺类先占保底名额，其余保持原顺序', () => {
  const items = [
    { id: 'a', type: 'semantic', summary: '普通条目' },
    { id: 'b', type: 'semantic', summary: '另一条' },
    { id: 'c', type: 'commitment', summary: '答应周末帮忙搬家' },
    { id: 'd', type: 'episodic', summary: '昨天去了超市' },
  ]
  const out = reserveByType(items, { commitment: 1, numeric: 0 })
  assert.equal(out.length, items.length, '长度必须不变（只重排不删除）')
  assert.equal(out[0].id, 'c', '承诺类应被提前')
  assert.deepEqual(out.slice(1).map((x) => x.id), ['a', 'b', 'd'], '其余保持原顺序')
})

test('v0.7.1 reserveByType: 没有承诺类时名额回流，不做空占位', () => {
  const items = [
    { id: 'a', type: 'semantic', summary: '甲' },
    { id: 'b', type: 'semantic', summary: '乙' },
  ]
  const out = reserveByType(items, { commitment: 2, numeric: 1 })
  assert.equal(out.length, 2)
  assert.deepEqual(out.map((x) => x.id), ['a', 'b'], '顺序不变')
})

test('v0.7.1 defaultIsNumeric: 数值量词与 dueAt/factKey 都算数值事实', () => {
  assert.equal(defaultIsNumeric({ summary: '房租两千三' }), true)
  assert.equal(defaultIsNumeric({ summary: '押金 3000 元' }), true)
  assert.equal(defaultIsNumeric({ summary: '普通的一句话' }), false)
  assert.equal(defaultIsNumeric({ summary: '随口一说', meta: { dueAt: 1790000000000 } }), true)
  assert.equal(defaultIsNumeric({ summary: '随口二说', meta: { factKey: '居住地' } }), true)
})