// test-helpers.mjs —— 测试临时目录清理（v0.7.6 修复 KIMI v0.7.5 体检 P1-2 的 ENOTEMPTY）
//
// 为什么需要重试：Windows 上后台任务（embed 队列、summary timer、store 的 access flush）
// 可能仍持有目录里的文件句柄，此时 rm(recursive) 会报 ENOTEMPTY/EBUSY。
// 这不是产品缺陷，是测试清理时序问题 —— 但默认并行 npm test 下它会变成真实红。
// 策略：指数退避重试若干次；失败的残留目录留在 temp（不阻塞测试），只在明显异常时才抛。

import fs from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const RETRYABLE = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM', 'EACCES'])

/**
 * 清理临时目录，带退避重试。
 * @param {string} dir
 * @param {{ attempts?: number, baseDelayMs?: number }} [options]
 * @returns {Promise<boolean>} 是否清理干净
 */
export async function cleanupDir(dir, options = {}) {
  const attempts = Number.isFinite(options.attempts) ? options.attempts : 8
  const baseDelay = Number.isFinite(options.baseDelayMs) ? options.baseDelayMs : 25
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      return true
    } catch (error) {
      const code = String((error && error.code) || '')
      if (!RETRYABLE.has(code)) throw error
      if (i === attempts - 1) return false
      await delay(baseDelay * (i + 1))
    }
  }
  return false
}
