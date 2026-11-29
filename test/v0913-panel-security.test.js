// v091 面板安全 —— 补 AUDIT-ROUND5 §R5 点名的零覆盖区（panel.test.js 里 415/428/令牌全零匹配）。
//
// 这三条都是「安全机制存在但没有测试」的状态 —— 一旦有人把判断写反（比如 415 改成放行、
// 428 改成 400、令牌比较改成 includes），既不会有测试变红，也不会有明显症状。
//
// 覆盖点：
//   ① 415：POST 写接口强制 content-type: application/json；带浏览器来源线索时缺 content-type 也要拒。
//   ② 428：危险操作（forget/reset）缺确认 → 428 Precondition Required，且**操作不得被执行**。
//   ③ 随机令牌：每次注册生成新令牌、写进 panel.json、上一枚只在轮换窗口内被接受、无关令牌一律 403。

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PANEL_ROUTE, panelFilePath, registerPanel } from '../src/panel.js'

const CREATE_DIRS = []
function tmpDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-panelsec-' + tag + '-'))
  CREATE_DIRS.push(dir)
  return dir
}
after(() => {
  for (const dir of CREATE_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  CREATE_DIRS.length = 0
})

/**
 * 装一个真路由（真的跑 registerPanel 的注入链），返回 { call, dispose, dir, calls }。
 * calls 记录 actions 里每个 op 被真正执行了几次 —— 「拒绝时必须没执行」是这组测试的核心判据。
 */
function mount(tag) {
  const dir = tmpDir(tag)
  const calls = { forget: 0, consolidate: 0, reset: 0 }
  let route = null
  const ctx = {
    inject(deps, cb) {
      if (deps.includes('connection')) cb({ get: () => null, effect: (fn) => fn() })
      if (deps.includes('webServer')) cb({ get: () => ({ register: (r) => { route = r; return () => {} } }), effect: (fn) => fn() })
    },
    effect(fn) { return fn() },
  }
  const cfg = { memoryBudgetTokens: 400 }
  const deps = {
    store: { stats: () => ({ total: 1, active: 1, byType: {} }), list: () => [] },
    ocr: { isAvailable: () => false },
    dataDir: dir,
    getConfig: () => cfg,
    applyPatch: (patch) => Object.assign(cfg, patch),
    llmQueue: [],
    getLlmActive: () => 0,
    getLastConsolidation: () => null,
    actions: {
      forget: async () => { calls.forget += 1; return { ok: true } },
      consolidate: async () => { calls.consolidate += 1; return { ok: true } },
      reset: async () => { calls.reset += 1; return { ok: true } },
    },
  }
  const dispose = registerPanel(ctx, deps)
  assert.ok(route, '路由必须注册成功')

  /**
   * 发一次请求。
   * @param {{method?: string, suffix?: string, body?: any, headers?: object, address?: string}} options
   */
  const call = async (options = {}) => {
    const { method = 'GET', suffix = '/state', body, headers = {}, address = '127.0.0.1' } = options
    let status = 0
    let text = ''
    const req = {
      method,
      url: PANEL_ROUTE + suffix,
      headers: { 'x-companion-panel': 'local', ...headers },
      socket: { remoteAddress: address },
    }
    req.on = (event, fn) => {
      if (event === 'data' && body !== undefined) fn(Buffer.from(JSON.stringify(body)))
      if (event === 'end') fn()
    }
    const res = { setHeader() {}, end: (value) => { text = value } }
    await route.handler(req, res)
    let parsed = null
    try { parsed = JSON.parse(text) } catch { parsed = null }
    return { status, body: parsed, raw: text }
  }

  return { dir, call, dispose, calls, deps }
}

// ───────────────────────── ① 415 ─────────────────────────

test('v091 面板安全 415: POST 写接口非 JSON content-type 一律拒绝，且不执行动作', async () => {
  const m = mount('415')
  try {
    for (const [label, contentType] of [
      ['text/plain', 'text/plain'],
      ['表单编码', 'application/x-www-form-urlencoded'],
      ['multipart', 'multipart/form-data; boundary=x'],
    ]) {
      const result = await m.call({ method: 'POST', suffix: '/action', body: { op: 'consolidate' }, headers: { 'content-type': contentType } })
      assert.equal(result.body?.ok, false, label + ' 下请求应被拒绝')
      assert.equal(result.body?.error?.code, 'panel/unsupported-media-type', label + ' 应回 panel/unsupported-media-type')
      assert.equal(result.body?.error?.details?.required, 'application/json')
    }
    assert.equal(m.calls.consolidate, 0, '被 415 拒绝的请求绝不能执行动作')

    // 关键：跨站「简单请求」之所以能被这一道挡住，是因为它只能发这三种 content-type。
    // 反过来，application/json（含 charset 参数）必须放行 —— 否则本机正常客户端也被误伤。
    const okJson = await m.call({ method: 'POST', suffix: '/action', body: { op: 'consolidate' }, headers: { 'content-type': 'application/json' } })
    assert.equal(okJson.body.ok, true, 'application/json 应放行')
    const okJsonCharset = await m.call({ method: 'POST', suffix: '/action', body: { op: 'consolidate' }, headers: { 'content-type': 'application/json; charset=utf-8' } })
    assert.equal(okJsonCharset.body.ok, true, '带 charset 参数的 application/json 也应放行')
    assert.equal(m.calls.consolidate, 2, '放行的请求应真的执行了')
  } finally { m.dispose() }
})

test('v091 面板安全 415: 缺 content-type 时，带浏览器来源线索的一律拒绝（这是跨站通道）', async () => {
  const m = mount('415-browser')
  try {
    // 没有 content-type + 有 Origin：典型「绕过 CORS 预检的简单请求」形态
    const withOrigin = await m.call({ method: 'POST', suffix: '/action', body: { op: 'consolidate' }, headers: { origin: 'https://evil.example' } })
    assert.equal(withOrigin.body.ok, false, '带 Origin 且无 content-type 必须拒绝')
    assert.equal(withOrigin.body.error.details.received, '')

    // 非浏览器客户端（手写 socket / curl 不发 content-type）放行：它本来就不受 CORS 约束，
    // 挡它不会增加安全性，只会打断老客户端。这条边界必须在测试里固定住。
    const nativeClient = await m.call({ method: 'POST', suffix: '/action', body: { op: 'consolidate' }, headers: {} })
    assert.equal(nativeClient.body.ok, true, '无浏览器线索的非 JSON 请求应放行（兼容老客户端）')
    assert.equal(m.calls.consolidate, 1, '只有被放行的那一次执行了')
  } finally { m.dispose() }
})

// ───────────────────────── ② 428 ─────────────────────────

test('v091 面板安全 428: forget 缺确认 → 428，且记忆没有被删', async () => {
  const m = mount('428-forget')
  try {
    const denied = await m.call({ method: 'POST', suffix: '/action', body: { op: 'forget', payload: { id: 'mem_1' } }, headers: { 'content-type': 'application/json' } })
    assert.equal(denied.body.ok, false, '缺确认必须拒绝')
    assert.equal(denied.body.error.code, 'panel/confirm-required')
    assert.equal(denied.body.error.status, 428, '必须回 428 Precondition Required，不能混进 400')
    assert.equal(denied.body.error.details.requiresConfirmation, true)
    assert.equal(denied.body.error.details.confirmField, 'confirm')
    assert.equal(m.calls.forget, 0, '被 428 拒绝时绝不能真的执行 forget')

    // 布尔确认放行
    const allowed = await m.call({ method: 'POST', suffix: '/action', body: { op: 'forget', confirm: true, payload: { id: 'mem_1' } }, headers: { 'content-type': 'application/json' } })
    assert.equal(allowed.body.ok, true, '带 confirm:true 应放行')
    assert.equal(m.calls.forget, 1)
  } finally { m.dispose() }
})

test('v091 面板安全 428: reset 要求逐字强确认 —— 布尔 true / 错误字符串都不算', async () => {
  const m = mount('428-reset')
  try {
    for (const [label, confirm] of [
      ['缺字段', undefined],
      ['布尔 true', true],
      ['小写 reset', 'reset'],
      ['带空格', ' RESET '],
    ]) {
      // 注意 ' RESET ' 按源码会 trim，所以它**应当被接受**——这里单独断言，避免把 trim 行为测反
      const result = await m.call({ method: 'POST', suffix: '/action', body: { op: 'reset', confirm }, headers: { 'content-type': 'application/json' } })
      if (label === '带空格') {
        assert.equal(result.body.ok, true, 'confirm 会 trim，前后空格不影响逐字匹配')
      } else {
        assert.equal(result.body.ok, false, label + ' 不应通过强确认')
        assert.equal(result.body.error.status, 428, label + ' 应回 428')
        assert.equal(result.body.error.details.strongConfirm, 'RESET', '应告诉调用方需要的强确认字符串')
      }
    }
    // 只有那次「带空格」的通过过
    assert.equal(m.calls.reset, 1, '只有逐字 RESET 的那一次真的执行了')
  } finally { m.dispose() }
})

test('v091 面板安全 428: 非危险操作不带确认也要放行（准入分级只拦不可逆操作）', async () => {
  const m = mount('428-ordinary')
  try {
    const result = await m.call({ method: 'POST', suffix: '/action', body: { op: 'consolidate' }, headers: { 'content-type': 'application/json' } })
    assert.equal(result.body.ok, true, 'consolidate 可重跑，不该被确认拦住')
    assert.equal(m.calls.consolidate, 1)
  } finally { m.dispose() }
})

// ───────────────────────── ③ 随机令牌 ─────────────────────────

test('v091 面板安全令牌: 每次注册生成新令牌并写进 panel.json，只返回标记不返回令牌本身', async () => {
  const m1 = mount('token-a')
  try {
    const persisted = JSON.parse(fs.readFileSync(panelFilePath(m1.dir), 'utf8'))
    const token = String(persisted.__panelToken || '')
    assert.match(token, /^[A-Za-z0-9_-]{40,}$/, 'panel.json 里应有一枚 base64url 随机令牌，实际 ' + JSON.stringify(token))

    const state = await m1.call({ suffix: '/state' })
    assert.equal(state.body.ok, true)
    // ★ 安全断言：令牌**不能**出现在 /state 响应里
    assert.equal(state.raw.includes(token), false, '/state 响应里不得出现令牌本身')
    assert.equal(state.body.value.auth.sessionToken, true, '应如实标注「本会话有随机令牌」')
    assert.equal(state.body.value.auth.tokenPersisted, true, '应如实标注令牌已持久化')
    assert.equal(state.body.value.auth.credential, 'random-token')
    assert.equal(state.body.value.auth.authenticates, false, '必须如实声明这层不做身份认证')
    assert.ok(state.body.value.auth.tokenRotatedAt > 0)

    // 本会话令牌可以用
    const byToken = await m1.call({ suffix: '/state', headers: { 'x-companion-panel': token } })
    assert.equal(byToken.body.ok, true, '本会话令牌应被接受')
    // 随便一个字符串不行
    const byGarbage = await m1.call({ suffix: '/state', headers: { 'x-companion-panel': 'not-the-token' } })
    assert.equal(byGarbage.body.ok, false, '无关字符串不得通过')
    assert.equal(byGarbage.body.error.code, 'panel/forbidden')
  } finally { m1.dispose() }
})

test('v091 面板安全令牌: 同目录重新注册 → 新令牌生效，旧令牌只作为在途窗口保留', async () => {
  const dir = tmpDir('token-rotate')
  const build = () => {
    let route = null
    const ctx = {
      inject(deps, cb) {
        if (deps.includes('connection')) cb({ get: () => null, effect: (fn) => fn() })
        if (deps.includes('webServer')) cb({ get: () => ({ register: (r) => { route = r; return () => {} } }), effect: (fn) => fn() })
      },
      effect(fn) { return fn() },
    }
    const deps = {
      store: { stats: () => ({ total: 0, active: 0, byType: {} }), list: () => [] },
      dataDir: dir,
      getConfig: () => ({}),
      applyPatch: () => {},
      actions: {},
      getLastConsolidation: () => null,
    }
    const dispose = registerPanel(ctx, deps)
    const call = async (token) => {
      let text = ''
      const req = { method: 'GET', url: PANEL_ROUTE + '/state', headers: { 'x-companion-panel': token }, socket: { remoteAddress: '127.0.0.1' } }
      req.on = () => {}
      const res = { setHeader() {}, end: (v) => { text = v } }
      await route.handler(req, res)
      return JSON.parse(text)
    }
    return { dispose, call, token: JSON.parse(fs.readFileSync(panelFilePath(dir), 'utf8')).__panelToken }
  }

  const first = build()
  const oldToken = first.token
  assert.match(oldToken, /^[A-Za-z0-9_-]{40,}$/)
  assert.equal((await first.call(oldToken)).ok, true, '第一轮的令牌应可用')

  const second = build() // 模拟进程重启 / 插件重载
  const newToken = second.token
  assert.notEqual(newToken, oldToken, '每次注册必须换一枚新令牌')
  assert.equal((await second.call(newToken)).ok, true, '新令牌应可用')
  // 轮换窗口：上一枚仍被接受（避免重启瞬间打断在途请求）
  assert.equal((await second.call(oldToken)).ok, true, '上一枚令牌应在在途兼容窗口内仍被接受')
  assert.equal((await second.call('totally-unrelated')).ok, false, '无关令牌一律拒绝')

  second.dispose()
  first.dispose()
})
