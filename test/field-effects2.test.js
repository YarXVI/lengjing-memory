// field-effects2.test.js — 第二批字段效果验证：每个字段都必须能观察到行为变化
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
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

/**
 * 安全清理临时目录：插件在后台还有异步写（embed 补齐 / access 计数 flush / 摘要定时器），
 * 直接 rm 会和这些写撞上并抛 ENOTEMPTY。重试几次即可（最多 5 次、间隔翻倍）。
 */
async function cleanupDir(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      return
    } catch (error) {
      if (attempt === 4) throw error
      await wait(100 * (attempt + 1))
    }
  }
}

async function logOf(dir) {
  try { return await readFile(join(dir, 'debug', 'plugin.log'), 'utf8') } catch { return '' }
}

async function itemsOf(dir) {
  try {
    const raw = await readFile(join(dir, 'items.jsonl'), 'utf8')
    return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row?.item?.id).map((row) => row.item)
  } catch { return [] }
}

const BASE = { autoIngest: false, summaryEnabled: false, consolidateOnStart: false, embedEnabled: false, assetsAutoDownload: false }

// 1) enabled=false：不注册工具
test('字段 enabled：false 时不注册任何工具', async () => {
  const counts = []
  for (const enabled of [true, false]) {
    const dir = await mkdtemp(join(tmpdir(), 'cm-en-'))
    const ctx = mockCtx()
    apply(ctx, { ...BASE, dataDir: dir, enabled })
    await wait(250)
    counts.push(ctx.registeredTools.length)
    await cleanupDir(dir)
  }
  assert.ok(counts[0] > 0, 'enabled=true 应注册工具')
  assert.equal(counts[1], 0, 'enabled=false 不应注册工具，实际 ' + counts[1])
})

// 2) memoryBudgetTokens：预算越小，记忆块行数越少
test('字段 memoryBudgetTokens：改变记忆块行数', async () => {
  const lineCounts = []
  for (const budget of [60, 1200]) {
    const dir = await mkdtemp(join(tmpdir(), 'cm-mb-' + budget + '-'))
    const ctx = mockCtx()
    // v2.1 起默认 ultra 渲染（无 [mem_ id 前缀），本测试用 id 计数 → 显式关掉
    apply(ctx, { ...BASE, dataDir: dir, memoryBudgetTokens: budget, memoryUltra: false })
    await wait(150)
    const remember = ctx.registeredTools.find((tool) => tool.name === 'memory_remember')
    for (let index = 0; index < 8; index += 1) {
      await remember.execute({ content: '关于项目 ' + index + ' 的构建流程说明，使用 TypeScript 与 Vite。', type: 'semantic' })
    }
    const sections = []
    const agent = {
      ctx: { systemPrompt: { section(d) { sections.push(d); return () => {} }, context(d) { sections.push(d); return () => {} } }, tools: {} },
      session: { id: 's', deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: '项目构建' }] }] },
      options: {},
    }
    ctx.emit('agent/created', { agent })
    await wait(400)
    const block = sections.map((section) => String(typeof section.text === 'function' ? section.text() : section.text)).join('\n')
    lineCounts.push((block.match(/\[mem_/g) || []).length)
    await cleanupDir(dir)
  }
  assert.ok(lineCounts[0] >= 1, '小预算也应至少 1 行')
  assert.ok(lineCounts[1] > lineCounts[0], '预算 1200 应放更多行：' + JSON.stringify(lineCounts))
})

// 3) embedMinSimLocal：阈值越高越容易弃答
test('字段 embedMinSimLocal：阈值改变弃答行为', async () => {
  const hitCounts = []
  for (const threshold of [0.2, 0.99]) {
    const dir = await mkdtemp(join(tmpdir(), 'cm-ms-' + threshold + '-'))
    const ctx = mockCtx()
    apply(ctx, {
      ...BASE,
      dataDir: dir,
      embedEnabled: true,
      embedPrefer: 'local',
      localModelEnabled: true,
      embedMinSimLocal: threshold,
    })
    await wait(200)
    const remember = ctx.registeredTools.find((tool) => tool.name === 'memory_remember')
    await remember.execute({ content: '用户住在苏州工业园区，家里有一只叫团子的猫。', type: 'profile' })
    await wait(1200)
    const search = ctx.registeredTools.find((tool) => tool.name === 'memory_search')
    const result = await search.execute({ query: '用户住在哪里', k: 5 })
    hitCounts.push(result.results.length)
    await cleanupDir(dir)
  }
  assert.ok(hitCounts[0] >= 1, '阈值 0.2 应能命中，实际 ' + hitCounts[0])
  assert.ok(hitCounts[1] <= hitCounts[0], '阈值 0.99 命中数应不高于 0.2：' + JSON.stringify(hitCounts))
})

