// client-smoke.mjs — 新前端（client.js v2.1）冒烟测试
//
// 覆盖：
//   1. 模块契约（apply / inject / name / theme / 两个槽位 / __ui）
//   2. CSS 令牌审计（抹掉 var() 兜底后裸颜色必须为 0）+ 布局不变量
//   3. 纯函数（buildTabs / buildModes / modePatch / toDraft / fieldValue / 格式化）
//   4. 真实渲染（迷你 React 运行时 mount→settle→click）：完整 state、缺字段 state、各页签
//   5. 协议（ROUTE / POLL_MS）与首屏请求
//
// 运行：node test/client-smoke.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(HERE, '..', 'client.js')
const SOURCE = fs.readFileSync(CLIENT, 'utf8')

/* ------------------------------------------------------------ 迷你 React -- */
// 只实现本面板用到的 4 个 hook；按「组件名」维护实例状态，因此重复 render 不会丢状态。

function createRuntime() {
  const store = new Map()
  const effects = []

  function instance(name) {
    if (!store.has(name)) store.set(name, { states: [], refs: [], memo: [], cursor: 0 })
    return store.get(name)
  }

  // 每次组件开始渲染时把 hook 游标归零（等价于 React 的 hook 顺序）。
  function beginRender(name) {
    const entry = instance(name)
    entry.cursor = 0
    return entry
  }

  const current = () => globalThis.__CURRENT_COMPONENT__ || 'root'

  const React = {
    createElement(type, props, ...children) {
      // 与 React 一致：children 挂在 props.children 上（组件内部读 props.children）
      const merged = { ...(props || {}) }
      if (children.length) merged.children = children.length === 1 ? children[0] : children
      return { type, props: merged }
    },
    useState(initial) {
      const entry = instance(current())
      const index = entry.cursor++
      if (!(index in entry.states)) entry.states[index] = typeof initial === 'function' ? initial() : initial
      return [entry.states[index], (next) => {
        entry.states[index] = typeof next === 'function' ? next(entry.states[index]) : next
      }]
    },
    useEffect(fn) {
      effects.push({ owner: current(), fn })
    },
    useMemo(fn) {
      const entry = instance(current())
      const index = entry.cursor++
      if (!(index in entry.memo)) entry.memo[index] = fn()
      return entry.memo[index]
    },
    useRef(initial) {
      const entry = instance(current())
      const index = entry.cursor++
      if (!(index in entry.refs)) entry.refs[index] = { current: initial }
      return entry.refs[index]
    },
  }
  return { React, effects, beginRender }
}

/* ------------------------------------------------------------ 加载 client -- */

function loadClient({ fetchImpl } = {}) {
  const runtime = createRuntime()
  const slots = []
  let exportsRef = null

  const sandbox = {
    console, setTimeout, clearInterval, setInterval: () => 0, Date, Math, JSON,
    Object, Array, Set, Map, String, Number, Boolean, Error, Promise,
    fetch: fetchImpl || (async () => ({ ok: true, status: 200, text: async () => '{"ok":true,"value":null}' })),
    document: undefined,
  }
  sandbox.window = {
    __ModuleLoader__: {
      load(definition) {
        const require = (id) => {
          if (id === 'react') return runtime.React
          throw new Error('unexpected require: ' + id)
        }
        exportsRef = definition.factory(require)
      },
    },
    confirm: () => true,
    history: { back() {} },
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'client.js' })

  assert.ok(exportsRef && exportsRef.__ui, '应导出 __ui 内省面')

  const ctx = {
    slots: {
      register(definition, component) {
        slots.push({ ...definition, component })   // DSH 签名：register(definition, component)
        return () => {}
      },
      inject(_name, cb) { return cb() },
    },
    effect(fn) { try { fn() } catch (ignored) { /* 忽略 */ } return () => {} },
    layout: { selectPanel() {} },
  }
  exportsRef.apply(ctx)

  RUNTIME = runtime
  return { exports: exportsRef, ui: exportsRef.__ui, runtime, slots, ctx, sandbox }
}

/* ------------------------------------------------------------ 渲染工具 -- */

let RUNTIME = null

