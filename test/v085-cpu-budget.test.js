// v0.8.5: CPU 预算模块（受限设备适配）
//
// 背景：原公式 Math.max(4, Math.min(16, floor(cores/2))) 在弱机上有两处错：
//   ① 4 核算出 4 线程（占满 100%，主线程与嵌入没余量）；
//   ② 2 核下限强制 4（超订后比 1 线程还慢 —— 实测 2 线程 432ms vs 1 线程 134ms）。
//
// 本测试锁住三件事：分档表、预算内判定、以及**2 核必须走 1 线程**这个实测结论。

import test from 'node:test'
import assert from 'node:assert/strict'
import { threadsFor, rerankTopNFor, rerankBlockPlan, logicalCpus, THREAD_LADDER, cpuBudgetSnapshot } from '../src/cpu-budget.js'

test('v0.8.5 cpu: 分档表覆盖从 1 核到 32 核', () => {
  const cases = [
    [32, 16], [24, 16], [16, 8], [12, 8], [8, 6], [6, 4], [4, 3], [3, 3], [2, 1], [1, 1],
  ]
  for (const [cpus, expect] of cases) {
    assert.equal(threadsFor({ cpus }), expect, 'cpus=' + cpus + ' 应给 ' + expect + ' 线程')
  }
})

test('v0.8.5 cpu: 2 核必须走 1 线程（实测 2 线程比 1 线程慢 3.2 倍）', () => {
  // 这是本模块最重要的一条：pthread 同步开销让 2 线程成为最差档。
  assert.equal(threadsFor({ cpus: 2 }), 1)
  assert.equal(threadsFor({ cpus: 1 }), 1)
  // 4 核也不能给 4（占满 100%）
  assert.equal(threadsFor({ cpus: 4 }), 3)
})

test('v0.8.5 cpu: 预算内能算完才做精排', () => {
  const strong = rerankBlockPlan({ threads: 16, budgetMs: 80 })
  assert.equal(strong.enabled, true)
  assert.ok(strong.topN >= 8, '16 线程应能跑 topN>=8，实际 ' + strong.topN)

  const mid = rerankBlockPlan({ threads: 8, budgetMs: 80 })
  assert.equal(mid.enabled, true)
  assert.ok(mid.topN <= 4, '8 线程在 80ms 内只能跑 topN<=4，实际 ' + mid.topN)

  const weak = rerankBlockPlan({ threads: 1, budgetMs: 80 })
  // 1 线程 topN=4 需约 90ms，超预算 → 不做
  assert.equal(weak.enabled, false, '1 线程在 80ms 内应当放弃精排')
  assert.ok(String(weak.reason).length > 0, '应当给出原因')
})

test('v0.8.5 cpu: rerankTopNFor 单调——线程越多允许的 topN 越大', () => {
  const budget = 80
  const t1 = rerankTopNFor({ threads: 1, budgetMs: budget })
  const t4 = rerankTopNFor({ threads: 4, budgetMs: budget })
  const t16 = rerankTopNFor({ threads: 16, budgetMs: budget })
  assert.ok(t1 <= t4, '1 线程的 topN 不应大于 4 线程')
  assert.ok(t4 <= t16, '4 线程的 topN 不应大于 16 线程')
})

test('v0.8.5 cpu: 本机快照自洽', () => {
  const snap = cpuBudgetSnapshot({ budgetMs: 80 })
  assert.ok(snap.cpus >= 1)
  assert.ok(snap.threads >= 1)
  assert.ok(snap.topN >= 0)
  assert.equal(snap.threads, threadsFor({ cpus: snap.cpus }))
})

test('v0.8.5 cpu: THREAD_LADDER 覆盖所有正整数（不会返回 undefined）', () => {
  for (let c = 1; c <= 64; c += 1) {
    const nt = threadsFor({ cpus: c })
    assert.ok(Number.isFinite(nt) && nt >= 1, 'cpus=' + c + ' 返回了非法线程数 ' + nt)
    assert.ok(nt <= 16, 'cpus=' + c + ' 线程数超过封顶 16')
  }
})

test('v0.8.5 cpu: 字段分词缓存不改变检索结果（只加速）', async () => {
  const { MemoryStore } = await import('../src/store.js')
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-fieldcache-'))
  const store = new MemoryStore({ dir })
  await store.init()
  try {
    store.add({ type: 'semantic', content: '用户的猫叫咪咪，体重八斤半' })
    store.add({ type: 'semantic', content: '周末想去郊区的旧货市场' })
    const a = store.search('咪咪多重', { k: 5 })
    const b = store.search('咪咪多重', { k: 5 })   // 第二次命中缓存
    // 分数里含时间衰减（now 每次不同），所以不能逐位比 —— 比 id 顺序 + 分数近似相等。
    assert.deepEqual(a.map((h) => h.item.id), b.map((h) => h.item.id), '缓改变了命中顺序')
    a.forEach((h, i) => {
      assert.ok(Math.abs(h.score - b[i].score) < 1e-6, '缓改变了分数: ' + h.score + ' vs ' + b[i].score)
    })
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})
