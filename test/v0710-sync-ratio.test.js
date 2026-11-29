// v0.7.10: 同步 quarantine 的比例阈值必须真正生效（验收报告 P1-4）
//
// 缺陷：第二个条件里又写了 `changeCount > trust.quarantineCount`，
// 于是整体等价于 `changeCount > 20`，5% 比例规则是死的。
// 实测反例：active=100 时 6 条覆盖（6%）不触发，小库的批量保护失效。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MemoryStore } from '../src/store.js'
import { applyRemote, TRUST_DEFAULTS } from '../src/sync.js'

async function seed(count) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-ratio-'))
  const store = new MemoryStore({ dir })
  await store.init()
  const ids = []
  for (let i = 0; i < count; i += 1) ids.push(store.add({ type: 'semantic', content: '记录 ' + i }).id)
  const base0 = Number(store.get(ids[0]).updatedAt || store.get(ids[0]).createdAt)
  return { dir, store, ids, base0 }
}

test('v0.7.10 ratio: active=100、6 条覆盖（6%）必须 quarantine（比例阈值生效）', async () => {
  const { dir, store, ids, base0 } = await seed(100)
  try {
    const incoming = ids.slice(0, 6).map((id) => ({ id, type: 'semantic', content: '远程覆盖', updatedAt: base0 + 1000 }))
    const out = applyRemote(store, incoming, { now: base0 + 2000 })
    assert.ok(out.quarantined > 0, '6% 覆盖没有被隔离（比例阈值没生效）')
    assert.equal(out.applied, 0, '隔离后不该有任何应用')
    assert.equal(out.quarantine.changeCount, 6)
    assert.ok(out.quarantine.ratioLimit > 0, '缺少 ratioLimit 说明')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.7.10 ratio: active=100、25 条覆盖（25%）也要 quarantine（条数阈值）', async () => {
  const { dir, store, ids, base0 } = await seed(100)
  try {
    const incoming = ids.slice(0, 25).map((id) => ({ id, type: 'semantic', content: '远程覆盖', updatedAt: base0 + 1000 }))
    const out = applyRemote(store, incoming, { now: base0 + 2000 })
    assert.ok(out.quarantined > 0)
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.7.10 ratio: active=100、3 条覆盖（3%）不得隔离（不能过度触发）', async () => {
  const { dir, store, ids, base0 } = await seed(100)
  try {
    const incoming = ids.slice(0, 3).map((id) => ({ id, type: 'semantic', content: '远程覆盖', updatedAt: base0 + 1000 }))
    const out = applyRemote(store, incoming, { now: base0 + 2000 })
    assert.equal(out.quarantined, 0, '3% 不该触发隔离')
    assert.equal(out.applied, 3, '3% 应当正常应用')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.7.10 ratio: 阈值常量必须是 KIMI 决策 1 给的值', () => {
  assert.equal(TRUST_DEFAULTS.quarantineCount, 20)
  assert.equal(TRUST_DEFAULTS.quarantineRatio, 0.05)
  assert.equal(TRUST_DEFAULTS.clockDriftMs, 5 * 60 * 1000)
  assert.equal(TRUST_DEFAULTS.forgetDriftMs, 60 * 1000)
})