function flatten(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const child of node) flatten(child, out); return out }
  if (typeof node === 'object' && typeof node.type === 'function') {
    const previous = globalThis.__CURRENT_COMPONENT__
    const name = String(node.type.name || 'anon')
    globalThis.__CURRENT_COMPONENT__ = name
    try {
      RUNTIME.beginRender(name)
      flatten(node.type(node.props), out)
    } finally { globalThis.__CURRENT_COMPONENT__ = previous }
    return out
  }
  if (typeof node === 'object') { flatten(node.props && node.props.children, out); return out }
  return out
}

function collect(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) collect(child, predicate, out); return out }
  if (predicate(node)) out.push(node)
  if (typeof node.type === 'function') {
    const previous = globalThis.__CURRENT_COMPONENT__
    const name = String(node.type.name || 'anon')
    globalThis.__CURRENT_COMPONENT__ = name
    try {
      RUNTIME.beginRender(name)
      collect(node.type(node.props), predicate, out)
    } finally { globalThis.__CURRENT_COMPONENT__ = previous }
    return out
  }
  collect(node.props && node.props.children, predicate, out)
  return out
}

function panelOf(loaded) {
  const slot = loaded.slots.find((item) => item.name === 'main')
  assert.ok(slot && typeof slot.component === 'function', '应注册 main 面板组件')
  return slot.component
}

