// v0.7.10: findNearDuplicate —— ingest 去重不再跑完整 search（验收报告 P0-1 的修复手段）
//
// 判据不是「变快了」而是「**还能找到重复**」：
// 只优化速度、却召回不到重复，等于把去重关掉。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MemoryStore } from '../src/store.js'

async function bigStore(background) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-neardup-'))
  const store = new MemoryStore({ dir })
  await store.init()
  for (let i = 0; i < background; i += 1) {
    store.add({ type: 'episodic', content: '今天天气不错，出去走了走 ' + i, summary: '日常 ' + i })
  }
  return { dir, store }
}

test('v0.7.10 neardup: 完全相同的文本必须被找到（相似度 1.0）', async () => {
  const { dir, store } = await bigStore(3000)
  try {
    const A = '用户的猫叫咪咪，体重八斤半，在城西猫舍称的'
    const saved = store.add({ type: 'semantic', content: A })
    const hits = store.findNearDuplicate(A, { threshold: 0.75, maxCandidates: 80 })
    assert.ok(hits.length > 0, '完全相同的文本没找到重复')
    assert.equal(hits[0].item.id, saved.id)
    assert.equal(hits[0].similarity, 1)
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.7.10 neardup: 只改两处措辞的近似改写必须被找到（Jaccard ≈ 0.75）', async () => {
  const { dir, store } = await bigStore(3000)
  try {
    const A = '用户的猫叫咪咪，体重八斤半，在城西猫舍称的'
    const NEAR = '用户的那只猫叫咪咪，体重八斤半，在城西的猫舍称的'
    const saved = store.add({ type: 'semantic', content: A })
    const hits = store.findNearDuplicate(NEAR, { threshold: 0.75, maxCandidates: 80 })
    assert.ok(hits.length > 0, '近似改写没找到（阈值可能过高）')
    assert.equal(hits[0].item.id, saved.id)
    // 顺手钉住这个实测值：0.750。阈值提到 0.8 就会漏掉它 —— 这条断言就是防回退的。
    assert.ok(hits[0].similarity >= 0.74 && hits[0].similarity <= 0.76, 'Jaccard 实测值变了: ' + hits[0].similarity)
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.7.10 neardup: 完全不同的文本不得误判为重复', async () => {
  const { dir, store } = await bigStore(3000)
  try {
    store.add({ type: 'semantic', content: '用户的猫叫咪咪，体重八斤半，在城西猫舍称的' })
    const hits = store.findNearDuplicate('明天要去银行办卡，记得带身份证', { threshold: 0.75, maxCandidates: 80 })
    assert.equal(hits.length, 0, '不相关文本被判成重复了')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.7.10 neardup: 必须比 search 快（这是这项改动的全部意义）', async () => {
  const { dir, store } = await bigStore(3000)
  try {
    // 造一条「常见词很多」的长文本，让 search 的倒排候选变大
    const LONG = '今天天气不错，出去走了走，回来吃了顿饭，还和阿岚聊了会，说好下周三见面'
    store.add({ type: 'episodic', content: LONG })
    const t0 = process.hrtime.bigint()
    store.search(LONG, { k: 5 })
    const tSearch = Number(process.hrtime.bigint() - t0) / 1e6
    const t1 = process.hrtime.bigint()
    store.findNearDuplicate(LONG, { threshold: 0.75, maxCandidates: 80 })
    const tNear = Number(process.hrtime.bigint() - t1) / 1e6
    // 不做绝对时间断言（机器差异大），只要求「不慢于 search」——
    // 真正验证加速的是 M02 端到端，这里只挡「改成了更慢的东西」。
    assert.ok(tNear <= tSearch + 1, 'findNearDuplicate 比 search 还慢: near=' + tNear.toFixed(2) + 'ms search=' + tSearch.toFixed(2) + 'ms')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})
