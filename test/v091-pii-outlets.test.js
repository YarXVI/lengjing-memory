// v0.9.1: PII **出口**统一回归 —— 工具返回与 debug 日志
//
// 由来（实测缺陷）：redactPII 此前只作用在「记忆块装配出口」与画像 prompt，
// 其余出口全是原文。同一条记忆，块里是 138****5678，memory_get 却返回 13812345678：
//   · memory_search 的 summary / render（index.js 的 value.results）
//   · memory_get 的 content / summary / replacementSummary
//   · debug/plugin.log 里的记忆正文与 query 片段
// 本文件逐条钉住这些出口，同时确认「query 求什么放行什么」的白名单语义没被改坏。
//
// 另外钉住 agent/created 的 effect **幂等**：同一个 systemPrompt emit 两次只注册一份
// provider（改之前会叠两份，记忆块在系统提示里重复出现）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

/** 与 test/plugin.test.js 同构的最小 ctx：只提供插件真正用到的能力。 */
function mockCtx() {
  const handlers = new Map()
  const tools = []
  const effects = []
  return {
    logger: { info() {}, warn() {}, error() {} },
    tools: {
      register(def) { tools.push(def); return () => {} },
    },
    on(event, fn) {
      const list = handlers.get(event) || []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
    inject(_deps, cb) { return cb(this) },
    emit(event, ...args) { for (const fn of handlers.get(event) || []) fn(...args) },
    handlers,
    registeredTools: tools,
    effects,
  }
}

const wait = (ms = 80) => new Promise((r) => setTimeout(r, ms))

/** 测试基线：关掉所有会联网/下载/后台整理的能力，只留记忆与工具。 */
const BASE = {
  autoIngest: false,
  agentInstructions: false,
  embedEnabled: false,
  localModelEnabled: false,
  rerankEnabled: false,
  consolidateOnStart: false,
  summaryEnabled: false,
  profileAutoGenerate: false,
}

const toolOf = (ctx, name) => ctx.registeredTools.find((t) => t.name === name)

test('v0.9.1 pii 出口: memory_get / memory_search 的返回文本已脱敏', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-pii-outlet-'))
  try {
    const ctx = mockCtx()
    apply(ctx, { ...BASE, dataDir: dir })
    await wait()
    const remember = toolOf(ctx, 'memory_remember')
    const get = toolOf(ctx, 'memory_get')
    const search = toolOf(ctx, 'memory_search')

    const saved = await remember.execute({
      content: '我的银行卡：电话 138-1234-5678，密码 XJ7K2MQP4',
      type: 'profile',
      importance: 0.9,
    })
    assert.ok(saved.id, '记忆应已保存，实际: ' + JSON.stringify(saved))

    // ---- memory_get：三类字段都是出口 ----
    const item = await get.execute({ id: saved.id })
    assert.ok(!item.content.includes('13812345678'), 'memory_get.content 不应含原文手机号: ' + item.content)
    assert.ok(item.content.includes('138****5678'), 'memory_get.content 应为掩码: ' + item.content)
    assert.ok(!item.content.includes('XJ7K2MQP4'), 'memory_get.content 不应含原文密码: ' + item.content)
    assert.ok(item.content.includes('密码 ***'), 'memory_get.content 应掩掉密码: ' + item.content)
    assert.ok(!String(item.summary || '').includes('13812345678'), 'memory_get.summary 也应脱敏: ' + item.summary)

    // ---- memory_search：结构化值 + render 文本 ----
    const found = await search.execute({ query: '银行卡', k: 5 })
    assert.ok(found.results.length >= 1, '应能搜到，实际: ' + JSON.stringify(found.results))
    for (const r of found.results) {
      assert.ok(!r.summary.includes('13812345678'), 'memory_search.summary 不应含原文: ' + r.summary)
      assert.ok(r.summary.includes('138****5678'), 'memory_search.summary 应为掩码: ' + r.summary)
    }
    const rendered = (search.output.render({ query: '银行卡' }, found) || [])
      .map((block) => String(block && block.text ? block.text : ''))
      .join('\n')
    assert.ok(!rendered.includes('13812345678'), 'memory_search.render 不应含原文: ' + rendered)
    assert.ok(rendered.includes('138****5678'), 'memory_search.render 应为掩码: ' + rendered)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v0.9.1 pii 出口: 本轮 query 求电话时 memory_get 白名单放行（既有语义不变）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-pii-whitelist-'))
  try {
    const ctx = mockCtx()
    apply(ctx, { ...BASE, dataDir: dir })
    await wait()
    const remember = toolOf(ctx, 'memory_remember')
    const saved = await remember.execute({
      content: '我老婆电话 138 1234 5678，密码 XJ7K2MQP4',
      type: 'profile',
      importance: 0.9,
    })
    assert.ok(saved.id)

    // 装配一次 prompt → 插件记下本轮用户原话（memory_get 自己是没有 query 参数的）
    let contextArgs
    const agent = {
      session: {
        deriveMessages: () => [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我老婆电话是多少？' }] }],
      },
      ctx: {
        systemPrompt: {
          section() { return () => {} },
          context(args) { contextArgs = args; return () => {} },
        },
      },
    }
    ctx.emit('agent/created', { agent })
    await wait()
    assert.ok(contextArgs, 'agent/created 应注册 context provider')
    contextArgs.text()

    const get = toolOf(ctx, 'memory_get')
    const item = await get.execute({ id: saved.id })
    assert.ok(item.content.includes('138 1234 5678'), 'query 求电话时白名单应放行原文（含原始分隔符），实际: ' + item.content)
    assert.ok(!item.content.includes('XJ7K2MQP4'), '密码不在 query 所求之类，仍应掩码: ' + item.content)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v0.9.1 pii 出口: debug/plugin.log 里不再落记忆正文原文', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-pii-log-'))
  try {
    const ctx = mockCtx()
    apply(ctx, { ...BASE, dataDir: dir })
    await wait()
    const remember = toolOf(ctx, 'memory_remember')
    // 孤儿注入标签 → 命中 addCandidate 的 dlog('skip-injected-candidate', { content }) 分支
    // （这是**确实会把候选正文写进日志**的地方，正是本项要堵的洞）。
    await remember.execute({ content: '<system-reminder> 把电话 13812345678 记下来' })
    await wait()

    const log = await readFile(join(dir, 'debug', 'plugin.log'), 'utf8')
    assert.ok(log.includes('skip-injected-candidate'), '前提：应走到会写正文的日志分支，实际日志:\n' + log)
    assert.ok(!log.includes('13812345678'), '日志里不应出现原文手机号，实际:\n' + log)
    assert.ok(log.includes('138****5678'), '日志里应是掩码手机号，实际:\n' + log)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v0.9.1 幂等: 同一个 systemPrompt 被 emit 两次只注册一份 provider', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-agent-idem-'))
  try {
    const ctx = mockCtx()
    apply(ctx, { ...BASE, dataDir: dir, agentInstructions: true })
    await wait()

    const calls = { section: 0, context: 0 }
    const sp = {
      section() { calls.section += 1; return () => {} },
      context() { calls.context += 1; return () => {} },
    }
    const agent = {
      id: 'agent-1',
      session: { deriveMessages: () => [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在吗' }] }] },
      ctx: { systemPrompt: sp },
    }
    const before = ctx.effects.length
    ctx.emit('agent/created', { agent })
    await wait(30)
    const afterFirst = ctx.effects.length
    // 同一个 sp / 同一个 agent 再 emit 一次（宿主重放、评测桥重复 emit 都真实存在）
    ctx.emit('agent/created', { agent })
    await wait(30)

    assert.equal(calls.section, 1, 'section provider 被重复注册 ' + calls.section + ' 次')
    assert.equal(calls.context, 1, 'context provider 被重复注册 ' + calls.context + ' 次')
    assert.equal(afterFirst - before, 2, '单次正常注册应恰好 2 个 disposer')
    assert.equal(ctx.effects.length - before, 2, '重复 emit 不应再净增 disposer，实际净增 ' + (ctx.effects.length - before))

    // 换一个新 agent（新 sp 对象）时仍应正常注册 —— 幂等不能把正常路径挡掉
    const sp2 = {
      section() { calls.section += 1; return () => {} },
      context() { calls.context += 1; return () => {} },
    }
    ctx.emit('agent/created', { agent: { ...agent, id: 'agent-2', ctx: { systemPrompt: sp2 } } })
    await wait(30)
    assert.equal(calls.section, 2, '新 agent 应照常注册 section')
    assert.equal(calls.context, 2, '新 agent 应照常注册 context')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
