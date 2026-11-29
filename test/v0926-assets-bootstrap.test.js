// v0.9.8 首次运行自举 —— 装了插件但没模型时，启动后必须**主动去下载**，而不是一直降级。
//
// 病灶（实测，干净检出 + 无模型）：原先只有 scheduleBackfillEmbeddings →
// getEmbedder({ warm: true }) 这一条链会走到 ensureLocalAssets（= 触发下载）。
// 而它在 embedEnabled=false、库是空的（没有待补向量的条目）、或嵌入来源解析到 NPU 时
// **根本不会执行** —— 结果「装了插件、模型一直没下载」，用户以为装了却一直在纯词面检索，
// 且这个降级没有任何提示。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')

test('v0.9.8 自举: 启动后应主动 ensureLocalAssets（不能只等按需懒加载）', () => {
  // 结构性判据：ready.then 里必须有一处主动调用 ensureLocalAssets
  const start = src.indexOf('ready.then(')
  assert.ok(start > 0, '应能找到 ready.then')
  // 在 ready.then 的若干块里找主动调用
  const readyBlocks = src.split('ready.then(').slice(1)
  const hasBootstrap = readyBlocks.some((blk) => {
    const head = blk.slice(0, 800)
    return /ensureLocalAssets\(/.test(head)
  })
  assert.ok(hasBootstrap, '启动后应主动确保本地资产就绪（否则干净检出永远不下载模型）')
})

test('v0.9.8 自举: 自动下载开关关闭时不得主动下载（离线环境支持）', () => {
  const idx = src.indexOf('ensureLocalAssets(false)')
  assert.ok(idx > 0, '应有主动自举调用')
  // 精确判据：从自举调用往前找**最近的** if 行，它必须带 assetsAutoDownload 开关。
  // 窗口放大到 1500 字符（代码注释较长），但只取最后出现的那一行 if ——
  // 文件别处（按需懒加载那段）也有 assetsAutoDownload，取全部窗口会误判。
  const before = src.slice(Math.max(0, idx - 1500), idx)
  const ifLines = before.split('\n').filter((x) => /^\s*if \(/u.test(x))
  assert.ok(ifLines.length > 0, '自举调用应当被 if 包住')
  const guardingIf = ifLines[ifLines.length - 1]
  assert.match(guardingIf, /assetsAutoDownload !== false/, '守护自举的那条 if 必须带 assetsAutoDownload 开关，实际：' + guardingIf.trim())
})

test('v0.9.8 自举: 自举失败不能阻塞启动（不 await、不抛）', () => {
  const idx = src.indexOf('ensureLocalAssets(false)')
  // 窗口放大到 1200 字符：v0.9.9 起自举改成 .then(告警).catch(记日志)，
  // 链条比原来长（要写清缺失项与修复指引），200 字符切不到 catch。
  const around = src.slice(Math.max(0, idx - 200), idx + 1200)
  assert.ok(!/await ensureLocalAssets\(false\)/.test(around), '自举不应 await（下载耗时久，会阻塞）')
  assert.match(around, /\.catch\(|catch\(\(\) => \{\}\)/, '自举失败必须被吞掉（与按需懒加载的降级一致）')
})

test('v0.9.9 自举: 自举失败必须明确告警（不能只 dlog）', () => {
  const idx = src.indexOf('ensureLocalAssets(false)')
  const around = src.slice(idx, idx + 1200)
  assert.match(around, /log\.warn\(/, '缺模型必须 log.warn 告警（用户要能看见降级状态）')
  assert.match(around, /纯词面检索/, '告警文案要说清后果（当前只能纯词面）')
  assert.match(around, /README/, '告警应指向修复指引')
})

test('v0.9.9 缺模型: 记录结构化原因，供面板与工具消费', () => {
  assert.match(src, /lastEmbedUnavailable/, '应有缺模型原因的状态变量')
  assert.match(src, /MODEL_MISSING|MODEL_UNAVAILABLE/, '应区分「模型缺失」与「模型不可用」')
  // memory_stats 必须透出嵌入能力
  assert.match(src, /embedding: \{[\s\S]{0,400}available:/, 'memory_stats 应透出 embedding.available')
  // 面板 retrieval 块也要透出
  assert.match(src, /unavailable: lastEmbedUnavailable/, '面板 retrieval 块应透出 unavailable')
})