/** 渲染并跑完 effect（首屏 fetch → setState），直到文本稳定。 */
async function mount(loaded, ctx) {
  const Panel = panelOf(loaded)
  let text = ''
  for (let round = 0; round < 6; round += 1) {
    const tree = Panel({ ctx })
    text = flatten(tree).join('\n')
    const pending = loaded.runtime.effects.splice(0)
    for (const effect of pending) {
      try {
        const dispose = effect.fn()
        if (typeof dispose === 'function') { /* 测试里不清理 */ }
      } catch (ignored) { /* 忽略 */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return { text }
}

/** 点某个 data-testid 的元素，然后重新渲染。 */
async function click(loaded, ctx, testid) {
  const Panel = panelOf(loaded)
  const tree = Panel({ ctx })
  const target = collect(tree, (node) => node.props && node.props['data-testid'] === testid)[0]
  assert.ok(target, '找不到元素: ' + testid)
  assert.equal(typeof target.props.onClick, 'function', testid + ' 应可点击')
  target.props.onClick()
  return mount(loaded, ctx)
}

/* ------------------------------------------------------------- 测试数据 -- */

const SECTIONS = {
  general: { zh: '基础' },
  memory: { zh: '记忆与预算' },
  extraction: { zh: '检索' },
  misc: { zh: '图像与工具' },
}

const FIELDS = [
  { key: 'enabled', section: 'general', type: 'bool', applies: 'restart', label: { zh: '启用插件' }, hint: { zh: '关闭后不再写入记忆。' } },
  { key: 'memoryBudgetTokens', section: 'memory', type: 'int', min: 100, max: 2000, step: 50, unit: 'tokens', label: { zh: '记忆块预算' }, hint: { zh: '每轮注入的记忆摘要上限。' } },
  { key: 'autoIngest', section: 'memory', type: 'bool', label: { zh: '自动写入记忆' } },
  { key: 'extractor', section: 'extraction', type: 'enum', label: { zh: '抽取方式' }, options: [{ value: 'rules', label: { zh: '仅规则' } }, { value: 'hybrid', label: { zh: '规则 + LLM' } }] },
  { key: 'embedPrefer', section: 'extraction', type: 'enum', label: { zh: '嵌入来源' }, options: [{ value: 'local', label: { zh: '只用内置小模型' } }, { value: 'npu', label: { zh: '优先 NPU 检索槽位' } }, { value: 'auto', label: { zh: '有 NPU 就用' } }] },
  { key: 'embedMinSimLocal', section: 'extraction', type: 'number', min: 0, max: 1, step: 0.01, label: { zh: '本地弃答阈值' } },
  { key: 'companionTools', section: 'misc', type: 'arr', label: { zh: '额外工具' } },
  { key: 'ocrEnabled', section: 'misc', type: 'bool', applies: 'restart', label: { zh: '启用 OCR' } },
]

const BASE_CONFIG = {
  enabled: true,
  memoryBudgetTokens: 400,
  autoIngest: true,
  extractor: 'hybrid',
  embedPrefer: 'local',
  embedMinSimLocal: 0.4,
  companionTools: ['a', 'b'],
  ocrEnabled: true,
  embedBaseUrl: '',
}

const FULL_STATE = {
  version: '1.0.0',
  now: Date.now(),
  config: BASE_CONFIG,
  fields: FIELDS,
  sections: SECTIONS,
  stats: { total: 30, active: 26, byType: { semantic: 12, profile: 6, commitment: 4, episodic: 4 } },
  dataDir: 'C:\\Users\\123\\.dsh\\companion-memory',
  files: { itemsBytes: 1360000, panelExists: false },
  ocr: { enabled: true, available: true, python: 'D:\\Python314\\python.exe' },
  extractor: { mode: 'hybrid', pending: 0, active: 0 },
  lastConsolidation: { at: Date.now() - 3600000, noise: 2, merged: 1, expired: 0 },
  organizer: null,
  memories: [
    {
      id: 'mem_1', type: 'profile', scope: 'user:local', status: 'active',
      summary: '用户住在苏州工业园区。', content: '用户住在苏州工业园区，靠近金鸡湖。',
      importance: 0.8, createdAt: Date.now() - 86400000, updatedAt: Date.now() - 3600000, lastAccess: 0,
      factKey: '居住地', factValue: '苏州工业园区', validFrom: Date.now() - 86400000, validTo: 0,
      supersededBy: '', hasEmbedding: true, embeddingDim: 512,
    },
    {
      id: 'mem_2', type: 'commitment', scope: 'user:local', status: 'active',
      summary: '这周五前要提交日语 N2 报名。', content: '这周五前要提交日语 N2 报名。',
      importance: 0.6, createdAt: Date.now() - 7200000, updatedAt: Date.now() - 7200000, lastAccess: 0,
      factKey: '', factValue: '', validFrom: Date.now() - 7200000, validTo: 0,
      supersededBy: '', hasEmbedding: false, embeddingDim: 0,
    },
  ],
  retrieval: {
    source: 'local',
    model: 'bge-small-zh-v1.5',
    dim: 512,
    vectors: { built: 24, total: 26 },
    npu: { ready: false, slot: 'memory-llamacpp-cuda', role: 'memory', model: 'WeMM-Embedding-2B-Q4_K_M', url: 'http://192.168.1.3:47300/v1' },
    lastBackfill: { at: Date.now() - 600000, ok: true, count: 24, total: 24, dim: 512, source: 'local' },
    lastSwitch: { at: Date.now() - 3600000, from: 'local|bge-small-zh-v1.5', to: 'npu|WeMM-Embedding-2B-Q4_K_M' },
    prefer: 'local',
    npuEnhanceEnabled: false,
    localEnabled: true,
    autoDownload: true,
  },
  actions: ['consolidate', 'backfill', 'forget', 'reset'],
  logTail: ['{"ev":"embed-backfill","total":24,"done":24,"dim":512}', '{"ev":"embed-resolve","source":"local"}'],
}

const DEGRADED_STATE = {
  version: '1.0.0',
  config: { enabled: true, extractor: 'rules' },
  fields: FIELDS.filter((field) => field.section === 'general' || field.section === 'memory'),
  sections: { general: SECTIONS.general, memory: SECTIONS.memory },
  stats: { total: 0, active: 0, byType: {} },
  dataDir: 'C:\\x',
  files: {},
  ocr: null,
  extractor: null,
  lastConsolidation: null,
  organizer: null,
  memories: [],
  retrieval: null,
  actions: ['consolidate'],
  logTail: [],
}

/* ----------------------------------------------------------------- 1 契约 -- */

const loaded = loadClient()
const ui = loaded.ui
assert.equal(typeof loaded.exports.apply, 'function', '应导出 apply')
assert.deepEqual(Array.from(loaded.exports.inject), ['slots', 'layout'], 'inject 依赖应为 slots/layout')
assert.equal(loaded.exports.name, 'dsh-plugin-companion-memory')
assert.equal(loaded.exports.theme, 'auto')
assert.equal(loaded.slots.length, 2, '应注册 sidebar + main 两个槽位')

const sidebar = loaded.slots.find((slot) => slot.name === 'sidebar.panellist')
assert.ok(sidebar, '应注册 sidebar.panellist')
assert.equal(sidebar.order, 41, '侧栏顺序应为 41')
assert.equal(typeof sidebar.label, 'function')
assert.equal(sidebar.label(), '棱镜', '显示名改为「棱镜」（仅显示名，目录仍是 LengJing）')
assert.ok(sidebar.component, '侧栏应带图标组件')
assert.ok(loaded.slots.find((slot) => slot.name === 'main'), '应注册 main 面板')

/* ------------------------------------------------------------------ 2 CSS -- */

const css = ui.CSS
assert.ok(typeof css === 'string' && css.length > 2000, 'CSS 应内联')

// 抹掉 var(--token, 兜底) 的兜底段后，剩余裸颜色必须为 0
const stripped = css.replace(/var\(--[a-z0-9-]+\s*,[^)]*\)/gi, 'var(--x)')
const naked = stripped.match(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/gi) || []
assert.deepEqual(naked, [], '不允许裸颜色字面量（只能是 var() 兜底），发现: ' + naked.join(', '))

const tokens = Array.from(new Set((css.match(/var\(--(?:dsw|ds)-[a-z0-9-]+/gi) || []).map((item) => item.slice(4))))
assert.ok(tokens.length >= 20, '应使用足够多的设计令牌，实际 ' + tokens.length)
for (const token of tokens) assert.match(token, /^--(dsw|ds)-/, '令牌必须来自 DSH 设计系统: ' + token)
assert.ok(!/!important/i.test(css), '不应出现 !important')
assert.ok(!/prefers-color-scheme/i.test(css), '深色适配交给令牌，不用 media query')

// 布局不变量（防「头居中、正文左贴」回归）
assert.ok(/\.cmp-page\{[^}]*align-items:center/.test(css), '.cmp-page 必须用 align-items:center 居中')
assert.ok(!/\.cmp-page>\*\{[^}]*margin-left:\s*auto/.test(css), '.cmp-page>* 不应使用 margin auto')
assert.ok(/\.cmp-stats\{[^}]*minmax\(126px/.test(css), '摘要卡最小宽应 <=126px')

/* ------------------------------------------------------------- 3 纯函数 -- */

const tabs = ui.buildTabs(FULL_STATE)
assert.deepEqual(Array.from(tabs, (tab) => tab.id), ['status', 'library', 'actions', 'cfg:general', 'cfg:memory', 'cfg:extraction', 'cfg:misc'],
  '页签顺序：状态/记忆库/操作 + 后端 sections 顺序')
assert.deepEqual(Array.from(ui.buildTabs({}), (tab) => tab.id), ['status', 'library', 'actions'], '没有 sections 时只保留三个固定页签')

const modesLocal = ui.buildModes(FULL_STATE)
// 默认 local 配置：两张卡（内置小模型 / 纯词面），没有 NPU 槽位信息时不出现第三张
assert.deepEqual(Array.from(modesLocal, (mode) => mode.key), ['local', 'lexical'], '默认只显示两个模式')
assert.equal(modesLocal.find((mode) => mode.key === 'local').active, true, 'local 模式应为当前生效')
assert.equal(modesLocal.find((mode) => mode.key === 'lexical').active, false, '词面模式未生效')

// 后端发现 NPU 检索槽位时，第三张卡出现且排在第一位
const withNpu = { ...FULL_STATE, retrieval: { ...FULL_STATE.retrieval, npuAvailable: { checked: true, found: true, slot: 'memory-llamacpp-vulkan', model: 'WeMM-Embedding-2B' } } }
const modesNpu = ui.buildModes(withNpu)
assert.deepEqual(Array.from(modesNpu, (mode) => mode.key), ['npu', 'local', 'lexical'], '有 NPU 槽位时显示三个模式')
assert.ok(modesNpu[0].desc.includes('WeMM-Embedding-2B'), 'NPU 卡片应显示槽位模型')
assert.equal(modesNpu[0].active, false, '默认 local 时 NPU 卡未选中')

// 点卡片 → 生成对应配置补丁
assert.equal(JSON.stringify(ui.modePatch('lexical')), JSON.stringify({ embedEnabled: false }), '纯词面 = 关闭 embedding')
assert.equal(JSON.stringify(ui.modePatch('local')), JSON.stringify({ embedEnabled: true, embedPrefer: 'local' }), '内置小模型')
assert.equal(JSON.stringify(ui.modePatch('npu')), JSON.stringify({ embedEnabled: true, embedPrefer: 'npu' }), 'NPU 增强')

// 状态页渲染出模式卡片（可点击按钮）

const draft = ui.toDraft(BASE_CONFIG)
assert.equal(draft.companionTools, 'a, b', '数组字段应转成逗号分隔草稿')
assert.equal(draft.memoryBudgetTokens, '400', '数字字段草稿应是字符串')

assert.equal(ui.fieldValue({ type: 'int' }, '500'), 500)
assert.equal(ui.fieldValue({ type: 'number' }, '0.42'), 0.42)
assert.equal(ui.fieldValue({ type: 'bool' }, true), true)
assert.deepEqual(Array.from(ui.fieldValue({ type: 'arr' }, 'x, y ,z')), ['x', 'y', 'z'])
assert.equal(ui.fieldValue({ type: 'str' }, 12), '12')

assert.equal(ui.fmtCount(12345), '12.3k')
assert.equal(ui.fmtBytes(1360000), '1.3 MB')
assert.ok(ui.fmtTime(Date.now()).startsWith('20'))
assert.equal(ui.sourceLabel('local'), '内置小模型')
assert.equal(ui.typeLabel('profile'), '档案')
assert.equal(ui.memoriesOf(FULL_STATE).length, 2)
assert.ok(ui.backfillText({ ok: true, count: 24, dim: 512, at: Date.now() - 1000 }).includes('24 条'))

/* --------------------------------------------------------------- 4 渲染 -- */

// 用一个按 state 应答的假 fetch，让首屏真正拿到数据
function fetcherFor(state) {
  return async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, value: state }) })
}

