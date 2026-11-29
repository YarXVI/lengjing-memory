// v0.9.1: 配置路径校验（dataDir / rerankModelDir / profileFile / dq2File / llmExtractFile）
//
// 由来（实测缺陷）：面板是 **HTTP 接口**，它的 `local` 头只是前端约定，**不是密钥**。
// 改之前实测：
//   · `POST /patch {"dataDir":"C:\\Windows\\System32"}` → accepted，重启后真的往 System32 写 items.jsonl；
//   · `"\\\\attacker\\share\\x"`、`"\\\\?\\C:\\Windows"` → 同样 accepted；
//   · `rerankModelDir:"..\\..\\..\\..\\Windows\\Temp\\evil-model"` → 解析到盘符根的临时目录；
//   · src/datadir.js 的 insideSeriesRoot（根校验函数）生产代码零调用。
//
// 现在的判据（在 index.js 侧）：
//   ① 拒绝 UNC（\\ 开头）与设备路径（\\?\、\\.\）；
//   ② 拒绝包含 .. 段的路径；
//   ③ 允许绝对路径（用户可能确实要自定义位置，如 D:\工作区\...），但拒绝系统目录与盘符根。
// 校验失败 → 整次 patch 拒绝并返回原因，不静默改写。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { PATH_CONFIG_KEYS, validateConfigPath } from '../index.js'

const indexSource = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')

/** 本机系统目录（跟随环境变量，所以系统装在 D: 的机器上测试也成立）。 */
const WINDOWS_DIR = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
const PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files'

test('v0.9.1 路径校验: 五个配置键都被覆盖', () => {
  assert.deepEqual(
    [...PATH_CONFIG_KEYS].sort(),
    ['dataDir', 'dq2File', 'llmExtractFile', 'profileFile', 'rerankModelDir'],
  )
})

test('v0.9.1 路径校验: 拒绝系统目录（C:\\Windows\\System32 这类）', () => {
  const bad = [
    WINDOWS_DIR + '\\System32',
    WINDOWS_DIR,
    PROGRAM_FILES + '\\evil',
    PROGRAM_FILES + '\\',
  ]
  for (const value of bad) {
    const r = validateConfigPath('dataDir', value)
    assert.equal(r.ok, false, '应拒绝系统目录: ' + value)
    assert.match(r.reason, /系统目录/u, '拒绝原因要说明是系统目录: ' + r.reason)
  }
})

test('v0.9.1 路径校验: 拒绝 UNC 与 Windows 设备路径', () => {
  const cases = [
    ['\\\\attacker\\share\\x', /UNC/u],
    ['//attacker/share/x', /UNC/u],
    ['\\\\?\\C:\\Windows', /设备路径/u],
    ['\\\\.\\C:\\Windows', /设备路径/u],
    ['\\\\?\\D:\\工作区\\x', /设备路径/u],
  ]
  for (const [value, reasonRe] of cases) {
    const r = validateConfigPath('dataDir', value)
    assert.equal(r.ok, false, '应拒绝: ' + value)
    assert.match(r.reason, reasonRe, '拒绝原因: ' + r.reason)
  }
})

test('v0.9.1 路径校验: 拒绝 .. 路径穿越', () => {
  const bad = [
    '..\\..\\..\\..\\Windows\\Temp\\evil-model',
    '../../etc/passwd',
    'D:\\工作区\\..\\..\\Windows',
    'assets/../../outside',
  ]
  for (const value of bad) {
    const r = validateConfigPath('rerankModelDir', value)
    assert.equal(r.ok, false, '应拒绝穿越路径: ' + value)
    assert.match(r.reason, /\.\./u, '拒绝原因应提到 ..: ' + r.reason)
  }
})

test('v0.9.1 路径校验: 拒绝盘符根与文件系统根', () => {
  for (const value of ['D:\\', 'C:\\', 'E:/']) {
    const r = validateConfigPath('dataDir', value)
    assert.equal(r.ok, false, '应拒绝盘符根: ' + value)
  }
})

test('v0.9.1 路径校验: 用户自定义绝对路径仍然可用（不能破坏合法用法）', () => {
  const good = [
    'D:\\工作区\\lengjing-bench22\\rb_run\\data',
    'D:\\工作区\\插件调试\\记忆库',
    'E:\\memory',
    'assets/models',          // 相对路径：解析到当前工作目录，仍然允许
    'C:\\Users\\me\\Desktop\\mem',
  ]
  for (const value of good) {
    const r = validateConfigPath('dataDir', value)
    assert.equal(r.ok, true, '合法路径被拒: ' + value + '（' + (r.reason || '') + '）')
    assert.equal(r.value, value, '合法值必须**原样**返回，不得静默改写: ' + value)
  }
})

test('v0.9.1 路径校验: 空值放行（空 = 用默认目录，既有语义）', () => {
  for (const value of ['', '   ', undefined, null]) {
    const r = validateConfigPath('dataDir', value)
    assert.equal(r.ok, true)
    assert.equal(r.value, '')
  }
})

// 断言弱化修复（AUDIT-ROUND5 §R5）：这条原来断的是「源码里出现过 validateConfigPath 这个名字」。
// 它抓不住最危险的漏洞形态 —— 调用了却忽略返回值（`if (!check.ok)` 被改坏 / 校验挪到别处），
// 那时源码里名字还在，测试照样绿，而面板照样能把 dataDir 指到 System32。
// 行为断言已搬到 test/v0914-path-guard-behavior.test.js（真挂插件、真发 POST、真看回滚）。
// 这里只保留一条**结构性守卫**：确认实现仍在 index.js 里、仍按 PATH_CONFIG_KEYS 遍历。
// 它不是行为判据，只是「别把整段校验删了还让行为测试用别的方式蒙过去」的补充。
test('v0.9.1 路径校验: applyPatch 仍按 PATH_CONFIG_KEYS 遍历校验（行为断言见 v0914）', () => {
  const start = indexSource.indexOf('const applyPatch = (patch) => {')
  assert.ok(start > 0, 'index.js 里应有 applyPatch')
  const body = indexSource.slice(start, indexSource.indexOf('\n  }\n', start))
  assert.match(body, /for \(const key of keys\)/u, 'applyPatch 应逐个字段检查')
  assert.match(body, /PATH_CONFIG_KEYS\.includes\(key\)/u, 'applyPatch 应只校验路径类的键')
})

test('v0.9.1 路径校验: 启动期 rawConfig 与 panel.json 两侧都要校验', () => {
  const calls = indexSource.match(/sanitizePathConfig\(cfg, log\)/gu) || []
  assert.ok(calls.length >= 2, '启动期应校验两次（rawConfig + panel.json），实际 ' + calls.length + ' 次')
})

test('v0.9.1 定时器: 两个 Promise.race 的超时定时器都 unref（与其余 8 处一致）', () => {
  const bare = indexSource.match(/new Promise\(\(r\) => setTimeout\(/gu) || []
  assert.equal(bare.length, 0, '不应再有没有 unref 的 race 定时器')
  const unrefd = indexSource.match(/if \(t && typeof t\.unref === 'function'\) t\.unref\(\)/gu) || []
  assert.equal(unrefd.length, 2, '应恰好两处（warmMs=2000 与 budgetMs=80）race 定时器补了 unref，实际 ' + unrefd.length)
})
