import test from 'node:test'
import assert from 'node:assert/strict'
import { isRuntimeSnapshotText } from '../index.js'

test('runtime snapshot filter: skips DSH/MNEMON context, keeps real user query', () => {
  const snapshots = [
    'Time sampled while preparing turn 19, step 2: 2026-10-24T11:48:47+08:00[Asia/Macau]',
    'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.',
    'MNEMON RUNTIME MEMORY SNAPSHOT\nRevision: abc',
    '[MNEMON] search docs',
    'Contents of USER.md\n...',
    'Current working directory: "D:\\DeepSeek\\工作区"',
  ]
  for (const text of snapshots) assert.equal(isRuntimeSnapshotText(text), true, text.slice(0, 40))
  assert.equal(isRuntimeSnapshotText('我喜欢喝什么？'), false)
  assert.equal(isRuntimeSnapshotText('记住我喜欢喝乌龙茶'), false)
})