const fullLoaded = loadClient({ fetchImpl: fetcherFor(FULL_STATE) })
const full = await mount(fullLoaded, fullLoaded.ctx)
for (const expected of ['棱镜', '状态', '记忆库', '操作', '基础', '记忆与预算', '检索', '图像与工具',
  '概览', '活跃记忆', '26', '已建向量', '24 / 26', '内置小模型', 'bge-small-zh-v1.5', '512',
  '检索模式', '纯词面', '当前生效', '保存']) {
  assert.ok(full.text.includes(expected), '完整 state 应渲染「' + expected + '」')
  assert.ok(full.text.includes('检索模式'), '状态页应有检索模式卡片')
  assert.ok(full.text.includes('内置小模型') && full.text.includes('纯词面'), '两张模式卡都应渲染')
}
assert.ok(!full.text.includes('undefined'), '不允许渲染 undefined')
assert.ok(!full.text.includes('NaN'), '不允许渲染 NaN')
assert.ok(!full.text.includes('Host 未提供'), '不应出现占位文案')

const libraryFull = await click(fullLoaded, fullLoaded.ctx, 'cmp-tab-library')
assert.ok(libraryFull.text.includes('苏州工业园区'), '记忆库应列出记忆')
assert.ok(libraryFull.text.includes('档案'), '应显示中文类型标签')
assert.ok(libraryFull.text.includes('2 / 2 条'), '应显示 2 / 2 条')

