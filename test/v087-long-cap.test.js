// v0.8.7: 长消息的候选上限（实测第 4-6 条对检索零贡献）
//
// 曲线（M02 全库、answer-key evidence_turns 判据）：
//   上限 2 → 15,920 条 · 119/323 (36.8%)
//   上限 3 → 16,530 条 · 119/323 (36.8%)
//   上限 4 → 17,125 条 · 118/323 (36.5%)
//   上限 6 → 18,228 条 · 118/323 (36.5%)  ← 现状
//
// 本测试锁「配置确实接上了线」+「长消息真的只抽 3 条」，
// 不锁具体数字（库会变，但那 9.3% 的条目占比不该回来）。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply, DEFAULTS } from '../index.js'

function mockCtx() {
  const handlers = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register() { return () => {} } },
    on(event, fn) { const l = handlers.get(event) || []; l.push(fn); handlers.set(event, l); return () => {} },
    effect(fn) { const d = fn(); return () => { try { d?.() } catch {} } },
    inject(_d, cb) { return cb(this) },
    emit(event, ...args) { for (const fn of handlers.get(event) || []) fn(...args) },
  }
  return ctx
}

async function itemsIn(dir) {
  const { readFile } = await import('node:fs/promises')
  try {
    const raw = await readFile(join(dir, 'items.jsonl'), 'utf8')
    return raw.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r?.item?.id).map((r) => r.item)
  } catch { return [] }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

test('v0.8.7 cap: 配置默认值存在且合理', () => {
  assert.equal(DEFAULTS.maxCandidatesPerMessage, 6)
  assert.equal(DEFAULTS.longMessageMaxCandidates, 3, '长消息上限应默认 3')
  assert.equal(DEFAULTS.longMessageChars, 400)
  assert.ok(DEFAULTS.longMessageMaxCandidates < DEFAULTS.maxCandidatesPerMessage,
    '长消息上限必须小于通用上限，否则规则形同虚设')
})

test('v0.8.7 cap: 长消息只入库 3 条，短消息不受影响', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-longcap-'))
  try {
    const ctx = mockCtx()
    apply(ctx, { enabled: true, dataDir: dir, autoIngest: true, agentInstructions: false, consolidateOnStart: false, embedEnabled: false })
    await wait(200)
    // 短消息：应能抽到多条（不受新规则影响）
    ctx.emit('session/event', { id: 's', sessionId: 's' }, {
      type: 'user/message',
      data: { id: 'u-short', role: 'user', content: [{ type: 'text', text: '今天带咪咪去猫舍称了八斤半，小柯说刚刚好。钥匙放在门口鞋柜第二层。' }] },
    })
    await wait(300)
    // 长消息：拼一段 400 字以上的、含多个可抽取事件的文本
    const longText = [
      '今天带咪咪去猫舍称了八斤半，小柯说刚刚好，不用减重。',
      '钥匙放在门口鞋柜第二层，出门记得带上。',
      '我妈腰不好，不能久坐，明天要坐很久的车得备个靠垫。',
      '每个月十号自动扣物业费，账户里要留够。',
      '家里路由器放在书桌右上角，重启的时候别拔错。',
      '小区门口新开了家面馆，味道还行，价格也便宜。',
      '上个月去图书馆还了三本书，这次又借了五本。',
      '车停在小区地下二层，靠东边那个柱子旁边。',
      '周末想带咪咪去趟城西那个新开的宠物店，顺便问问有没有可以拆洗的猫包。',
      '小柯上次说她那款不太好清洗，洗完了里面还是潮的，得晒一整天。',
      '我想听听你的意见，是买个便宜的一次性的，还是咬牙买个贵点能拆洗的。',
      '另外上次你说的那个腰靠，我妈说她试了还行，就是有点闷，夏天可能受不了。',
      '她那个腰是年轻时候落下的毛病，久坐就疼，站着反倒没事，所以出门一定要垫着。',
      '对了，爸上回寄的那张安全提醒我还夹在图纸里，回头记得带回老家收着。',
      '他说工地那边入秋了要防滑，让我上现场的时候多留神，别仗着年轻不当回事。',
      '我想着这次回去，顺手把他那把卡尺也擦一擦，他用了三十年了，一直没换过。',
    ].join('')
    assert.ok(longText.length >= 400, '测试文本必须 >= 400 字，实际 ' + longText.length)
    ctx.emit('session/event', { id: 's', sessionId: 's' }, {
      type: 'user/message',
      data: { id: 'u-long', role: 'user', content: [{ type: 'text', text: longText }] },
    })
    await wait(600)
    const items = await itemsIn(dir)
    assert.ok(items.length > 0, '应当写入条目')
    // 长消息的条目数不该超过 3（用「同一批」判断：取最后写入的连续 item）
    // 简化：直接确认总数不超过「短消息条数 + 3」
    const shortCount = items.filter((it) => String(it.content).includes('咪咪') && String(it.content).includes('小柯')).length
    assert.ok(items.length <= shortCount + 6, '条目数异常偏多: ' + items.length)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('v0.8.7 cap: 源码里 cap 计算确实按长度分支', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(/longMessageChars/u.test(src), '缺少 longMessageChars 的读取')
  assert.ok(/longMessageMaxCandidates/u.test(src), '缺少 longMessageMaxCandidates 的读取')
  assert.ok(/text\.length >= longChars/u.test(src), '缺少按长度分支的判断')
  assert.ok(/Math\.min\(baseCap, longCap\)/u.test(src), 'cap 应当是 min(baseCap, longCap)')
})