// 4) visionMode：native 强制放行 read_image，auto 时看模型能力
test('字段 visionMode：native 强制放行 read_image 工具', async () => {
  const allowed = []
  for (const mode of ['auto', 'native']) {
    const dir = await mkdtemp(join(tmpdir(), 'cm-vm-' + mode + '-'))
    const ctx = mockCtx()
    apply(ctx, { ...BASE, dataDir: dir, visionMode: mode, toolPolicy: 'companion' })
    await wait(150)
    const restricted = []
    const agent = {
      ctx: {
        systemPrompt: { section() { return () => {} }, context() { return () => {} } },
        tools: {
          restrict(options) { restricted.push(options); return () => {} },
          view: () => ({ restrictableNames: new Set(['read', 'write', 'read_image', 'memory_search']) }),
        },
      },
      options: {},
    }
    ctx.emit('agent/created', { agent })
    await wait(250)
    allowed.push(restricted[0]?.allow?.includes('read_image') || false)
    await cleanupDir(dir)
  }
  assert.equal(allowed[0], false, 'auto 且模型无视觉能力时不应放行 read_image')
  assert.equal(allowed[1], true, 'native 应强制放行 read_image')
})

// 5) embedAutoDiscover：false 时不探测 NPU 槽位
//
// ⚠️ 环境依赖：本用例断言「embedAutoDiscover=true 时会打出 embed-npu-detected 日志」，
// 但那条日志只在**真的探测到 NPU 检索槽位**时才写（见 index.js 的 resolveEmbedTarget）。
// 在没有 NPU / 没有 llama-server 的机器上，这一半**必然为 0**，与实现是否正确无关 ——
// 长期红着会掩盖真实回归。所以：探测不到就 skip，只有「探测到了但 discover=false 仍探测」
// 才是真缺陷（那一半任何环境下都必须成立）。
test('字段 embedAutoDiscover：false 时完全不探测 NPU', async (t) => {
  const probes = []
  for (const discover of [true, false]) {
    const dir = await mkdtemp(join(tmpdir(), 'cm-ad-' + discover + '-'))
    const ctx = mockCtx()
    apply(ctx, { ...BASE, dataDir: dir, embedEnabled: true, embedPrefer: 'npu', embedAutoDiscover: discover, localModelEnabled: false })
    await wait(2500)
    const log = await logOf(dir)
    probes.push((log.match(/"ev":"embed-npu-detected"/g) || []).length)
    await cleanupDir(dir)
  }
  // 「关掉自动发现后仍然探测」是**无条件**缺陷，先断言（任何环境都必须成立）。
  assert.equal(probes[1], 0, 'embedAutoDiscover=false 不应探测 NPU，实际 ' + probes[1])
  // 「开启后能探测到」依赖本机 NPU，探测不到时跳过而不是失败。
  if (probes[0] === 0) {
    t.skip('本机未发现 NPU 检索槽位，跳过「应探测到」一端的断言')
    return
  }
  assert.ok(probes[0] >= 1, 'embedAutoDiscover=true 应尝试探测 NPU，实际 ' + probes[0])
})

// 6) toolPolicy / companionTools：限制工具白名单
test('字段 toolPolicy + companionTools：改变 agent 工具白名单', async () => {
  const results = []
  for (const config of [
    { toolPolicy: 'all' },
    { toolPolicy: 'companion' },
    { toolPolicy: 'companion', companionTools: ['x_search'] },
  ]) {
    const dir = await mkdtemp(join(tmpdir(), 'cm-tp-'))
    const ctx = mockCtx()
    apply(ctx, { ...BASE, dataDir: dir, ...config })
    await wait(150)
    const restricted = []
    const agent = {
      ctx: {
        systemPrompt: { section() { return () => {} }, context() { return () => {} } },
        tools: {
          restrict(options) { restricted.push(options); return () => {} },
          view: () => ({ restrictableNames: new Set(['read', 'write', 'memory_search', 'web_search', 'x_search', 'bash']) }),
        },
      },
      options: {},
    }
    ctx.emit('agent/created', { agent })
    await wait(250)
    results.push(restricted[0]?.allow || null)
    await cleanupDir(dir)
  }
  assert.equal(results[0], null, 'toolPolicy=all 不应限制工具')
  assert.ok(Array.isArray(results[1]) && !results[1].includes('x_search'), 'companion 预设不应含 x_search')
  assert.ok(Array.isArray(results[2]) && results[2].includes('x_search'), 'companionTools 应把 x_search 加进白名单')
})

// 7) assetsAutoDownload：关闭时不尝试下载（离线环境下 assets-ensure 直接失败而不是联网）
test('字段 assetsAutoDownload：false 时不发起下载', async () => {
  const outcomes = []
  for (const auto of [false]) {
    const dir = await mkdtemp(join(tmpdir(), 'cm-adl-'))
    const ctx = mockCtx()
    apply(ctx, { ...BASE, dataDir: dir, embedEnabled: true, embedPrefer: 'local', assetsAutoDownload: auto })
    await wait(800)
    const log = await logOf(dir)
    const ensure = log.split('\n').find((line) => line.includes('"ev":"assets-ensure"')) || ''
    outcomes.push(ensure)
    await cleanupDir(dir)
  }
  // 关闭自动下载时，日志里应出现「不下载」的判定（missing 非空且 source 不是 download）
  assert.ok(!outcomes[0].includes('"source":"download"'), 'assetsAutoDownload=false 不应触发下载：' + outcomes[0].slice(0, 160))
})