const actionsFull = await click(fullLoaded, fullLoaded.ctx, 'cmp-tab-actions')
assert.ok(actionsFull.text.includes('立即分层'), '操作页应渲染 consolidate')
assert.ok(actionsFull.text.includes('重建向量索引'), '操作页应渲染 backfill')
assert.ok(actionsFull.text.includes('恢复默认配置'), '操作页应渲染 reset')

const configFull = await click(fullLoaded, fullLoaded.ctx, 'cmp-tab-cfg:extraction')
assert.ok(configFull.text.includes('检索'), '配置页应显示分组名')
assert.ok(configFull.text.includes('嵌入来源'), '配置页应渲染字段')
assert.ok(configFull.text.includes('优先 NPU 检索槽位'), '枚举字段应渲染选项')

// 缺字段的降级 state
const degradedLoaded = loadClient({ fetchImpl: fetcherFor(DEGRADED_STATE) })
const degraded = await mount(degradedLoaded, degradedLoaded.ctx)
assert.ok(degraded.text.includes('概览'), '缺字段时仍应渲染状态页')
assert.ok(!degraded.text.includes('undefined'), '缺字段时不应渲染 undefined')
assert.ok(!degraded.text.includes('NaN'), '缺字段时不应渲染 NaN')
assert.ok(!degraded.text.includes('Host 未提供'), '缺字段时不显示占位（没有就不渲染该行）')
assert.ok(!degraded.text.includes('还没有记忆'), '状态页不渲染记忆库空态')

