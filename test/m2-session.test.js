import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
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

const wait = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

function userMessage(id, text) {
  return {
    type: 'user/message',
    data: { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }
}

async function readItems(dir) {
  const raw = await readFile(join(dir, 'items.jsonl'), 'utf8')
  const byId = new Map()
  for (const line of raw.split('\n').filter(Boolean)) {
    const record = JSON.parse(line)
    if (record?.item?.id) byId.set(record.item.id, record.item)
  }
  return [...byId.values()]
}

test('M2: 会话攒够消息后自动产出会话摘要，并进入渲染块', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-m2-'))
  try {
    const ctx = mockCtx()
    apply(ctx, {
      dataDir: dir,
      autoIngest: true,
      agentInstructions: true,
      extractor: 'rules',
      summaryEvery: 3,
      summaryTickMs: 60,
      summaryIdleMs: 10 * 60 * 1000,
    })
    await wait(120)

    const session = { id: 'session-m2-test' }
    const lines = ['我最近在准备日语 N2', '周末想去爬山', '我喜欢喝乌龙茶']
    for (const [index, text] of lines.entries()) {
      ctx.emit('session/event', session, userMessage('m' + index, text))
    }
    await wait(500)

    const items = await readItems(dir)
    const summary = items.find((item) => item?.meta?.kind === 'session-summary')
    assert.ok(summary, '应产出 session-summary 记录，实际: ' + JSON.stringify(items.map((i) => i.type)))
    assert.equal(summary.type, 'episodic')
    assert.equal(summary.meta.scope, 'session:session-m2-test')
    assert.ok(summary.summary.includes('N2'), '摘要应包含主线事实: ' + summary.summary)

    // 渲染：agent/created 注册的 context provider 应把会话摘要塞进记忆块
    let captured
    const agent = {
      session: {
        id: 'session-m2-test',
        deriveMessages: () => [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我最近在准备什么考试？' }] }],
      },
      ctx: {
        systemPrompt: {
          section() { return () => {} },
          context(args) { captured = args; return () => {} },
        },
      },
    }
    ctx.emit('agent/created', { agent })
    await wait(20)
    assert.ok(captured, 'context provider 应被注册')
    const block = captured.text()
    assert.ok(block.includes('会话摘要'), '记忆块应含会话摘要段: ' + block.slice(0, 200))
    assert.ok(block.includes('N2'), '记忆块应含摘要内容: ' + block.slice(0, 200))
  } finally {
    await cleanupDir(dir)
  }
})

test('M2: memory_search 支持 offset 分页', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-m2-page-'))
  try {
    const ctx = mockCtx()
    apply(ctx, { dataDir: dir, autoIngest: false, extractor: 'rules' })
    await wait(100)
    const remember = ctx.registeredTools.find((tool) => tool.name === 'memory_remember')
    const search = ctx.registeredTools.find((tool) => tool.name === 'memory_search')
    for (const text of ['用户喜欢乌龙茶', '用户喜欢乌龙茶加奶', '用户喜欢乌龙茶配点心', '用户喜欢乌龙茶配书']) {
      await remember.execute({ content: text, type: 'profile', importance: 0.7 })
    }
    const first = await search.execute({ query: '乌龙茶', k: 2 })
    assert.equal(first.results.length, 2)
    assert.equal(first.offset, 0)
    assert.equal(first.nextOffset, 2)
    assert.equal(first.hasMore, true)
    const second = await search.execute({ query: '乌龙茶', k: 2, offset: 2 })
    assert.equal(second.offset, 2)
    assert.equal(second.nextOffset, 4)
    assert.equal(second.hasMore, false)
    const ids = new Set([...first.results, ...second.results].map((r) => r.id))
    assert.equal(ids.size, 4, '两页不应重复')
    const rendered = search.output.render({}, first)
    assert.ok(rendered[0].text.includes('offset=2'))
  } finally {
    await cleanupDir(dir)
  }
})
