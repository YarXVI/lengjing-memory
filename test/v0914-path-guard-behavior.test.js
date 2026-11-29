// v091 路径守卫的行为断言 —— 替换 test/v091-path-guard.test.js 里那两条**源码 grep**。
//
// 为什么原来的写法是假断言（AUDIT-ROUND5 §R5 点名的「断言弱化」）：
//   assert.ok(indexSource.includes('validateConfigPath'))
// 断的是「实现里出现过这个名字」，不是「非法路径真的被挡住了」。有人把校验挪到别处、
// 或者调用了却忽略返回值（\`validateConfigPath(k, v) // 结果丢了\`），这条测试照样绿，
// 而漏洞照样在 —— 面板是 HTTP 接口，任何人 POST 一次就能把 dataDir 指到 System32。
//
// 这里的做法：**真的挂载插件，真的从 webServer 路由发 POST /patch**，然后断言
//   ① panel.json 里的非法值得不到保存（回滚了）；
//   ② 后续 /state 读到的 cfg 仍是旧值（没有被静默写进内存）；
//   ③ 同样的合法值能正常保存（否则「拒绝」可能只是因为整条链路坏了）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { cleanupDir } from './test-helpers.mjs'

const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms))
const WINDOWS_DIR = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'

/** 挂一个最小的宿主 ctx：能注册路由、能 emit 事件。 */
function mountHost() {
  const routes = []
  const handlers = new Map()
  const ctx = {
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
  // webServer 的两种注入：panel 走 ctx.inject(['webServer'], scoped => scoped.get('webServer'))
  ctx.get = (name) => {
    if (name === 'webServer') return { register: (route) => { routes.push(route); return () => {} } }
    return null
  }
  return { ctx, routes }
}

/** 按面板协议发一次请求（与 src/panel.js 的 registerPanel 契约一致）。 */
async function panelCall(route, { method = 'GET', suffix = '/state', body } = {}) {
  let text = ''
  const req = {
    method,
    url: route.path + suffix,
    headers: { 'x-companion-panel': 'local', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
  }
  req.on = (event, fn) => {
    if (event === 'data' && body !== undefined) fn(Buffer.from(JSON.stringify(body)))
    if (event === 'end') fn()
  }
  const res = { setHeader() {}, end: (value) => { text = value } }
  await route.handler(req, res)
  return JSON.parse(text)
}

test('v0.9.1 路径校验（行为）: 面板 POST 非法 dataDir 必须被拒绝、回滚，不留到磁盘也不进内存', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-pathguard-'))
  try {
    const { ctx, routes } = mountHost()
    apply(ctx, { dataDir: dir, autoIngest: false, agentInstructions: false, profileAutoGenerate: false })
    await wait(200)
    const route = routes.find((r) => r.path && r.path.includes('panel'))
    assert.ok(route, '插件必须注册面板路由（否则这组测试无能为力）')

    const before = await panelCall(route, { suffix: '/state' })
    assert.equal(before.ok, true, '前置条件：/state 应可用')

    // ① 系统目录：实测曾是 accepted，重启后真的往 System32 写 items.jsonl
    const denied = await panelCall(route, { method: 'POST', suffix: '/patch', body: { patch: { dataDir: WINDOWS_DIR + '\\System32' } } })
    assert.equal(denied.ok, false, '非法 dataDir 必须被拒绝（不是「先保存再报错」）')
    assert.ok(denied.error && denied.error.message, '拒绝时必须给出原因')
    assert.match(String(denied.error.message), /系统目录|拒绝/, '错误信息应说明是路径校验拦截')

    // ② 回滚：panel.json 里不能留下非法值。
    // 注意回滚的语义是「写回 cfg 的当前值」，不是「删掉这个键」—— 后者会让重启后回落到
    // 另一个默认目录，等于换了个库。这里断言「等于旧值」才是正确契约。
    const rawPanel = JSON.parse(await readFile(join(dir, 'panel.json'), 'utf8'))
    assert.notEqual(rawPanel.dataDir, WINDOWS_DIR + '\System32', '非法 dataDir 不得落进 panel.json')
    assert.equal(rawPanel.dataDir, dir, 'panel.json 应回滚成 cfg 的旧值')

    // ③ 内存 cfg 也不能被改：再读一次 /state，仍然是原值
    const after = await panelCall(route, { suffix: '/state' })
    assert.equal(after.ok, true)
    assert.notEqual(after.value.config.dataDir, WINDOWS_DIR + '\\System32', '非法值不得进入运行期配置')

    // ④ 对照：UNC 路径同样被拒（另一条独立规则，避免只测了一条分支）
    const unc = await panelCall(route, { method: 'POST', suffix: '/patch', body: { patch: { dataDir: '\\\\attacker\\share\\x' } } })
    assert.equal(unc.ok, false, 'UNC 路径必须被拒绝')

    // ⑤ 正例：合法目录必须能保存 —— 否则上面的「拒绝」可能只是因为整条链路坏了
    const target = join(dir, 'another-data-dir')
    const allowed = await panelCall(route, { method: 'POST', suffix: '/patch', body: { patch: { dataDir: target } } })
    assert.equal(allowed.ok, true, '合法路径应被接受，实际：' + JSON.stringify(allowed.error || null))
    const saved = JSON.parse(await readFile(join(dir, 'panel.json'), 'utf8'))
    assert.equal(saved.dataDir, target, '合法值应真的落盘')
  } finally {
    await cleanupDir(dir)
  }
})
