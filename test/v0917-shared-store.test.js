// v0.9.2 sharedStore 的两处修复（N4 / N5）—— 补 AUDIT-ROUND5 §三 的未修项。
//
// N5（低）：key 用 toLowerCase()，Linux/macOS 上会把 /data/Memory 与 /data/memory 合并成同一个
//   共享实例 —— 两个不同的库在内存里串在一起。Windows 上折叠是对的（NTFS 大小写不敏感）。
// N4（中）：同库两实例时，后加载实例的构造选项（maxLines / compactThreshold / clauseOptions）
//   被静默忽略。不改「谁先加载谁生效」的语义（重建会丢内存态），但必须让它**可见**。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sharedStore, closeSharedStores } from '../src/store.js'

const CREATE_DIRS = []
function tmpDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-shared-' + tag + '-'))
  CREATE_DIRS.push(dir)
  return dir
}

test('v0.9.2 sharedStore N5: 同一目录的不同写法必须命中同一实例（大小写按平台判）', () => {
  closeSharedStores()
  const dir = tmpDir('case')
  try {
    const a = sharedStore({ dir })
    // 同一个目录，换个大小写写法
    const upper = dir.toUpperCase()
    const b = sharedStore({ dir: upper })
    if (process.platform === 'win32') {
      assert.equal(b, a, 'Windows 上大小写不同的同一目录必须复用同一实例')
    } else {
      // Linux/macOS：dir 与 DIR 是两个不同的目录 → 必须是两个实例（否则串库）
      assert.notEqual(b, a, '大小写敏感平台不得把两个不同目录合并')
    }
    // 完全相同的写法一定复用
    assert.equal(sharedStore({ dir }), a, '同一路径必须复用同一实例')
  } finally {
    closeSharedStores()
    for (const d of CREATE_DIRS) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }
    CREATE_DIRS.length = 0
  }
})

// Windows 上 dir 与 DIR 是同一目录，所以上一条行为断言在 Windows 恒为真、**区分力为零**
// （真实缺陷只在 Linux/macOS 暴露，本机跑不出来）。这里补一条结构性守卫：
// 锁住「key 的折算必须显式按平台分支」这个实现事实，防止有人把平台判断删回无条件 toLowerCase。
test('v0.9.2 sharedStore N5: key 折算必须显式区分平台（Windows 上行为断言无区分力的补位）', () => {
  const src = fs.readFileSync(new URL('../src/store.js', import.meta.url), 'utf8')
  const start = src.indexOf('export function sharedStore')
  assert.ok(start > 0, '应能找到 sharedStore')
  const body = src.slice(start, src.indexOf('\n}', start))
  assert.match(body, /process\.platform === ["']win32["']/, 'key 折算必须按平台分支（否则大小写敏感平台会串库）')
  assert.ok(!/const key = path\.resolve\(dir\)\.toLowerCase\(\)/u.test(body), '不得退回无条件 toLowerCase')
})

test('v0.9.2 sharedStore N4: 后加载实例的构造选项冲突必须告警，不能静默', () => {
  closeSharedStores()
  const dir = tmpDir('opts')
  try {
    const first = sharedStore({ dir, maxLines: 1000 })
    const warnings = []
    const second = sharedStore({
      dir,
      maxLines: 5000,
      compactThreshold: 2.5,
      clauseOptions: { maxChars: 60, indexMinChars: 200 },
      logger: { warn: (msg, extra) => warnings.push([msg, extra]), info() {}, debug() {} },
    })
    assert.equal(second, first, '同目录必须复用同一实例（先加载者生效，行为不变）')
    assert.equal(second.maxLines, 1000, '生效的仍是第一个实例的配置')
    assert.equal(warnings.length, 1, '选项被忽略必须产生告警，实际 ' + warnings.length + ' 条')
    assert.match(String(warnings[0][0]), /构造选项被忽略/, '告警文案应说明原因')
    assert.ok(Array.isArray(warnings[0][1].conflicts) && warnings[0][1].conflicts.length >= 3,
      '告警里应列出全部冲突项，实际 ' + JSON.stringify(warnings[0][1].conflicts))
    assert.ok(warnings[0][1].conflicts.some((c) => c.includes('maxLines')))
    assert.ok(warnings[0][1].conflicts.some((c) => c.includes('compactThreshold')))
    // 冲突项也要能被面板/诊断读到
    assert.ok(Array.isArray(first._sharedOptionConflicts))
  } finally {
    closeSharedStores()
    for (const d of CREATE_DIRS) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }
    CREATE_DIRS.length = 0
  }
})

test('v0.9.2 sharedStore N4: 选项一致时不应产生噪声告警', () => {
  closeSharedStores()
  const dir = tmpDir('same')
  try {
    const first = sharedStore({ dir, maxLines: 1000 })
    const warnings = []
    const second = sharedStore({ dir, maxLines: 1000, logger: { warn: (m) => warnings.push(m), info() {}, debug() {} } })
    assert.equal(second, first)
    assert.equal(warnings.length, 0, '配置完全一致时不该告警（否则日志会被刷满）')
  } finally {
    closeSharedStores()
    for (const d of CREATE_DIRS) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }
    CREATE_DIRS.length = 0
  }
})
