// v0.8.14: Temp 爆盘根因的两层防护
//
// 事实（本轮实测）：%LOCALAPPDATA%\Temp 下积累 2,275 个 cm-* 测试目录、86 GB，
// C 盘只剩 12.2 GB。其中 304 个目录含精排模型：
//   bge-reranker-base/onnx/model_int8.onnx          265.9 MB
//   jina-reranker-v2-base-multilingual/...onnx      266.6 MB
// 即每个触发精排的测试都下载 532 MB 到一个新的临时 dataDir。
//
// 三个根因：
//   ① locateRerankModel 只有 dataDir / pluginDir-assets 两条候选，
//      缺 locateAssets 有的第三条「pluginDir/models/<name>」（开发期布局）
//   ② 17 个测试调 apply 但没显式 rerankEnabled:false，而它默认 true
//   ③ v074/v076 两个测试完全没有清理代码

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { locateRerankModel, RERANK_MODEL } from '../src/assets.js'

test('v0.8.14: locateRerankModel 含开发期布局候选（pluginDir/models/<name>）', () => {
  const src = fs.readFileSync(new URL('../src/assets.js', import.meta.url), 'utf8')
  // 断言的正是那个缺失的候选路径
  assert.ok(
    src.includes("path.join(pluginDir, \"models\", RERANK_MODEL.name)"),
    'locateRerankModel 缺少开发期布局候选 —— 这会让每个新 dataDir 都重新下载 532 MB'
  )
})

test('v0.8.14: locateRerankModel 找得到本仓 models/ 下的精排模型（若存在）', () => {
  const pluginDir = new URL('..', import.meta.url).pathname.replace(/^\/./u, '')
  // 本仓开发期把模型放在 models/ 下；若不存在则跳过（CI 上可能没有）
  const devPath = pluginDir + '/models/' + RERANK_MODEL.name
  if (!fs.existsSync(devPath)) {
    // 不存在时也要保证 locateRerankModel 不会误报 ok
    const r = locateRerankModel({ pluginDir, dataDir: '/nonexistent-xyz' })
    assert.equal(r.ok, false, '模型不存在时不应返回 ok')
    return
  }
  const r = locateRerankModel({ pluginDir, dataDir: '/nonexistent-xyz' })
  assert.equal(r.ok, true, '开发期布局的模型应当被找到')
  assert.equal(r.source, 'existing')
})

test('v0.8.14: 测试环境下禁下载精排模型（NODE_TEST_CONTEXT 识别）', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(src.includes('CM_TEST_NO_RERANK_DOWNLOAD'), '缺少显式禁下载的开关')
  assert.ok(src.includes('!process.env.NODE_TEST_CONTEXT'), '缺少 Node test runner 的自动识别')
  // 本进程正跑在 test runner 里，所以这个变量应当有值
  assert.equal(typeof process.env.NODE_TEST_CONTEXT, 'string', '前提：本进程应在 NODE_TEST_CONTEXT 下运行')
})

test('v0.8.14: v074/v076 两个测试有清理代码（防回退）', () => {
  const v074 = fs.readFileSync(new URL('./v074-forget-tombstone.test.js', import.meta.url), 'utf8')
  const v076 = fs.readFileSync(new URL('./v076-injection-bypass.test.js', import.meta.url), 'utf8')
  assert.ok(v074.includes('CREATE_DIRS') && v074.includes('after('), 'v074 缺少统一清理')
  assert.ok(v076.includes('fs.rmSync(dir'), 'v076 缺少 finally 清理')
})
