// v0.9.2 画像刷新链路的四个周边缺陷 —— 全链路检查时发现，均与「定期刷新」配套。
//
// ① 渲染侧用 .find() 取画像：刷新后库里会短暂有两份（新已写入、旧还没 supersede），
//    .find() 返回插入序更早的**旧**画像 → 刷新刚写完那一刻渲染的还是上一版，且无报错。
// ② supersede 失败被两层 try/catch 吞掉：库里留下两份 active 画像，同一份档案会在一道题的
//    prompt 里出现两遍（一份完整、一份被检索切碎）。
// ③ profileRetryCount > 3 是单向棘轮：连续失败 4 次后本进程再也不刷新，没有出口。
// ④ ensureAutoProfile 是唯一没有 disposed 检查的写入路径：卸载后仍会调网关并写库。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../src/store.js'
import { cleanupDir } from './test-helpers.mjs'

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')

test('v0.9.2 画像刷新: 渲染侧必须按 (profileItemCount, createdAt) 取最新，不能 .find()', () => {
  const start = src.indexOf('const auto = store.list(')
  assert.ok(start > 0, '应能找到渲染侧的画像查询')
  const body = src.slice(start, start + 600)
  assert.match(body, /\.filter\(\(x\) => x && x\.meta && x\.meta\.autoProfile === true\)/,
    '必须先 filter 再排序（.find() 会拿到插入序更早的旧画像）')
  assert.match(body, /sort\(\(a, b\) => \(Number\(b\.meta\.profileItemCount\)/,
    '必须按 profileItemCount 降序取最新')
  assert.ok(!/\.find\(\(x\) => x && x\.meta && x\.meta\.autoProfile/.test(body),
    '不得用 .find() 取画像（刷新窗口内会取到旧的）')
})

test('v0.9.2 画像刷新: supersede 失败必须留痕，不能静默吞掉', () => {
  assert.match(src, /profile-supersede-failed/, 'supersede 失败必须写进 debug 日志')
  assert.match(src, /supersedeFailures\.push/, '失败项必须被收集')
})

test('v0.9.2 画像刷新: 重试上限必须有冷却出口（不能是单向棘轮）', () => {
  assert.match(src, /PROFILE_RETRY_COOLDOWN_MS/, '必须定义冷却时间')
  assert.match(src, /profileRetryCount = 0[\s\S]{0,80}cooldown-elapsed|cooldown-elapsed/, '冷却结束必须清零重试')
  assert.ok(!/if \(profileRetryCount > 3\) return\s*\n/.test(src), '不得保留无条件永久放弃的写法')
})

test('v0.9.2 画像刷新: ensureAutoProfile 必须有 disposed 检查', () => {
  const start = src.indexOf('const ensureAutoProfile = async () => {')
  assert.ok(start > 0)
  const body = src.slice(start, start + 1200)
  assert.match(body, /if \(disposed\) return/, '卸载后不得再刷新画像（会往已关闭的 store 写条目 + 多花一次网关调用）')
})

test('v0.9.2 画像刷新: 面板透出刷新间隔与运行态', () => {
  assert.match(src, /refreshDelta: Number\(cfg\.profileAutoRefreshDelta\)/, '面板应透出刷新间隔')
  assert.match(src, /state: profileGenState/, '面板应透出状态机状态')
  assert.match(src, /retryCount: profileRetryCount/, '面板应透出重试次数')
})

test('v0.9.2 画像刷新: 默认刷新间隔是 300（用户选定，不是随手改的）', () => {
  const m = src.match(/profileAutoRefreshDelta: (\d+),/)
  assert.ok(m, 'DEFAULTS 里应有 profileAutoRefreshDelta')
  assert.equal(Number(m[1]), 300, '默认刷新间隔为 300 条（时效性优先，成本约 ¥0.14/轮）')
})

test('v0.9.2 画像刷新: 刷新写入的是新条目且 meta 口径不含自动画像', () => {
  assert.match(src, /profileItemCount: realCount/, 'meta.profileItemCount 必须用 realCount（不含自动画像）')
  assert.match(src, /createdAt: capturedAt/, '必须用取材料那一刻的时间戳')
})