const libraryEmpty = await click(degradedLoaded, degradedLoaded.ctx, 'cmp-tab-library')
assert.ok(libraryEmpty.text.includes('还没有记忆'), '空库应显示空态')
assert.ok(libraryEmpty.text.includes('对话中产生的可记忆内容会自动出现在这里'), '空态应有说明')

/* --------------------------------------------------------------- 5 协议 -- */

assert.equal(ui.ROUTE, '/plugins/dsh-plugin-companion-memory/panel')
assert.equal(ui.POLL_MS, 5000)

const calls = []
const probeLoaded = loadClient({
  fetchImpl: async (url, init) => {
    calls.push({ url, method: (init && init.method) || 'GET' })
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, value: FULL_STATE }) }
  },
})
await mount(probeLoaded, probeLoaded.ctx)
assert.ok(calls.length >= 1, '首屏应请求 state')
assert.equal(calls[0].url, '/plugins/dsh-plugin-companion-memory/panel/state')
assert.equal(calls[0].method, 'GET')

/* ------------------------------------------------------- 6 写请求与确认 -- */
// 补 AUDIT-ROUND5 §R5 点名的缺口：client-smoke 此前**只看 url 和 method，不看 headers**。
// 两个后果都是静默的：
//   ① 后端对 POST 强制 application/json（否则 415，见 src/panel.js requireJsonContentType）。
//      前端一旦漏掉这个头，面板上所有写操作都会失败，而 smoke 测试照样绿；
//   ② 危险操作（forget/reset）后端要求 confirm，前端漏传就永远 428 —— 同样测不出来。
// 这里真的点按钮、真的看请求头与请求体。

function recordingFetch(record) {
  return async (url, init) => {
    const options = init || {}
    record.push({
      url,
      method: options.method || 'GET',
      headers: options.headers || {},
      body: options.body,
      credentials: options.credentials,
    })
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, value: FULL_STATE }) }
  }
}

const wire = []
const wiredLoaded = loadClient({ fetchImpl: recordingFetch(wire) })
await mount(wiredLoaded, wiredLoaded.ctx)
// 切到记忆库页签，才拿得到「遗忘」按钮
await click(wiredLoaded, wiredLoaded.ctx, 'cmp-tab-library')

// ── ① 用户在确认框里点「取消」→ 必须什么都不发（不是发了再本地假装成功）──
wiredLoaded.sandbox.window.confirm = () => false
wire.length = 0
await click(wiredLoaded, wiredLoaded.ctx, 'cmp-forget-mem_1')
const cancelledPosts = wire.filter((call) => call.method === 'POST')
assert.deepEqual(cancelledPosts, [], '取消确认后不得发出任何写请求，实际发出: ' + JSON.stringify(cancelledPosts.map((c) => c.url)))

