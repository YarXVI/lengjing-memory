// v0.9.2 渲染侧取最新画像 —— **真行为测试**，不是源码 grep。
//
// 为什么单独写：v0920 里那 7 条是结构性守卫（读源码断言实现存在），我在 ROUND5 审计里
// 批评过这种写法（「断言实现里出现过这个名字」）。守卫能防「整段被删」，但防不住
// 「逻辑写反」。这条走真实渲染路径：构造两份 autoProfile（旧的多一条、新的少一条），
// 断言块里渲染的是**新**那份。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { MemoryStore } from '../src/store.js'
import { cleanupDir } from './test-helpers.mjs'

const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms))

function mockCtx() {
  const handlers = new Map()
  return {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register() { return () => {} } },
    on(event, fn) {
      const list = handlers.get(event) || []
      list.push(fn)
      handlers.set(event, list)
    },
    effect(fn) { return fn() },
    inject(_deps, cb) { return cb(this) },
    emit(event, ...args) { for (const fn of handlers.get(event) || []) fn(...args) },
  }
}

test('v0.9.2 渲染侧: 库里有新旧两份 active 画像时，必须渲染新的那份', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-renderprof-'))
  try {
    const store = new MemoryStore({ dir })
    await store.init()
    // 旧画像：profileItemCount 小；新画像：大。
    // 故意让**旧的先写入**（模拟「新画像已写、旧画像还没 supersede」的刷新窗口）。
    store.add({
      type: 'profile', content: '职业：蛋糕店学徒（旧档案）', summary: '职业：蛋糕店学徒（旧档案）',
      createdAt: Date.now() - 86400000,
      meta: { scope: 'user:local', autoProfile: true, profileLines: 1, profileItemCount: 100 },
    })
    store.add({
      type: 'profile', content: '职业：街道办上班（新档案）', summary: '职业：街道办上班（新档案）',
      createdAt: Date.now(),
      meta: { scope: 'user:local', autoProfile: true, profileLines: 1, profileItemCount: 300 },
    })
    store.close()

    const ctx = mockCtx()
    apply(ctx, { dataDir: dir, autoIngest: false, agentInstructions: false, profileAutoGenerate: true })
    await wait(200)

    let blockText = ''
    const agent = {
      session: {
        id: 's1',
        deriveMessages: () => [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我今天上班怎么样？' }] }],
      },
      ctx: {
        systemPrompt: {
          section() { return () => {} },
          context(args) { blockText = args.text(); return () => {} },
        },
      },
    }
    ctx.emit('agent/created', { agent })
    assert.ok(blockText, '应当渲染出记忆块')
    assert.ok(blockText.includes('街道办上班（新档案）'),
      '块里必须渲染**新**画像（.find() 会取到先写入的旧画像）')
    assert.ok(!blockText.includes('蛋糕店学徒（旧档案）'),
      '块里不得出现旧画像')
  } finally {
    await cleanupDir(dir)
  }
})
