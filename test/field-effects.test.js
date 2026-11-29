// field-effects.test.js — 逐个字段证明「改值会改变可观察行为」，测不出的字段应删除
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { cleanupDir } from './test-helpers.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function mockCtx() {
  const handlers = new Map()
  const tools = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register(def) { tools.push(def); return () => {} } },
    on(event, fn) { const list = handlers.get(event) || []; list.push(fn); handlers.set(event, list); return () => {} },
    effect(fn) { try { const dispose = fn(); return () => { try { dispose?.() } catch {} } } catch { return () => {} } },
    inject(_deps, cb) { return cb(this) },
    emit(event, ...args) { for (const fn of handlers.get(event) || []) fn(...args) },
    registeredTools: tools,
  }
  return ctx
}

async function itemsOf(dir) {
  try {
    const raw = await readFile(join(dir, 'items.jsonl'), 'utf8')
    const byId = new Map()
    for (const line of raw.split('\n').filter(Boolean)) {
      const record = JSON.parse(line)
      if (record?.item?.id) byId.set(record.item.id, record.item)
    }
    return [...byId.values()]
  } catch { return [] }
}

async function logOf(dir) {
  try { return await readFile(join(dir, 'debug', 'plugin.log'), 'utf8') } catch { return '' }
}

const msg = (id, text) => ({
  type: 'user/message',
  data: { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})

const BASE = {
  autoIngest: true,
  summaryEnabled: false,
  consolidateOnStart: false,
  embedEnabled: false,
  assetsAutoDownload: false,
}

// ---------------------------------------------------------------- 1
test('字段 maxCandidatesPerMessage：限制单条消息写入条数', async () => {
  const text = '我住在苏州。我在做星尘计划。我喜欢乌龙茶。我养了一只猫。我每周四游泳。'
  const counts = []
  for (const limit of [1, 5]) {
    const dir = await mkdtemp(join(tmpdir(), 'cm-f-' + limit + '-'))
    const ctx = mockCtx()
    apply(ctx, { ...BASE, dataDir: dir, maxCandidatesPerMessage: limit })
    await wait(120)
    ctx.emit('session/event', { id: 's' }, msg('m1', text))
    await wait(600)
    counts.push((await itemsOf(dir)).length)
    await cleanupDir(dir)
  }
  assert.ok(counts[0] <= 1, '上限 1 时最多写 1 条，实际 ' + counts[0])
  assert.ok(counts[1] > counts[0], '上限 5 应写入更多条：' + JSON.stringify(counts))
})

// ---------------------------------------------------------------- 2
test('字段 consolidateEvery：攒够 N 条自动分层', async () => {
  const results = []
  for (const every of [0, 1]) {
    const dir = await mkdtemp(join(tmpdir(), 'cm-ce-' + every + '-'))
    const ctx = mockCtx()
    apply(ctx, { ...BASE, dataDir: dir, consolidateEvery: every })
    await wait(120)
    ctx.emit('session/event', { id: 's' }, msg('m1', '我住在苏州。'))
    await wait(800)
    const log = await logOf(dir)
    results.push((log.match(/"ev":"consolidate"/g) || []).length)
    await cleanupDir(dir)
  }
  assert.equal(results[0], 0, 'consolidateEvery=0 时不应自动分层')
  assert.ok(results[1] >= 1, 'consolidateEvery=1 时写入一条后应自动分层，实际 ' + results[1])
})

// ---------------------------------------------------------------- 3
test('字段 blockCandidates：改变记忆块候选深度', async () => {
  const blocks = []
  for (const candidates of [1, 12]) {
    const dir = await mkdtemp(join(tmpdir(), 'cm-bc-' + candidates + '-'))
    const ctx = mockCtx()
    // v2.1 起默认 ultra 渲染（无 [mem_ id 前缀），本测试用 id 计数 → 显式关掉
    apply(ctx, { ...BASE, autoIngest: false, dataDir: dir, blockCandidates: candidates, memoryBudgetTokens: 4000, memoryUltra: false })
    await wait(120)
    const remember = ctx.registeredTools.find((tool) => tool.name === 'memory_remember')
    // 非退化语料：只有 6 条含「项目」，另外 6 条是别的主题（否则 query 词 IDF=0，检索天然为空）
    for (let index = 0; index < 6; index += 1) {
      await remember.execute({ content: '项目 ' + index + ' 的构建流程使用 TypeScript。', type: 'semantic' })
    }
    for (let index = 0; index < 6; index += 1) {
      await remember.execute({ content: '周末去爬山 ' + index + ' 次，天气很好。', type: 'episodic' })
    }
    const sections = []
    const agent = {
      ctx: {
        systemPrompt: {
          section(definition) { sections.push(definition); return () => {} },
          context(definition) { sections.push(definition); return () => {} },
        },
        tools: {},
      },
      session: { id: 'sess-bc', deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: '项目构建' }] }] },
      options: {},
    }
    ctx.emit('agent/created', { agent })
    await wait(400)
    const block = sections
      .map((section) => String(typeof section.text === 'function' ? section.text() : section.text))
      .join('\n')
    blocks.push((block.match(/\[mem_/g) || []).length)
    await cleanupDir(dir)
  }
  assert.ok(blocks[0] >= 1, 'blockCandidates=1 也应至少命中 1 条，实际 ' + blocks[0])
  assert.ok(blocks[1] > blocks[0], 'blockCandidates=12 应命中更多条：' + JSON.stringify(blocks))
})

// ---------------------------------------------------------------- 4
test('字段 summaryRollupAfter：会话摘要超过阈值后折叠成阶段摘要', async () => {
  const folded = []
  for (const threshold of [0, 1]) {
    const dir = await mkdtemp(join(tmpdir(), 'cm-sr-' + threshold + '-'))
    const ctx = mockCtx()
    apply(ctx, {
      ...BASE,
      dataDir: dir,
      summaryEnabled: true,
      summaryEvery: 2,
      summaryTickMs: 100,
      summaryIdleMs: 200,
      summaryRollupAfter: threshold,
    })
    await wait(150)
    for (let index = 0; index < 5; index += 1) {
      const session = { id: 'sess-' + index }
      ctx.emit('session/event', session, msg('a' + index, '第' + index + '个会话：今天在整理记忆插件的检索层，顺手补了几个测试。'))
      ctx.emit('session/event', session, msg('b' + index, '第' + index + '个会话：明天继续把面板里没用的东西清掉。'))
      await wait(220)
    }
    await wait(900)
    const log = await logOf(dir)
    const summaries = (log.match(/"ev":"session-summary"/g) || []).length
    const phases = (log.match(/"ev":"phase-summary"/g) || []).length
    folded.push({ summaries, phases })
    await cleanupDir(dir)
  }
  assert.ok(folded[1].summaries >= 2, '应至少产出 2 条会话摘要，实际 ' + JSON.stringify(folded[1]))
  assert.ok(folded[1].phases >= 1, 'summaryRollupAfter=1 时应折叠出阶段摘要，实际 ' + JSON.stringify(folded[1]))
})
