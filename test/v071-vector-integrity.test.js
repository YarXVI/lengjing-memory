// v071-vector-integrity.test.js — 向量完整性：活跃条目必须全部有向量。
//
// 为什么要有这条断言：v0.7.0 的 enqueueEmbed 在队列超过 500 时会把最老的 job 直接 splice 掉，
// 那些条目**永久没有向量**，而 hybridSearch 遇到无向量条目会静默跳过 ——
// 表现是「有时搜得到有时搜不到」，日志里完全看不出来。这是静默数据损坏，不是性能问题。
//
// 实测真实冻结库的缺失率：M01 67/3664（1.8%）、M02 3/4769（0.1%）、上轮 M01 94/3719（2.5%）。
// 1.8% 就足以让 bench 的 waitVectors（要求 100% 有向量）每次都等满 1500ms 超时。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { locateAssets } from '../src/assets.js'
import { fileURLToPath } from 'node:url'

// v0.9.9（缺模型立刻报，不要干等）：这条测试的真实形态是「灌 520 条 → 等向量补齐」，
// 没有本地模型时它会先白等 6 秒（模型加载）再白等 30 秒（向量补齐），最后才失败。
// 判据是「活跃条目必须都有向量」—— 没有模型就永远拿不到向量，所以正确做法是**立刻 skip**。
const PLUGIN_DIR_FOR_SKIP = fileURLToPath(new URL('..', import.meta.url))
const HAS_LOCAL_MODEL_FOR_SKIP = (() => {
  try { return Boolean(locateAssets({ pluginDir: PLUGIN_DIR_FOR_SKIP }).ok) } catch { return false }
})()

function makeCtx() {
  const handlers = new Map()
  const tools = []
  const toolByName = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register(def) { tools.push(def); toolByName.set(def.name, def); return () => {} }, schemas: () => [], view: () => ({ restrictableNames: new Set() }) },
    on(event, fn) { const list = handlers.get(event) || []; list.push(fn); handlers.set(event, list); return () => {} },
    effect(fn) { try { const d = fn(); return typeof d === 'function' ? d : () => {} } catch { return () => {} } },
    inject(_deps, cb) { return cb(ctx) },
    get: () => undefined,
    emit(event, ...args) { for (const fn of handlers.get(event) || []) { try { const r = fn(...args); if (r && r.catch) r.catch(() => {}) } catch {} } },
    registeredTools: tools,
    toolByName,
  }
  return ctx
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('v0.7.1 向量完整性：灌入超过旧队列上限（500）的条目后，所有活跃条目都应有向量', { skip: !HAS_LOCAL_MODEL_FOR_SKIP && '干净检出未附带本地模型（见 README）' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-vecint-'))
  try {
    const ctx = makeCtx()
    apply(ctx, { enabled: true, dataDir: dir, autoIngest: true, agentInstructions: false, consolidateOnStart: false })
    await wait(6000) // 等本地嵌入模型加载
    const session = { id: 'vec-session', sessionId: 'vec-session' }
    // 灌 520 轮（超过旧的 500 上限，能抓到 splice 丢条目的问题）
    const ROUNDS = 520
    for (let index = 0; index < ROUNDS; index += 1) {
      // 用能稳定命中的句式：时间锚 + 完成体 + 具体事件（每条都带不同的具体信息，避免被去重合并）。
      const text = '上周 ' + index + ' 号那天去城东的店买了 ' + (index + 1) + ' 斤苹果，回来路上碰到老周，聊了会儿他家的新房子'
      ctx.emit('session/event', session, {
        type: 'user/message',
        data: { id: 'vic-' + index, role: 'user', content: [{ type: 'text', text }] },
      })
    }
    // 等向量补齐（上限 30 秒；正常应远小于此）
    const { MemoryStore } = await import('../src/store.js')
    const deadline = Date.now() + 30000
    let active = 0
    let withVec = 0
    while (Date.now() < deadline) {
      // v0.8.3：向量已外置到 vectors.jsonl，MemoryStore.init 会把它挂回 meta.embedding，
      // 所以这里读的是挂回后的内存视图（不是 items.jsonl 原文）。
      // 老版本读 items.jsonl 能直接看到 embedding；现在读不到 —— 不是丢了，是换了文件。
      const store = new MemoryStore({ dir })
      await store.init()
      const items = store.list({ status: 'active', limit: 100000 }).filter((item) => !item.meta?.kind)
      active = items.length
      withVec = items.filter((item) => Array.isArray(item.meta?.embedding) && item.meta.embedding.length > 0).length
      store.close()
      if (active > 0 && withVec === active) break
      await wait(500)
    }
    assert.ok(active > 0, '应写入条目')
    // 这条断言是本次修复的核心：活跃条目数必须等于有向量条目数。
    // 如果将来引入新的队列上限或丢弃策略，这条会立刻报红。
    assert.equal(withVec, active, '活跃条目 ' + active + ' 条，但有向量只有 ' + withVec + ' 条（缺 ' + (active - withVec) + '）')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})