// v0.9.3 增量修订的真行为测试 —— 起假网关，看它实际收到什么 prompt。
// 上面那组是结构性守卫（读源码）；这条走真实调用链。

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { sharedStore, closeSharedStores } from '../src/store.js'

// 必须用 sharedStore —— 插件通过 sharedStore 拿实例，手工 new MemoryStore 会是**另一个**对象，
// 写进去的条目插件根本看不到（造数据时踩的第二个坑）。
import { cleanupDir } from './test-helpers.mjs'

const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms))
const NL = String.fromCharCode(10)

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

async function startGateway(replies, seen) {
  let n = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}')
        seen.push(String((((parsed.messages || [])[0] || {}).content) || ''))
      } catch {}
      const reply = replies[Math.min(n, replies.length - 1)]
      n += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((r) => server.close(r)) }
}

const FIRST = '职业：蛋糕店学徒' + NL + '居住：独居'
const SECOND = '职业：蛋糕店学徒；现职街道办' + NL + '居住：独居'

test('v0.9.6 从零重写: 第二次刷新重写全库，且不得回喂上一版画像', async () => {
  const seen = []
  const gw = await startGateway([FIRST, SECOND], seen)
  const dir = await mkdtemp(join(tmpdir(), 'cm-profrev-'))
  try {
    const store = sharedStore({ dir })
    await store.init()
    // 内容必须**实质不同**：只差一个序号会被 consolidate 按 factKey 合并成 1 条
    // （这是既有正确行为，不是 bug；但会让 realCount 涨不上去，刷新不触发）。
    const early = [
      '我住在苏州工业园区。',
      '我养了只橘猫叫咪咪。',
      '我在蛋糕店当过学徒。',
      '姥姥耳背需要凑近说话。',
      '我不吃香菜，特别爱吃辣。',
    ]
    for (const text of early) store.add({ type: 'profile', content: text })

    const cfgBase = {
      dataDir: dir, autoIngest: false, agentInstructions: false,
      profileAutoGenerate: true, profileAutoMinItems: 3, profileAutoRefreshDelta: 3,
      profileGatewayBaseUrl: gw.url, profileTimeoutMs: 15000,
    }
    apply(mockCtx(), cfgBase)
    await wait(2000)
    assert.ok(seen.length >= 1, '首次应调用网关')
    const firstPrompt = seen[0]
    assert.ok(firstPrompt.includes('整理成【结构化用户画像】'), '首次应走「从零整理」prompt')
    assert.ok(!firstPrompt.includes('【已有画像】'), '首次没有基线，不应出现【已有画像】段')

    // 加 4 条新条目触发刷新
    const s2 = sharedStore({ dir })
    await s2.init()
    // 内容必须各不相同 —— 完全相同的句子会被去重合并，realCount 涨不上去，
    // 刷新就不会触发（这不是代码 bug，是造数据时踩的坑）。
    const fresh = [
      '新增一：我换到街道办上班了。',
      '新增二：办公室在六楼没有电梯。',
      '新增三：同事张姐爱喝茉莉花茶。',
      '新增四：我养了只橘猫叫咪咪。',
    ]
    for (const text of fresh) s2.add({ type: 'profile', content: text })

    apply(mockCtx(), cfgBase)
    await wait(2000)
    assert.ok(seen.length >= 2, '涨够 delta 应触发刷新，实际调用 ' + seen.length + ' 次')
    const second = seen[seen.length - 1]

    // ★ v0.9.6：刷新走的是「从零重写」，不是修订
    assert.ok(second.includes('整理成【结构化用户画像】'), '刷新应走原始整理 prompt')
    assert.ok(!second.includes('【已有画像】'), '从零重写不应有【已有画像】段')
    // ★ 上一版产出不得作为材料回喂
    for (const line of FIRST.split(NL)) {
      assert.ok(!second.includes(line), '上一版画像不得出现在资源材料里：' + line)
    }
    // ★ 从零重写要喂全库（早期 + 新增都在）
    assert.ok(second.includes('我换到街道办上班了'), '新增条目必须在材料里')
    assert.ok(second.includes('我住在苏州'), '从零重写要喂全库，早期条目也应在材料里')
  } finally {
    closeSharedStores()
    await gw.close()
    await cleanupDir(dir)
  }
})
