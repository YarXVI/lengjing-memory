import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PANEL_FIELDS,
  SECTION_LABELS,
  PANEL_ROUTE,
  applyPanelOverrides,
  panelFilePath,
  readPanelFile,
  registerPanel,
  sanitizePatch,
  writePanelFile,
} from '../src/panel.js'

const tmp = () => mkdtemp(join(tmpdir(), 'cm-panel-'))

test('panel: sanitizePatch validates types and ranges', () => {
  const { patch, ignored } = sanitizePatch({
    memoryBudgetTokens: '9999',
    autoIngest: 'yes',
    notAField: 'bogus',
    companionTools: 'read, write, web_search',
    nope: 1,
  })
  assert.equal(patch.memoryBudgetTokens, 2000)
  assert.equal(patch.notAField, undefined)
  assert.deepEqual(patch.companionTools, ['read', 'write', 'web_search'])
  assert.ok(ignored.includes('autoIngest'))
  assert.ok(ignored.includes('nope'))
})

test('panel: panel.json persists overrides and applies to cfg', async () => {
  const dir = await tmp()
  try {
    const saved = writePanelFile(dir, { memoryBudgetTokens: 350 })
    assert.equal(saved.ok, true)
    assert.ok(panelFilePath(dir).endsWith('panel.json'))
    assert.deepEqual(readPanelFile(dir).data, { memoryBudgetTokens: 350 })
    const cfg = { memoryBudgetTokens: 400 }
    applyPanelOverrides(cfg, dir)
    assert.equal(cfg.memoryBudgetTokens, 350)
    assert.equal(cfg.memoryBudgetTokens, 350)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('panel: route serves state and accepts patch (loopback header)', async () => {
  const dir = await tmp()
  try {
    let route
    const ctx = {
      inject(deps, cb) {
        if (deps.includes('connection')) cb({ get: () => null, effect: (fn) => fn() })
        if (deps.includes('webServer')) cb({ get: () => ({ register: (r) => { route = r; return () => {} } }), effect: (fn) => fn() })
      },
      effect(fn) { return fn() },
    }
    const cfg = { memoryBudgetTokens: 400, autoIngest: true }
    const deps = {
      store: { stats: () => ({ total: 2, active: 2, byType: { profile: 2 } }), list: () => [{ type: 'profile' }, { type: 'profile' }] },
      ocr: { isAvailable: () => false },
      dataDir: dir,
      getConfig: () => cfg,
      applyPatch: (patch) => Object.assign(cfg, patch),
      llmQueue: [],
      getLlmActive: () => 0,
      getLastConsolidation: () => null,
      actions: { consolidate: () => ({ ok: true }) },
    }
    const dispose = registerPanel(ctx, deps)
    assert.ok(route && route.kind === 'prefix')
    assert.equal(route.path, PANEL_ROUTE)
    assert.ok(PANEL_FIELDS.length >= 15)

    const call = async (method, suffix, body) => {
      let status = 0
      let text = ''
      const req = { method, url: PANEL_ROUTE + suffix, headers: { 'x-companion-panel': 'local' }, socket: { remoteAddress: '127.0.0.1' } }
      // 真实 HTTP 请求先发 data 再发 end；旧桩只发 end，等于永远提交空 body。
      req.on = (event, fn) => {
        if (event === 'data' && body !== undefined) fn(Buffer.from(JSON.stringify(body)))
        if (event === 'end') fn()
      }
      const res = { setHeader() {}, end: (value) => { text = value } }
      await route.handler(req, res)
      return JSON.parse(text)
    }
    const state = await call('GET', '/state')
    assert.equal(state.ok, true)
    assert.equal(state.value.config.memoryBudgetTokens, 400)
    assert.equal(state.value.stats.active, 2)

    const patched = await call('POST', '/patch', { patch: { memoryBudgetTokens: 360 } })
    assert.equal(patched.ok, true)
    assert.equal(cfg.memoryBudgetTokens, 360)
    assert.equal(readPanelFile(dir).data.memoryBudgetTokens, 360)
    dispose()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('panel: 已移除整理器分组（可选外部 sidecar，默认关闭、从未启用）', () => {
  // 整理器依赖外部 flm.exe sidecar（qwen3.5:0.8b，端口 8283），默认关闭且需要本机特定安装，
  // 属于空架子，已从面板移除；launcher 接入也一并删除。
  assert.equal(PANEL_FIELDS.filter((f) => f.section === 'organizer').length, 0, '不应再有 organizer 分组字段')
  assert.equal(SECTION_LABELS.organizer, undefined, '不应再有整理器分组标签')
  assert.equal(PANEL_FIELDS.filter((f) => f.key.startsWith('organizer')).length, 0, '不应再有 organizer 开头的字段')
})

test('panel: 已移除 LLM 抽取（抽取只用规则，不依赖大模型）', () => {
  const llmKeys = PANEL_FIELDS.filter((field) => field.key === 'extractor' || field.key.startsWith('llmExtract')).map((field) => field.key)
  assert.deepEqual(llmKeys, [], '不应再有 LLM 抽取相关字段，实际: ' + llmKeys.join(', '))
})

test('panel: 视觉与工具分组（OCR 已移除，只剩视觉与工具策略）', () => {
  assert.equal(SECTION_LABELS.extraction.zh, '检索')
  assert.equal(SECTION_LABELS.misc.zh, '视觉与工具')
  assert.deepEqual(PANEL_FIELDS.filter((f) => f.section === 'misc').map((f) => f.key), ['visionMode', 'toolPolicy', 'companionTools'], '视觉与工具分组字段固定')
  assert.equal(PANEL_FIELDS.filter((f) => f.section === 'image' || f.section === 'tools').length, 0, '不应再有独立的 image / tools 分组')
})

/* ---------------------------------------------------- v3.17 健康度诊断 -- */
// 面板要能看见「重启跳过了几行 / 多少条 active 没向量 / 索引有多少行」，
// 否则这两个缺陷（坏行被静默吞掉、检索退化成纯词面）在界面上完全不可见。

test('panel: stats 透出 skippedLines / noVector / lineCount（缺省补 0）', async () => {
  const { panelState } = await import('../src/panel.js')
  const dir = await tmp()
  try {
    const deps = (stats) => ({
      store: { stats: () => stats, list: () => [] },
      dataDir: dir,
      getConfig: () => ({ memoryBudgetTokens: 400 }),
      applyPatch: () => {},
      actions: {},
      getLastConsolidation: () => null,
    })

    const full = panelState(deps({ total: 5, active: 5, byType: { profile: 5 }, skippedLines: 3, noVector: 2, lineCount: 1200 }))
    assert.equal(full.stats.skippedLines, 3, '启动跳过的坏行数应原样透出')
    assert.equal(full.stats.noVector, 2, '缺向量的条数应原样透出')
    assert.equal(full.stats.lineCount, 1200, 'items.jsonl 行数应原样透出')

    // 老 store 实现不返回这三个字段时补 0：前端永远拿到数字，不会渲染 undefined。
    const legacy = panelState(deps({ total: 1, active: 1, byType: {} }))
    assert.equal(legacy.stats.skippedLines, 0, '缺字段时补 0')
    assert.equal(legacy.stats.noVector, 0)
    assert.equal(legacy.stats.lineCount, 0)

    const junk = panelState(deps({ total: 1, active: 1, byType: {}, skippedLines: '3', noVector: null, lineCount: NaN }))
    assert.equal(junk.stats.skippedLines, 3, '字符串也要转成数字')
    assert.equal(junk.stats.noVector, 0, 'null 视为 0')
    assert.equal(junk.stats.lineCount, 0, 'NaN 视为 0')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('panel: 状态页仅在跳过行/缺向量非零时显示告警（零值不占地方）', async () => {
  const { readFileSync } = await import('node:fs')
  const vmModule = await import('node:vm')
  const vm = vmModule.default || vmModule
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

  /** 迷你 React：只实现面板用到的 5 个 API（渲染时按组件重置 hook 游标）。 */
  const load = (state) => {
    const slots = []
    const effects = []
    const hooks = { states: [], memos: [], refs: [], cursor: 0 }
    let exportsRef = null
    const React = {
      createElement(type, props, ...children) {
        const merged = { ...(props || {}) }
        if (children.length) merged.children = children.length === 1 ? children[0] : children
        return { type, props: merged }
      },
      useState(initial) {
        const index = hooks.cursor++
        if (!(index in hooks.states)) hooks.states[index] = typeof initial === 'function' ? initial() : initial
        return [hooks.states[index], (next) => { hooks.states[index] = next }]
      },
      useEffect(fn) { effects.push(fn) },
      useMemo(fn) {
        const index = hooks.cursor++
        if (!(index in hooks.memos)) hooks.memos[index] = fn()
        return hooks.memos[index]
      },
      useRef(initial) {
        const index = hooks.cursor++
        if (!(index in hooks.refs)) hooks.refs[index] = { current: initial }
        return hooks.refs[index]
      },
    }
    const sandbox = {
      console,
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout,
      fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, value: state }) }),
    }
    sandbox.window = {
      __ModuleLoader__: {
        load(definition) {
          exportsRef = definition.factory((id) => {
            if (id === 'react') return React
            throw new Error('unexpected require: ' + id)
          })
        },
      },
      history: { back() {} },
    }
    vm.createContext(sandbox)
    vm.runInContext(source, sandbox, { filename: 'client.js' })
    const ctx = {
      slots: {
        register(definition, component) { slots.push({ ...definition, component }); return () => {} },
        inject(_name, cb) { return cb() },
      },
      effect(fn) { try { fn() } catch (ignored) { /* 忽略 */ } return () => {} },
      layout: { selectPanel() {} },
    }
    exportsRef.apply(ctx)
    return { slots, exports: exportsRef, ui: exportsRef.__ui, effects, hooks, ctx }
  }

  /** 渲染成扁平文本，同时收集所有 data-testid。 */
  const flat = (node, hooks, out, ids) => {
    if (node === null || node === undefined || node === false) return
    if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return }
    if (Array.isArray(node)) { for (const child of node) flat(child, hooks, out, ids); return }
    if (typeof node === 'object' && typeof node.type === 'function') {
      hooks.cursor = 0
      flat(node.type(node.props), hooks, out, ids)
      return
    }
    if (node && node.props) {
      if (node.props['data-testid']) ids.push(String(node.props['data-testid']))
      flat(node.props.children, hooks, out, ids)
    }
  }

  const mount = async (loaded) => {
    const panel = loaded.slots.find((slot) => slot.name === 'main')
    const out = []
    const ids = []
    for (let round = 0; round < 8; round += 1) {
      out.length = 0
      ids.length = 0
      flat(panel.component({ ctx: loaded.ctx }), loaded.hooks, out, ids)
      for (const fn of loaded.effects.splice(0)) { try { fn() } catch (ignored) { /* 忽略 */ } }
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.ok(out.length > 0, '面板应渲染出内容')
    return { text: out.join('\n'), ids }
  }

  const BASE = {
    version: '1.0.0',
    config: { memoryBudgetTokens: 400 },
    fields: [],
    sections: {},
    stats: { total: 5, active: 5, byType: { profile: 5 } },
    dataDir: 'C:\\data',
    files: { itemsBytes: 2048 },
    memories: [],
    retrieval: null,
    lastConsolidation: null,
    actions: [],
    logTail: [],
  }

  // 非零：两行告警 + 运行数据里的「索引行数」
  const bad = load({ ...BASE, stats: { ...BASE.stats, skippedLines: 3, noVector: 2, lineCount: 1200 } })
  const badView = await mount(bad)
  assert.ok(badView.ids.includes('cmp-status'), '应渲染状态页')
  assert.ok(badView.ids.includes('cmp-stats'), '原 4 张统计卡保留 cmp-stats')
  assert.ok(badView.ids.includes('cmp-diag'), 'skippedLines>0 或 noVector>0 时应出现诊断块 cmp-diag')
  assert.ok(badView.text.includes('启动时跳过了 3 行'), '应说明跳过的坏行数')
  assert.ok(badView.text.includes('2 条活跃记忆还没有向量'), '应说明缺向量的条数')
  assert.ok(badView.text.includes('重建向量索引'), '应给出补救入口（操作页的动词）')
  assert.ok(badView.text.includes('索引行数') && badView.text.includes('1200 行'), '运行数据应显示索引行数')
  assert.ok(!badView.text.includes('undefined'), '不允许渲染 undefined')
  assert.ok(!badView.text.includes('NaN'), '不允许渲染 NaN')

  // 零值：不占地方
  const clean = load({ ...BASE, stats: { ...BASE.stats, skippedLines: 0, noVector: 0, lineCount: 0 } })
  const cleanView = await mount(clean)
  assert.ok(!cleanView.ids.includes('cmp-diag'), '零值不应出现诊断块')
  assert.ok(!cleanView.text.includes('启动时跳过'), '零值不应出现坏行告警')
  assert.ok(!cleanView.text.includes('还没有向量'), '零值不应出现缺向量告警')
  assert.ok(!cleanView.text.includes('索引行数'), 'lineCount 为 0 时不显示该行')
  assert.ok(!cleanView.text.includes('undefined'), '零值也不允许 undefined/NaN')

  // 纯函数面：告警只为非零项生成，缺字段不炸
  assert.deepEqual(Array.from(bad.ui.diagAlerts()), [], '没有 stats 时不产生告警')
  assert.deepEqual(Array.from(bad.ui.diagAlerts({})), [], '空对象不产生告警')
  assert.deepEqual(Array.from(bad.ui.diagAlerts({ skippedLines: 0, noVector: 0 })), [], '零值不产生告警')
  const alerts = Array.from(bad.ui.diagAlerts({ skippedLines: 1, noVector: 4 }))
  assert.equal(alerts.length, 2, '两项异常都应生成告警')
  assert.ok(alerts[0].text.includes('1'), '坏行数写进文案')
  assert.ok(alerts[1].text.includes('4'), '缺向量数写进文案')
})

