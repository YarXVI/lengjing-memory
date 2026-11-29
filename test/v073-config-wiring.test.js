// v0.7.3: 配置接线静态一致性 —— 永久堵住「读取了但从未声明」这一类缺陷。
//
// 由来：KIMI 体检 P1-1 实测 —— `index.js` 读 `cfg.embedMinSimNpu`，但 DEFAULTS 与面板都没声明它，
// 导致 NPU 源下 minSim 为 undefined，工具检索回退 0.44、记忆块渲染回退 0.40（同一来源两个阈值）。
// 默认 embedPrefer='local' 时永不触发，所以 322 项单测全绿 —— 这类缺陷单测天然抓不到。
//
// 本测试不测行为，只测「声明的真值表」与「实际引用」是否闭合：
//   1. 所有 cfg.* 引用键必须在 DEFAULTS 里声明
//   2. 所有面板字段必须在 DEFAULTS 里声明
//   3. DEFAULTS 里不应该有从未被引用的死键（提示，不算失败）

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULTS } from '../index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..')
const indexSource = fs.readFileSync(path.join(pluginRoot, 'index.js'), 'utf8')
const panelSource = fs.readFileSync(path.join(pluginRoot, 'src', 'panel.js'), 'utf8')

/** 从源码里抓出所有 `cfg.xxx` 引用键。 */
function referencedKeys(source) {
  const keys = new Set()
  for (const match of source.matchAll(/cfg(?:\?\.)?\.([A-Za-z0-9_]+)/gu)) keys.add(match[1])
  return keys
}

/** 从面板源码里抓出所有 `field('key', ...)` 声明的字段键。 */
function panelFieldKeys(source) {
  const keys = []
  for (const match of source.matchAll(/field\('([A-Za-z0-9_]+)'/gu)) keys.push(match[1])
  return keys
}

test('v0.7.3 wiring: 所有 cfg.* 引用键都必须在 DEFAULTS 里声明', () => {
  const declared = new Set(Object.keys(DEFAULTS))
  const missing = [...referencedKeys(indexSource)].filter((key) => !declared.has(key)).sort()
  assert.deepEqual(missing, [], '被读取但从未声明的配置键: ' + missing.join(', '))
})

test('v0.7.3 wiring: 所有面板字段都必须在 DEFAULTS 里声明', () => {
  const declared = new Set(Object.keys(DEFAULTS))
  const missing = panelFieldKeys(panelSource).filter((key) => !declared.has(key)).sort()
  assert.deepEqual(missing, [], '面板暴露但从未声明的配置键: ' + missing.join(', '))
})

test('v0.7.3 wiring: embedMinSimNpu 已声明且是 NPU 标定值（P1-1 回归）', () => {
  // 这条例单独钉住 P1-1：一旦有人再把它删掉，测试立刻红。
  assert.ok(Object.hasOwn(DEFAULTS, 'embedMinSimNpu'), 'embedMinSimNpu 必须出现在 DEFAULTS 里')
  assert.equal(typeof DEFAULTS.embedMinSimNpu, 'number')
  assert.ok(DEFAULTS.embedMinSimNpu > 0 && DEFAULTS.embedMinSimNpu <= 1, '阈值必须在 (0,1] 内')
  // NPU 尺度应与 embedMinSim 同源（工具路径的回退值），而不是本地小模型的 embedMinSimLocal。
  assert.equal(DEFAULTS.embedMinSimNpu, DEFAULTS.embedMinSim, 'NPU 阈值应与 embedMinSim 一致')
  assert.notEqual(DEFAULTS.embedMinSimNpu, DEFAULTS.embedMinSimLocal, 'NPU 与本地小模型是两个尺度，不应相同')
})

test('v0.7.3 wiring: DEFAULTS 里没有从未被引用的死键', () => {
  const referenced = referencedKeys(indexSource)
  const orphans = Object.keys(DEFAULTS).filter((key) => !referenced.has(key)).sort()
  assert.deepEqual(orphans, [], '声明了但从未被读取的配置键: ' + orphans.join(', '))
})
