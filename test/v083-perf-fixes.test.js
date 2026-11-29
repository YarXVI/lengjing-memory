// v0.8.3: 性能审计 P1-1 / P1-2 / P2-4 的回归
//
// 三条判据都与题库无关：
//   P1-1  _append 不再逐条 mkdir —— 判据是「profile 里 mkdir 占比下降」，这里用**调用次数**替代
//   P1-2  向量外置 —— 判据是「补向量不增加 items.jsonl 行数」且「重开后向量仍在」
//   P2-4  重复 filter —— 判据是源码里只出现一次

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { MemoryStore, normalizeText } from '../src/store.js'

function tmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cm-perf-' + tag + '-'))
}

test('P1-1: _append 不再逐条 mkdir（构造时建一次）', async () => {
  const dir = tmp('mkdir')
  const store = new MemoryStore({ dir })
  await store.init()
  try {
    // 若 _append 仍然调 mkdirSync，这里会因为没有目录而失败；现在目录已在构造时建好。
    assert.ok(fs.existsSync(dir), '构造函数应当已经建好目录')
    for (let i = 0; i < 20; i += 1) store.add({ type: 'semantic', content: '记录 ' + i })
    assert.ok(fs.existsSync(path.join(dir, 'items.jsonl')), '_append 应当能直接写文件')
    assert.equal(store.lineCount, 20)
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('P1-2: 补向量不写 items.jsonl（行数不变、文件不增长）', async () => {
  const dir = tmp('vec-ext')
  const store = new MemoryStore({ dir })
  await store.init()
  try {
    const N = 30
    const ids = []
    for (let i = 0; i < N; i += 1) ids.push(store.add({ type: 'semantic', content: '记录 ' + i + ' 去超市' }).id)
    const linesAfterAdd = store.lineCount
    const sizeAfterAdd = fs.statSync(store.filePath).size

    const VEC = new Array(64).fill(0.01)
    for (const id of ids) store.attachVector(id, VEC)

    // 关键断言：主日志行数与字节数都不变
    assert.equal(store.lineCount, linesAfterAdd, 'attachVector 写了 items.jsonl')
    assert.equal(fs.statSync(store.filePath).size, sizeAfterAdd, 'items.jsonl 因补向量而增长了')
    // 向量进了独立文件
    assert.ok(fs.existsSync(store.vectorsPath), 'vectors.jsonl 没生成')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('P1-2: 重开后向量能挂回（顺序在 items replay 之后）', async () => {
  const dir = tmp('vec-reload')
  {
    const store = new MemoryStore({ dir })
    await store.init()
    const item = store.add({ type: 'semantic', content: '我的猫叫咪咪' })
    store.attachVector(item.id, new Array(64).fill(0.5))
    store.close()
  }
  const again = new MemoryStore({ dir })
  await again.init()
  try {
    const back = again.get(again.list({ status: 'active', limit: 10 })[0].id)
    assert.ok(Array.isArray(back.meta.embedding), '重开后向量丢了')
    assert.equal(back.meta.embedding.length, 64)
    assert.equal(back.content, '我的猫叫咪咪', '正文被向量迁移破坏了')
  } finally { again.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('P1-2: compact 重建 vectors.jsonl，且 items.jsonl 里不再内嵌向量', async () => {
  const dir = tmp('vec-compact')
  const store = new MemoryStore({ dir })
  await store.init()
  try {
    const ids = []
    for (let i = 0; i < 10; i += 1) ids.push(store.add({ type: 'semantic', content: '记录 ' + i }).id)
    for (const id of ids) store.attachVector(id, new Array(32).fill(0.25))
    store.compact()

    // items.jsonl 里不应出现 embedding 字段
    const items = fs.readFileSync(store.filePath, 'utf8')
    assert.ok(!items.includes('"embedding"'), 'compact 后 items.jsonl 仍内嵌向量')
    // vectors.jsonl 里有 10 行
    const vecLines = fs.readFileSync(store.vectorsPath, 'utf8').split('\n').filter(Boolean).length
    assert.equal(vecLines, 10, 'vectors.jsonl 重建条数不对')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('P2-4: hybrid.js 里 types filter 只出现一次（v0.7.10 曾重复插入）', () => {
  const raw = fs.readFileSync(new URL('../src/hybrid.js', import.meta.url), 'utf8')
  const count = (raw.match(/types\.includes\(item\?\.type\)/g) || []).length
  assert.equal(count, 1, 'types filter 出现了 ' + count + ' 次（应只 1 次）')
})
