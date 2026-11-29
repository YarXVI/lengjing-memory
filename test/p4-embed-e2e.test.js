import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { cleanupDir } from './test-helpers.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

function mockCtx() {
  const handlers = new Map()
  const tools = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register(def) { tools.push(def); return () => {} } },
    on(event, fn) {
      const list = handlers.get(event) || []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    },
    effect(fn) { const dispose = fn(); return () => { try { dispose?.() } catch {} } },
    inject(_deps, cb) { return cb(this) },
    emit(event, ...args) { for (const fn of handlers.get(event) || []) fn(...args) },
    registeredTools: tools,
  }
  return ctx
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true
    await wait(30)
  }
  return false
}

/**
 * 读条目（v0.8.3：向量已外置到 vectors.jsonl，这里要把两边合并）。
 *
 * 为什么必须合并而不是只读 items.jsonl：性能审计 P1-2 之后，`items.jsonl` 里
 * **不再写 embedding 字段**（它是派生数据，不该和正文共用写放大路径）。
 * 只读 items.jsonl 的话，这个测试的前置断言「事实应带上 512 维 embedding」会永远为假。
 */
async function readItems(dir) {
  const { readFile } = await import('node:fs/promises')
  try {
    const raw = await readFile(join(dir, 'items.jsonl'), 'utf8')
    const byId = new Map()
    for (const line of raw.split('\n').filter(Boolean)) {
      const record = JSON.parse(line)
      if (record?.item?.id) byId.set(record.item.id, record.item)
    }
    let vecRaw = ''
    try { vecRaw = await readFile(join(dir, 'vectors.jsonl'), 'utf8') } catch {}
    for (const line of vecRaw.split('\n').filter(Boolean)) {
      let rec = null
      try { rec = JSON.parse(line) } catch { continue }
      if (!rec || typeof rec.id !== 'string' || !Array.isArray(rec.v)) continue
      const item = byId.get(rec.id)
      if (item) item.meta = { ...(item.meta || {}), embedding: rec.v }
    }
    return [...byId.values()]
  } catch {
    return []
  }
}

// v0.9.8：模型不随仓库分发（见 README）。缺模型时这条会白等 30 秒再失败 ——
// 它等的是真实 512 维向量，没有模型就永远拿不到。所以按「有没有模型」决定 skip。
// 用顶层 await + 动态 import 判（ESM 里没有 require）。
const { locateAssets: locateAssetsForSkip } = await import('../src/assets.js')
const HAS_LOCAL_MODEL = (() => {
  try {
    const pluginDir = new URL('..', import.meta.url).pathname.replace(/^\//u, '')
    return Boolean(locateAssetsForSkip({ pluginDir }).ok)
  } catch { return false }
})()

test('P4: 内置小模型建向量后，换说法也能检索到', { skip: !HAS_LOCAL_MODEL && '干净检出未附带本地模型（见 README）' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-p4-'))
  try {
    const ctx = mockCtx()
    apply(ctx, {
      dataDir: dir,
      autoIngest: true,
      embedEnabled: true,
      embedPrefer: 'local',
      localModelEnabled: true,
      assetsAutoDownload: false,
      summaryEnabled: false,
      consolidateOnStart: false,
    })
    await wait(200)
    const session = { id: 'session-p4' }
    const message = (id, text) => ({
      type: 'user/message',
      data: { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    })
    ctx.emit('session/event', session, message('p1', '我住在成都'))
    ctx.emit('session/event', session, message('p2', '我喜欢喝乌龙茶'))

    const embedded = await until(async () => {
      const items = await readItems(dir)
      return items.filter((item) => Array.isArray(item?.meta?.embedding) && item.meta.embedding.length === 512).length >= 1
    }, 30000)
    assert.ok(embedded, '事实应带上内置模型的 512 维 embedding')

    const search = ctx.registeredTools.find((tool) => tool.name === 'memory_search')
    const result = await search.execute({ query: '我目前的家在哪个城市', k: 5 })
    const summaries = result.results.map((row) => row.summary).join('|')
    assert.ok(summaries.includes('成都'), '换说法应命中住址记忆: ' + summaries)
  } finally {
    await cleanupDir(dir)
  }
})

test('P4: 没有可用嵌入模型时自动降级为词面检索', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-p4-fallback-'))
  try {
    const ctx = mockCtx()
    apply(ctx, {
      dataDir: dir,
      autoIngest: true,
      embedEnabled: true,
      embedPrefer: 'local',
      localModelEnabled: false,
      assetsAutoDownload: false,
      summaryEnabled: false,
      consolidateOnStart: false,
    })
    await wait(200)
    ctx.emit('session/event', { id: 'session-p4b' }, {
      type: 'user/message',
      data: { id: 'p3', role: 'user', content: [{ type: 'text', text: '我住在成都' }], source: { kind: 'user' } },
    })
    await wait(400)
    const search = ctx.registeredTools.find((tool) => tool.name === 'memory_search')
    const result = await search.execute({ query: '成都', k: 5 })
    assert.ok(result.results.some((row) => row.summary.includes('成都')), '降级后仍能按字面检索')
  } finally {
    await cleanupDir(dir)
  }
})
