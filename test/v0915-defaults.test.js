// v091 关键默认值断言 —— 补 AUDIT-ROUND5 §R5 点名的两个零覆盖项：
//   · dynamicCutMode 默认 'off'（无插件级断言）
//   · profileAutoGenerate 默认 true（无断言）
//
// 为什么这两个值值得单独锁死：它们都是**用实测分数换来的**，而且改错的后果是静默的。
//   · dynamicCutMode='off'：'on' 时 dynamicCutAbsFloor=1.0 会把证据砍到 3 行
//     （精排分是 raw logits，真实证据多在 0.5–1.0），M01 实测 45.25 → 51.07；
//   · profileAutoGenerate=true：画像 9 行全量渲染是 M02 +2.42 的来源。
//   两者都不是「偏好」，是标定过的值；有人凭直觉改成 'on'/false，表现只是「分数掉了」，
//   而 run-to-run 噪声（M01 ±2.04 / M02 ±4.14）足以让人把真实退化解释成噪声。
//
// profileAutoGenerate 的隐私边界（用户 2026-11-29 明确拍板「默认 true 就行」）：
//   只要环境里有 OPENAI_BASE_URL，库涨到 300 条就会把整库画像材料外发网关，
//   buildMaterial 只脱敏数字类 PII，人名/住址/病情原样外发。
//   这个默认值是**用户选定的**，不是实现疏忽 —— 要改必须由用户决定，不能靠测试「顺手」改掉。
//   需要不生成画像的场景（A/B、隐私敏感环境）用 BRIDGE_CFG 显式传 profileAutoGenerate:false。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { DEFAULTS } from '../index.js'

const indexSource = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')

test('v091 默认值: dynamicCutMode 默认 off（改成 on 会把证据砍到 3 行，M01 实测 −5.82）', () => {
  assert.equal(DEFAULTS.dynamicCutMode, 'off', 'DEFAULTS.dynamicCutMode 必须保持 off')
  // 而它只在 mode='on' 时才有意义的下限值，也必须留在原位 —— 有人可能顺手把 floor 调小来「配合」开启
  assert.equal(DEFAULTS.dynamicCutAbsFloor, 1.0)
  assert.equal(DEFAULTS.dynamicCutKMin, 3)
  assert.equal(DEFAULTS.dynamicCutKMax, 12)
})

test('v091 默认值: profileAutoGenerate 默认 true（用户 2026-11-29 拍板的 A 方案）', () => {
  assert.equal(DEFAULTS.profileAutoGenerate, true, 'DEFAULTS.profileAutoGenerate 必须保持 true（用户明确选择）')
})

test('v091 默认值: 减法类默认值不能被「顺手调回去」', () => {
  // 这几个都是「减负」动作换来的分数，同属交接文档 §7 坑 5「减法优于加法」。
  assert.equal(DEFAULTS.relatedMemoryMaxLines, 0, '不限制关联记忆行数（实测限行是负收益）')
  assert.equal(DEFAULTS.profileMaxLines, 0, '画像全量渲染 9 行（+2.34 的来源）')
  assert.equal(DEFAULTS.rerankEnabled, true)
})

test('v091 默认值: dynamicCutMode 的消费处对空值回落到 DEFAULTS（R4 修复不得回退）', () => {
  // R4 的病灶：DEFAULTS 改成了 'off'，但消费处写的是 String(cfg.dynamicCutMode || 'on')
  // —— 配置里写空字符串（手写 panel.json / 旧配置迁移）就会把动态截断意外打开。
  // 这是**结构性守卫**（行为等价于「空值走 DEFAULTS」），真正的行为验证需要真实精排模型，
  // 单测里跑不起；这里锁住的是「回退分支必须存在且指向 DEFAULTS，而不是硬编码 'on'」。
  const segment = indexSource.slice(
    indexSource.indexOf('const dynamicCutModeRaw = cfg.dynamicCutMode'),
    indexSource.indexOf('const cutOn =')
  )
  assert.ok(segment.length > 0, '应能找到 dynamicCutMode 的解析段')
  assert.match(segment, /DEFAULTS\.dynamicCutMode/u, '空值必须回落到 DEFAULTS.dynamicCutMode')
  assert.ok(!/['"]on['"]/u.test(segment), "回落目标里不得再出现硬编码 'on'")

  // 另一条同类修复：dynamicCutMode 与 rerankEnabled 的 flag 依赖校验必须还在。
  // 关掉精排却没有分数，截断会退化成「无分数→前 kMax」，是典型的静默失效。
  assert.match(indexSource, /if \(cfg\.dynamicCutMode !== 'off' && !cfg\.rerankEnabled\) \{/u, 'flag 依赖校验必须保留')
})
