// v091 数据完整性 —— 补 AUDIT-ROUND5 §R5 里点名的零覆盖区。
//
// 缺口清单（交接文档 P1 表格逐条对应）：
//   ① 「半行损坏 → 新记录存活」：此前只断言了「坏行被跳过」，**没有断言重写后新记录能 get 到**。
//      而这才是缺陷的真正后果：追加写把新行拼进半行 → 两条合成一个坏 JSON → 重启后新记录永久丢失。
//   ② _replaceFile 的 copy 兜底 / REPLACE_FILE_FAILED：全仓零引用（连错误码都没出现过）。
//   ③ initError / repairedLines / clauseIndexReady：全仓零引用 —— 修复 5 那套
//      「init 失败要降级而不是假装一切正常」的机制，一条断言都没有。

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MemoryStore } from '../src/store.js'

const CREATE_DIRS = []
function tmpDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-integrity-' + tag + '-'))
  CREATE_DIRS.push(dir)
  return dir
}
after(() => {
  for (const dir of CREATE_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  CREATE_DIRS.length = 0
})

const itemsFile = (dir) => path.join(dir, 'items.jsonl')

// ───────────────────────── ① 半行损坏 → 新记录存活 ─────────────────────────

test('v091 完整性: 运行期间文件末尾被截成半行，下一次写入不得拼进去（新记录必须能 get 到）', async () => {
  const dir = tmpDir('tailguard')
  const warnings = []
  const store = new MemoryStore({ dir, logger: { warn: (msg, extra) => warnings.push([msg, extra]), info: () => {}, debug: () => {} } })
  await store.init()
  store.add({ type: 'semantic', content: '第一条例记忆' })

  // 模拟外部截断：把文件末尾那段砍掉一半（断电/进程被杀/同步工具改写）
  const raw = fs.readFileSync(itemsFile(dir), 'utf8')
  fs.writeFileSync(itemsFile(dir), raw.slice(0, raw.length - 10), 'utf8')

  // 运行期间继续写入 —— 旧实现会直接 append 到半行后面，两条合成一个坏 JSON
  const fresh = store.add({ type: 'semantic', content: '截断之后写入的新记录 WQ7-KK3-PP9' })
  assert.ok(fresh && fresh.id)

  // 关键：写入侧兜底必须补上换行，让新记录是**独立一行**
  assert.equal(store.stats().repairedTail, true, '写入侧应记录「补过结尾换行」')
  assert.ok(warnings.some(([msg]) => /repaired missing trailing newline/.test(msg)), '补换行必须告警，不能静默')

  // 重启后新记录必须还在（旧实现在这里会永久丢失）
  store.close()
  const reopened = new MemoryStore({ dir })
  await reopened.init()
  const back = reopened.get(fresh.id)
  assert.ok(back, '重启后新记录必须还能 get 到 —— 这正是「拼进半行」缺陷的后果')
  assert.equal(back.content, '截断之后写入的新记录 WQ7-KK3-PP9')
  reopened.close()
})

test('v091 完整性: init 修复坏行后，新写入的记录也要能 get 到（不只是「坏行被跳过」）', async () => {
  const dir = tmpDir('repair-then-write')
  const store = new MemoryStore({ dir })
  await store.init()
  const kept = store.add({ type: 'semantic', content: '完好的一条记忆' })
  store.close()

  // 手工制造一条半行（真正的 JSON.parse 失败，不是「少一个换行」）
  fs.appendFileSync(itemsFile(dir), '{"op":"upsert","item":{"id":"mem_broken"\n', 'utf8')

  const warnings = []
  const reopened = new MemoryStore({ dir, logger: { warn: (msg, extra) => warnings.push([msg, extra]), info: () => {}, debug: () => {} } })
  await reopened.init()
  const state = reopened.stats()
  assert.equal(state.repairedLines, 1, '修复时应记下丢弃的坏行数（此前完全不可见）')
  assert.equal(state.ready, true)
  assert.equal(state.clauseIndexReady, true)
  assert.ok(reopened.get(kept.id), '合法行必须原样保留')

  // 文件已被重写成「合法行 + 换行」：末尾必须是一个完整的换行结尾
  const afterRepair = fs.readFileSync(itemsFile(dir), 'utf8')
  assert.ok(afterRepair.endsWith('\n'), '修复后的文件必须以换行结尾（否则下一条写入又会拼进去）')

  // ★ 交接文档点名的缺口：重写之后新记录要能 get 到
  const added = reopened.add({ type: 'semantic', content: '修复后新增的记录 ZR4-MM8-QQ1' })
  reopened.close()
  const again = new MemoryStore({ dir })
  await again.init()
  const back = again.get(added.id)
  assert.ok(back, '修复坏行之后新写入的记录，重启后必须还能 get 到')
  assert.equal(back.content, '修复后新增的记录 ZR4-MM8-QQ1')
  assert.ok(again.get(kept.id), '老记录也不该在第二次重开时消失')
  again.close()
})

test('v091 完整性: 只缺结尾换行时走「补 1 字节」快速路径，不整库重写', async () => {
  const dir = tmpDir('newline-only')
  const store = new MemoryStore({ dir })
  await store.init()
  const item = store.add({ type: 'semantic', content: '结尾缺换行的记录' })
  store.close()

  // 砍掉最后一个换行（一行完整 JSON，只是没写结尾换行）
  const raw = fs.readFileSync(itemsFile(dir), 'utf8')
  assert.ok(raw.endsWith('\n'))
  fs.writeFileSync(itemsFile(dir), raw.slice(0, -1), 'utf8')
  const sizeWithoutNewline = fs.statSync(itemsFile(dir)).size

  const reopened = new MemoryStore({ dir })
  await reopened.init()
  assert.equal(reopened.stats().repairedTail, true, '应记录补过结尾换行')
  assert.equal(reopened.stats().repairedLines, 0, '这不是坏行，不该记成丢弃')
  assert.equal(reopened.stats().total, 1, '一条都不能丢')
  assert.ok(reopened.get(item.id), '记录应完好')
  // 快速路径的证据：文件只长了 1 个字节（不是重写成新的 JSON 行数）
  assert.equal(fs.statSync(itemsFile(dir)).size, sizeWithoutNewline + 1, '应只补 1 个字节，而不是整库重写')
  reopened.close()
})

// ───────────────────────── ② _replaceFile / REPLACE_FILE_FAILED ─────────────────────────

test('v091 完整性: _replaceFile 在 rename 与 copy 都失败时抛 REPLACE_FILE_FAILED，且目标文件一字未动', async () => {
  const dir = tmpDir('replace-fail')
  const store = new MemoryStore({ dir })
  await store.init()
  store.add({ type: 'semantic', content: '目标文件里的原有内容' })
  store.close()

  const target = itemsFile(dir)
  const before = fs.readFileSync(target, 'utf8')
  // tmp 指向一个不存在的路径：rename 抛 ENOENT（不在 EPERM/EACCES/EBUSY 里，直接跳出重试），
  // copy 兜底同样失败 → 真实的 REPLACE_FILE_FAILED，不需要任何 mock。
  const missingTmp = path.join(dir, 'does-not-exist.tmp')

  assert.throws(() => store._replaceFile(missingTmp, target), (error) => {
    assert.equal(error.code, 'REPLACE_FILE_FAILED', '失败必须带可识别错误码，否则上层只能看到一句 message')
    assert.equal(error.tmpPath, missingTmp, 'tmpPath 必须挂在 error 上（唯一完整副本的位置）')
    assert.equal(error.targetPath, target)
    assert.ok(error.copyTmpPath, 'copyTmpPath 也应给出（便于排查残留）')
    assert.match(String(error.message), /left untouched/, 'message 必须说明目标未被破坏')
    return true
  })

  // 契约：目标文件一字未动（这是「失败也不毁库」的核心）
  assert.equal(fs.readFileSync(target, 'utf8'), before, '替换失败时目标文件被改动了')
  // 契约：copy 中间件要清掉（它不承载唯一完整数据）
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.copy.tmp')).length, 0, 'copy 中间件不应残留')
})

test('v091 完整性: compact 失败经 _describeCompactFailure 保留 code/tmpPath，不被 String(message) 拍平', async () => {
  const dir = tmpDir('describe')
  const store = new MemoryStore({ dir })
  await store.init()
  const described = store._describeCompactFailure(
    Object.assign(new Error('boom'), { code: 'REPLACE_FILE_FAILED', tmpPath: 'C:\\tmp\\keep.tmp', targetPath: 'C:\\tmp\\items.jsonl' })
  )
  assert.equal(described.code, 'REPLACE_FILE_FAILED', '错误码必须留下来（上层要据此判断能否人工恢复）')
  assert.equal(described.tmpPath, 'C:\\tmp\\keep.tmp')
  assert.equal(described.targetPath, 'C:\\tmp\\items.jsonl')
  assert.ok(described.at > 0)

  // tmpPath 必须出现在文本最前面 —— index.js 会把 message 截到 200 字符
  const text = store._compactFailureText(described)
  assert.match(text, /^compact failed \(REPLACE_FILE_FAILED\): complete copy kept at /)
  assert.ok(text.indexOf('keep.tmp') < 80, 'tmpPath 必须排在前面，不能被截断丢掉')

  // 没有 tmpPath 时（阶段①写 .tmp 失败，是半截文件）不能谎称有可恢复副本
  const noTmp = store._describeCompactFailure(Object.assign(new Error('write failed'), { code: 'ENOSPC' }))
  assert.equal(noTmp.tmpPath, null)
  assert.ok(!/complete copy kept/.test(store._compactFailureText(noTmp)), '半截 tmp 不能被当成可恢复副本')
  store.close()
})

// ───────────────────────── ③ initError / 降级 ─────────────────────────

test('v091 完整性: init 失败时 ready 保持 false、initError 有值、检索入口降级为空并只告警一次', async () => {
  const dir = tmpDir('init-fail')
  // 让 dataDir 是一个**文件**：init 里的 mkdirSync 必然失败（ENOTDIR/EEXIST）
  const notADir = path.join(dir, 'this-is-a-file')
  fs.writeFileSync(notADir, 'x', 'utf8')

  const warnings = []
  const store = new MemoryStore({ dir: notADir, logger: { warn: (msg, extra) => warnings.push([msg, extra]), info: () => {}, debug: () => {} } })
  await assert.rejects(() => store.init(), 'init 失败必须抛出，不能假装成功')

  assert.equal(store.ready, false, 'init 失败后 ready 必须保持 false')
  assert.equal(store.clauseIndexReady, false, 'init 失败后子句索引必须标记为不可用')
  assert.ok(store.initError, 'initError 必须记录失败原因')
  const state = store.stats()
  assert.equal(state.ready, false)
  assert.equal(state.clauseIndexReady, false)

  // 降级而不是崩：检索入口返回空，不抛错把整条链路带崩
  assert.deepEqual(store.listByType('profile'), [], '类型索引入口应降级为空数组')
  assert.deepEqual(store.searchClauses('任何查询'), [], '子句检索入口应降级为空数组')

  // 「索引不可用」的告警只打一次（热路径上不能刷日志）
  const unavailable = warnings.filter(([msg]) => /type index unavailable/.test(msg))
  assert.equal(unavailable.length, 1, '降级告警应只打一次，实际 ' + unavailable.length)
  assert.match(String(unavailable[0][1].initError || ''), /\S/, '告警里应带上 initError')
})

test('v091 完整性: 同一实例重复 init 不会把 lineCount 翻倍（插件重载场景）', async () => {
  const dir = tmpDir('reinit')
  const store = new MemoryStore({ dir })
  await store.init()
  for (let i = 0; i < 3; i += 1) store.add({ type: 'semantic', content: '重载前第 ' + i + ' 条' })

  const first = store.stats().lineCount
  assert.equal(first, 3)
  await store.init() // 插件重载会对同一个实例再调一次
  const second = store.stats()
  assert.equal(second.lineCount, 3, '重复 init 后 lineCount 不应翻倍，实际 ' + second.lineCount)
  assert.equal(second.total, 3, '条目不应重复入库')
  assert.equal(second.skippedLines, 0, '统计量应复位，不累加')
  assert.equal(second.repairedLines, 0, 'repairedLines 也应复位')
  store.close()
})