// ── ② 确认后发出的写请求：头、凭据、确认字段一个都不能少 ──
wiredLoaded.sandbox.window.confirm = () => true
wire.length = 0
await click(wiredLoaded, wiredLoaded.ctx, 'cmp-forget-mem_1')
const forgetCalls = wire.filter((call) => call.method === 'POST')
assert.equal(forgetCalls.length, 1, '确认后应发出且只发出一条写请求，实际 ' + forgetCalls.length)
const forgetCall = forgetCalls[0]
assert.equal(forgetCall.url, ui.ROUTE + '/action', '遗忘应 POST 到 /action')

// ★ 415 那一关要求的确切头
assert.ok(forgetCall.headers && typeof forgetCall.headers === 'object', '写请求必须带 headers 对象')
assert.equal(forgetCall.headers['content-type'], 'application/json', '写请求必须带 content-type: application/json（否则后端 415）')
assert.equal(forgetCall.credentials, 'same-origin', '写请求必须带 credentials: same-origin（DSH Gesture 会话校验依赖它）')

// ★ 428 那一关要求的确切字段
const forgetBody = JSON.parse(String(forgetCall.body || '{}'))
assert.equal(forgetBody.op, 'forget', '请求体应带 op')
assert.equal(forgetBody.confirm, true, 'forget 必须带 confirm:true（否则后端 428）')
assert.equal(forgetBody.payload && forgetBody.payload.id, 'mem_1', '请求体应带目标 id')

// ── ③ reset 的强确认：取消不发 / 确认带逐字 "RESET" ──
const resetLoaded = loadClient({ fetchImpl: recordingFetch(wire) })
await mount(resetLoaded, resetLoaded.ctx)
await click(resetLoaded, resetLoaded.ctx, 'cmp-tab-actions')

resetLoaded.sandbox.window.confirm = () => false
wire.length = 0
await click(resetLoaded, resetLoaded.ctx, 'cmp-action-reset')
assert.deepEqual(wire.filter((call) => call.method === 'POST'), [], 'reset 取消后不得发出写请求')

resetLoaded.sandbox.window.confirm = () => true
wire.length = 0
await click(resetLoaded, resetLoaded.ctx, 'cmp-action-reset')
const resetCalls = wire.filter((call) => call.method === 'POST')
assert.equal(resetCalls.length, 1, 'reset 确认后应发出一条写请求')
const resetBody = JSON.parse(String(resetCalls[0].body || '{}'))
assert.equal(resetBody.op, 'reset')
assert.equal(resetBody.confirm, 'RESET', 'reset 必须带逐字强确认字符串 "RESET"（不是布尔 true，否则后端 428）')
assert.equal(resetCalls[0].headers['content-type'], 'application/json', 'reset 写请求也必须带 application/json')

// ── ④ 非危险操作不额外加确认字段（别把 confirm 到处撒，掩盖真正的分级）──
resetLoaded.sandbox.window.confirm = () => true
wire.length = 0
await click(resetLoaded, resetLoaded.ctx, 'cmp-action-consolidate')
const consolidateCalls = wire.filter((call) => call.method === 'POST')
assert.equal(consolidateCalls.length, 1, 'consolidate 应发出一条第写请求')
const consolidateBody = JSON.parse(String(consolidateCalls[0].body || '{}'))
assert.equal(consolidateBody.op, 'consolidate')
assert.equal(consolidateBody.confirm, undefined, '普通操作不应带 confirm 字段')

/* --------------------------------------------------------------- 汇总 -- */

console.log('CLIENT_SMOKE_OK')
console.log('  · 契约：apply / inject=[slots,layout] / name / theme / 两个槽位（sidebar order 41）')
console.log('  · CSS：' + tokens.length + ' 个 DSH 令牌，0 个裸颜色，0 个 !important，0 个 prefers-color-scheme')
console.log('  · 纯函数：buildTabs / buildModes / modePatch / toDraft / fieldValue / fmt* 全部通过')
console.log('  · 渲染：完整 state + 缺字段 state + 记忆库/操作/配置页签均正常，无 undefined/NaN/占位文案')
console.log('  · 协议：GET ' + ui.ROUTE + '/state，POLL_MS=' + ui.POLL_MS)
console.log('  · 写请求：content-type=application/json + credentials + confirm（取消则零请求）')
