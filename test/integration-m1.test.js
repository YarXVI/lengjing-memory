import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { cleanupDir } from './test-helpers.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function mockCtx() {
  const handlers = new Map()
  const tools = []
  const effects = []
  return {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register(def) { tools.push(def); return () => {} } },
    on(event, fn) { const list = handlers.get(event) || []; list.push(fn); handlers.set(event, list); return () => {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); return d },
    inject(_deps, cb) { return cb(this) },
    get() { return undefined },
    emit(event, ...args) { for (const fn of handlers.get(event) || []) fn(...args) },
    registeredTools: tools,
    effects,
  }
}

test('hybrid + noise filter: chatter skipped, real event stored', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-m1-'))
  const ctx = mockCtx()
  try {
    apply(ctx, {
      dataDir: dir,
      autoIngest: true,
      agentInstructions: false,
      extractor: 'rules',
      noiseFilter: true,
      consolidateOnStart: false,
      debug: false,
    })
    await wait(50)
    const event = (id, text) => ({ type: 'user/message', data: { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } })
    ctx.emit('session/event', { id: 's' }, event('m1', '今天有点累。'))
    await wait(80)
    const search = ctx.registeredTools.find((t) => t.name === 'memory_search')
    assert.equal((await search.execute({ query: '累' })).results.length, 0, 'pure chatter should not be stored')
    ctx.emit('session/event', { id: 's' }, event('m2', '今天去医院复诊。'))
    await wait(80)
    assert.ok((await search.execute({ query: '复诊' })).results.length >= 1, 'real event should be stored')
  } finally {
    for (const dispose of ctx.effects) { try { dispose() } catch {} }
    await cleanupDir(dir)
  }
})

