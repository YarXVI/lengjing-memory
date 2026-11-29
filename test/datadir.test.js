import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SERIES_DIR_NAME,
  PLUGIN_DIR_NAME,
  detectDshInstallDir,
  resolveSeriesDataRoot,
  legacyDataDir,
  mergeStoreRecords,
  readStoreLines,
  migrateLegacyStore,
  seedAssetsFromLegacy,
  migrationRecord,
  insideSeriesRoot,
} from '../src/datadir.js'

const tmp = () => mkdtemp(join(tmpdir(), 'cm-datadir-'))
const touch = async (dir, name, body = 'x') => {
  await mkdir(dir, { recursive: true })
  const target = join(dir, name)
  await mkdir(join(target, '..'), { recursive: true })
  await writeFile(target, body, 'utf8')
}

test('datadir: 安装根探测按 resourcesPath/execPath 找到 DSH 安装目录', async () => {
  const root = await tmp()
  try {
    const install = join(root, 'DeepSeek Harness')
    await mkdir(join(install, 'resources'), { recursive: true })
    await writeFile(join(install, 'DeepSeek Harness.exe'), '', 'utf8')
    await writeFile(join(install, 'resources', 'app.asar'), '', 'utf8')
    assert.equal(detectDshInstallDir({ resourcesPath: join(install, 'resources'), execPath: join(install, 'DeepSeek Harness.exe') }), install)
    assert.equal(detectDshInstallDir({ resourcesPath: join(install, 'resources') }), install, 'resources 目录也应能推回安装根')
    assert.equal(detectDshInstallDir({}), '', '探测不到时返回空串，不能抛错')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('datadir: 默认目录 = <安装目录同级>/DSHQK/LengJing，首装自动创建', async () => {
  const root = await tmp()
  try {
    const install = join(root, 'DeepSeek Harness')
    await mkdir(join(install, 'resources'), { recursive: true })
    await writeFile(join(install, 'DeepSeek Harness.exe'), '', 'utf8')
    const resolved = resolveSeriesDataRoot({ resourcesPath: join(install, 'resources'), execPath: join(install, 'DeepSeek Harness.exe'), create: true })
    assert.equal(resolved.root, join(root, SERIES_DIR_NAME), '系列根必须与安装目录同级')
    assert.equal(resolved.dir, join(root, SERIES_DIR_NAME, PLUGIN_DIR_NAME))
    assert.equal(resolved.created, true, '首装（DSHQK 不存在）应创建')
    assert.ok(existsSync(resolved.dir))
    const second = resolveSeriesDataRoot({ resourcesPath: join(install, 'resources'), execPath: join(install, 'DeepSeek Harness.exe'), create: true })
    assert.equal(second.created, false, '已存在时不重复创建')
    assert.equal(second.existed, true)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('datadir: create=false 不落盘（只算路径）', async () => {
  const root = await tmp()
  try {
    const install = join(root, 'DeepSeek Harness')
    await mkdir(join(install, 'resources'), { recursive: true })
    await writeFile(join(install, 'resources', 'app.asar'), '', 'utf8')
    const resolved = resolveSeriesDataRoot({ resourcesPath: join(install, 'resources'), create: false })
    assert.equal(resolved.created, false)
    assert.equal(resolved.root, join(root, 'DSHQK'), '即使不创建，路径也必须是安装目录同级的 DSHQK')
    // 只断言「create=false 没有新建我们刚算出来的这个目录」：本机可能已存在同名目录（用户之前跑过）
    const createdHere = resolved.root === join(root, 'DSHQK') && existsSync(resolved.root)
    assert.equal(createdHere, false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('datadir: mergeStoreRecords 按 id 合并、LWW on updatedAt', () => {
  const primary = [
    { op: 'upsert', item: { id: 'a', updatedAt: 1 } },
    { op: 'upsert', item: { id: 'b', updatedAt: 2 } },
  ]
  const legacy = [
    { op: 'upsert', item: { id: 'b', updatedAt: 5 } }, 
    { op: 'upsert', item: { id: 'c', updatedAt: 3 } },
    { op: 'forget', id: 'a' },
  ]
  const merged = mergeStoreRecords(primary, legacy)
  assert.equal(merged.upserts, 3)
  const byId = new Map(merged.records.map((r) => [r.item.id, r.item]))
  assert.equal(byId.get('b').updatedAt, 5, '新值更大时取旧库的版本')
  // 2026-11-28 修正：原断言 `byId.get('a').updatedAt === 1`（主库 upsert 胜出）**断言的是缺陷行为**。
  // 旧 mergeStoreRecords 只收 op:"upsert"，把 `{op:'forget', id:'a'}` 整行丢掉 ——
  // 迁移后已遗忘的条目变回 active、get() 能读回正文、新 items.jsonl 里出现被遗忘的原文。
  // 现在 forget 行被保留为该 id 的最终状态（tombstone，正文清空），见 datadir.js 修复8。
  assert.equal(byId.get('a').status, 'forgotten', '旧库的 forget 行必须保留，否则已遗忘条目会复活')
  assert.equal(byId.get('a').content, '[已遗忘]', '已遗忘的正文不得进入新库')
  assert.ok(byId.has('c'), '旧库独有的 id 必须带过来，不能丢记忆')
})

test('datadir: migrateLegacyStore 合并老库并留 migration.json，不动旧目录', async () => {
  const root = await tmp()
  try {
    const legacy = join(root, 'legacy')
    const target = join(root, 'target')
    await touch(legacy, 'items.jsonl', [
      JSON.stringify({ op: 'upsert', item: { id: 'l1', status: 'active', updatedAt: 10, content: '旧库记忆一' } }),
      JSON.stringify({ op: 'upsert', item: { id: 'l2', status: 'active', updatedAt: 11, content: '旧库记忆二' } }),
    ].join('\n') + '\n')
    await touch(legacy, 'debug/plugin.log', 'log-line\n')
    await mkdir(target, { recursive: true })
    await touch(target, 'items.jsonl', JSON.stringify({ op: 'upsert', item: { id: 'n1', status: 'active', updatedAt: 12, content: '新库记忆' } }) + '\n')
    const result = migrateLegacyStore({ legacyDir: legacy, targetDir: target })
    assert.equal(result.ok, true)
    const parsed = readStoreLines(join(target, 'items.jsonl'))
    assert.equal(parsed.records.length, 3, '三条不同 id 都应保留')
    assert.equal(parsed.bad, 0)
    assert.ok(existsSync(join(target, 'debug', 'plugin.log')), 'debug 目录应复制过来')
    assert.ok(existsSync(join(legacy, 'items.jsonl')), '旧目录必须保留（回滚）')
    const record = migrationRecord(target)
    assert.ok(record && record.mergedItems === 3, 'migration.json 应记录条数')
    const again = migrateLegacyStore({ legacyDir: legacy, targetDir: target })
    assert.equal(again.ok, true)
    assert.equal(readStoreLines(join(target, 'items.jsonl')).records.length, 3, '重复迁移不应产生重复条目')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('datadir: 没有旧库时迁移安全返回 no-legacy-dir', async () => {
  const root = await tmp()
  try {
    const target = join(root, 'target')
    const result = migrateLegacyStore({ legacyDir: join(root, 'nope'), targetDir: target })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'no-legacy-dir')
    assert.equal(existsSync(join(target, 'items.jsonl')), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('datadir: seedAssetsFromLegacy 只搬 assets，且目标已有则不覆盖', async () => {
  const root = await tmp()
  try {
    const legacy = join(root, 'legacy')
    const target = join(root, 'target')
    await touch(join(legacy, 'assets', 'models'), 'config.json', '{}')
    await mkdir(target, { recursive: true })
    assert.equal(seedAssetsFromLegacy({ legacyDir: legacy, targetDir: target }), 1)
    assert.ok(existsSync(join(target, 'assets', 'models', 'config.json')))
    assert.equal(seedAssetsFromLegacy({ legacyDir: legacy, targetDir: target }), 0, '目标已有 assets 时不再复制')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('datadir: legacyDataDir 仍指向 ~/.dsh/companion-memory', () => {
  assert.equal(legacyDataDir('C:/Users/x'), join('C:/Users/x', '.dsh', 'companion-memory'))
  assert.equal(legacyDataDir(''), '')
})

test('datadir: insideSeriesRoot 判定', () => {
  assert.equal(insideSeriesRoot('D:/DSHQK', 'D:/DSHQK/LengJing/items.jsonl'), true)
  assert.equal(insideSeriesRoot('D:/DSHQK', 'D:/DSHQK2/x'), false)
  assert.equal(insideSeriesRoot('', 'D:/DSHQK/x'), false)
})