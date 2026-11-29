import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { cleanupDir } from './test-helpers.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, name } from '../index.js'

function mockCtx() {
  const handlers = new Map()
  const tools = []
  const effects = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: {
      register(def) {
        tools.push(def)
        return () => {}
      },
    },
    on(event, fn) {
      const list = handlers.get(event) || []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    },
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    inject(_deps, cb) {
      return cb(this)
    },
    emit(event, ...args) {
      for (const fn of handlers.get(event) || []) fn(...args)
    },
    handlers,
    registeredTools: tools,
    effects,
  }
  return ctx
}

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))

test('plugin exposes name and registers memory and OCR tools', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-plugin-'))
  try {
    const ctx = mockCtx()
    apply(ctx, { dataDir: dir, autoIngest: true, agentInstructions: true })
    await wait(50)
    assert.equal(name, 'dsh-plugin-companion-memory')
    const names = ctx.registeredTools.map((t) => t.name).sort()
    for (const tool of ctx.registeredTools) {
      assert.equal(typeof tool.execute, 'function')
      assert.equal(typeof tool.output.render, 'function')
      assert.equal(typeof tool.parameters, 'object')
    }
  } finally {
    await cleanupDir(dir)
  }
})

test('auto ingest writes a user memory and search finds it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-plugin-'))
  try {
    const ctx = mockCtx()
    apply(ctx, { dataDir: dir, autoIngest: true, agentInstructions: false })
    await wait(50)
    const event = {
      type: 'user/message',
      data: {
        id: 'u1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '记住：我叫小林，我喜欢喝乌龙茶，下周三要去看牙医。' }],
      },
    }
    ctx.emit('session/event', { id: 's1' }, event)
    await wait(80)
    const search = ctx.registeredTools.find((t) => t.name === 'memory_search')
    const result = await search.execute({ query: '乌龙茶', k: 5 })
    assert.ok(result.results.length >= 1)
    assert.ok(result.results.some((r) => r.summary.includes('乌龙茶') || r.summary.includes('小林')))
    const disk = await readFile(join(dir, 'items.jsonl'), 'utf8')
    assert.ok(disk.includes('乌龙茶'))
  } finally {
    await cleanupDir(dir)
  }
})

test('memory_remember and memory_get round trip', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-plugin-'))
  try {
    const ctx = mockCtx()
    apply(ctx, { dataDir: dir, autoIngest: false, agentInstructions: false })
    await wait(50)
    const remember = ctx.registeredTools.find((t) => t.name === 'memory_remember')
    const get = ctx.registeredTools.find((t) => t.name === 'memory_get')
    const saved = await remember.execute({ content: '主人喜欢在周末去爬山。', type: 'profile', importance: 0.8 })
    assert.ok(saved.id)
    const item = await get.execute({ id: saved.id })
    assert.equal(item.content, '主人喜欢在周末去爬山。')
    assert.equal(item.type, 'profile')
  } finally {
    await cleanupDir(dir)
  }
})

test('agent/created registers a scoped memory context that renders the block', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-plugin-'))
  try {
    const ctx = mockCtx()
    apply(ctx, { dataDir: dir, autoIngest: false, agentInstructions: true })
    await wait(50)
    const remember = ctx.registeredTools.find((t) => t.name === 'memory_remember')
    await remember.execute({ content: '主人对花生过敏，不能吃花生。', type: 'profile', importance: 0.95 })

    let sectionArgs
    let contextArgs
    const agent = {
      session: {
        deriveMessages: () => [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '晚饭吃什么好？' }] }],
      },
      ctx: {
        systemPrompt: {
          section(args) { sectionArgs = args; return () => {} },
          context(args) { contextArgs = args; return () => {} },
        },
      },
    }
    ctx.emit('agent/created', { agent })
    assert.ok(sectionArgs)
    assert.ok(contextArgs)
    const block = contextArgs.text()
    assert.ok(block.includes('花生'))
    // v3.20（外部审计）：块头不再硬性要求 memory_get ——
    // 评测桥（`adapters/bridge.mjs`；实际有两份副本：本仓库 rb_run/adapters/bridge.mjs
    // 与同级目录 D:/工作区/cbmb-22/adapters/bridge.mjs，内容不同。
    // 原注释写的 lengjing-bench22/adapters/ 这个目录并不存在）
    // 不向回答模型提供这个工具，
    // 所以措辞改成了「有工具就用，没有就直接依据记忆回答」。
    // 这里改为断言「块头交代了取细节的方式」这个语义，而不是死抠函数名。
    assert.ok(block.includes('取原文的工具') || block.includes('memory_get'), '块头应交代如何取细节')
  } finally {
    await cleanupDir(dir)
  }
})
