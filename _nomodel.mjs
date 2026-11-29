import { ensureAssets } from './src/assets.js'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const t0 = Date.now()
const dir = await mkdtemp(join(tmpdir(), 'cm-nomodel-'))
// autoDownload=false：模拟「没有模型也没有网络」的最坏情况
const r = await ensureAssets({ pluginDir: dir, dataDir: dir, autoDownload: false })
console.log('耗时:', Date.now() - t0, 'ms')
console.log('ok:', r.ok, 'code:', r.code, 'reason:', r.reason)
console.log('missing:', (r.missing || []).slice(0, 3))