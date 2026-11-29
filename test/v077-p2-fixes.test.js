// v0.7.10: P2 测试改为**工具层**断言（验收报告 P2 指出 v077 此前只测 store，属假绿）。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

function mockCtx() {
  const handlers = new Map()
  const tools = []
  const effects = []
  return {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    log: { info() {}, warn() {}, debug() {}, error() {} },
    tools: { register(def) { tools.push(def); return () => {} } },
    on(e, fn) { (handlers.get(e) || handlers.set(e, []).get(e)).push(fn); return () => {} },
    effect(fn) { const d = fn(); effects.push(d); return d },
    inject(_d, cb) { return cb(this) },
    get() { return undefined },
    emit(e, ...a) { for (const fn of handlers.get(e) || []) fn(...a) },
    command() {}, webServer() { return null }, llm: undefined,
    registeredTools: tools,
    handlers,
    effects,
  }
}
function disposeAll(ctx) {
  for (const d of (ctx.effects || []).slice().reverse()) {
    try { if (typeof d === 'function') d() } catch {}
  }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-p2fix-'))
  const ctx = mockCtx()
  await apply(ctx, { dataDir: dir, autoIngest: false, agentInstructions: false, consolidateOnStart: false })
  return { dir, ctx, tool: (n) => ctx.registeredTools.find((x) => x.name === n) }
}

test('v0.7.10 P2: memory_get 工具级 —— 真实调用工具并断言 status', async () => {
  // 关键：工具用的是插件进程内的共享 store，外面 new 一个 MemoryStore 写进去它看不见。
  // 所以**先落数据文件、再 apply**（apply 时 store.init() 会 replay 这些行）。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-get-tool-'))
  const OLD_ID = 'mem_get_old'
  const NEW_ID = 'mem_get_new'
  const nt = Date.now()
  const rows = [
    { op: 'upsert', item: { id: OLD_ID, type: 'semantic', content: '我住在成都', summary: '我住在成都', status: 'superseded', createdAt: nt - 1000, updatedAt: nt - 500, meta: { validTo: nt - 500, supersededBy: NEW_ID, replacementSummary: '我住在杭州' } } },
    { op: 'upsert', item: { id: NEW_ID, type: 'semantic', content: '我住在杭州', summary: '我住在杭州', status: 'active', createdAt: nt, updatedAt: nt, meta: {} } },
  ]
  fs.writeFileSync(path.join(dir, 'items.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

  const ctx = mockCtx()
  await apply(ctx, { dataDir: dir, autoIngest: false, agentInstructions: false, consolidateOnStart: false })
  try {
    const get = ctx.registeredTools.find((x) => x.name === 'memory_get')
    assert.ok(get, 'memory_get 未注册')

    const got = await get.execute({ id: OLD_ID })
    assert.ok(got, 'memory_get 没返回')
    assert.equal(got.id, OLD_ID)
    assert.equal(got.status, 'superseded', '工具没有把 superseded 状态透出')
    assert.ok(got.validTo, '缺少 validTo')
    assert.equal(got.supersededBy, NEW_ID, '缺少 supersededBy')
    assert.ok(String(got.content).includes('已被取代'), 'content 没有带上「已被取代」提示')

    // 当前值必须是 active、且不带「已被取代」
    const cur = await get.execute({ id: NEW_ID })
    assert.equal(cur.status, 'active')
    assert.ok(!String(cur.content).includes('已被取代'), '当前值被误标为已取代')
  } finally { disposeAll(ctx); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.7.10 P2: types 过滤必须在 hybridSearchWithVector 生效（P1-1 回归）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-types-tool-'))
  try {
    const storeMod = await import('../src/store.js')
    const { hybridSearchWithVector } = await import('../src/hybrid.js')
    const store = new storeMod.MemoryStore({ dir })
    await store.init()
    store.add({ type: 'commitment', content: '周五要交房租' })
    store.add({ type: 'profile', content: '我住在成都' })

    const hybrid = hybridSearchWithVector(store, '交房租 成都', { k: 10, types: ['commitment'] })
    assert.ok(hybrid.length > 0, '没有召回任何结果')
    assert.ok(hybrid.every((h) => h.item.type === 'commitment'),
      '混合检索丢了 types 过滤: ' + hybrid.map((h) => h.item.type).join(', '))

    const all = hybridSearchWithVector(store, '交房租 成都', { k: 10 })
    assert.ok(all.length >= 2, '无 types 时应当仍召回多种类型')
    assert.ok(new Set(all.map((h) => h.item.type)).size >= 2, '无 types 时不该被过滤成单类型')
    store.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('v0.7.10 P2: memory_search 的 types 必须在 schema 里声明', () => {
  const raw = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const seg = raw.slice(raw.indexOf("name: 'memory_search'"), raw.indexOf("name: 'memory_get'"))
  assert.ok(seg.includes('types:'), 'memory_search 的 parameters 里没有 types 字段')
  assert.ok(seg.includes("enum: ['profile'"), 'types 没有枚举约束')
})
