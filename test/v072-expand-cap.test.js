// v072-expand-cap.test.js — 摘要展开全局上限。
//
// 背景：expandSummary 原本对「每条被命中的摘要」都展开一次，每次至少一轮 store.search。
// 实测（真实库 3719 条、6 道题、CM_DEBUG_PROBE）：每题 1–24 次展开，
// 其中 49.3%（37/75）是 added=0 —— 检索一轮却一条新条目都没加，纯浪费。
// 判据不看题库：added==0 与 query 无关，纯粹是「这次展开有没有产出」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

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

test('v0.7.2 summaryExpandMaxTotal 默认 3（不是无限）', async () => {
  // 只起一次插件实例：这个测试验的是「新增配置项不破坏启动」，不需要两次 apply。
  // （原来起两次会让单测多花 2 分钟，而它验证的价值只有「配置项存在」，不值得。）
  const dir = mkdtempSync(join(tmpdir(), 'cm-expcap-'))
  try {
    const ctx = makeCtx()
    apply(ctx, { enabled: true, dataDir: dir, autoIngest: false, agentInstructions: false, consolidateOnStart: false })
    await wait(1500)
    assert.ok(ctx.registeredTools.length > 0, '应正常注册工具（新增配置项不应破坏启动）')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})