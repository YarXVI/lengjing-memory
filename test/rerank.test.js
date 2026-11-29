import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadRerankTokenizer } from '../src/rerank-tokenizer.js'
import { createReranker, rerankHits, buildRerankQuery, DEFAULT_RERANK_MODEL } from '../src/rerank.js'
import { RERANK_MODEL, checkRerankModel, locateRerankModel, ensureRerankModel } from '../src/assets.js'
import { PANEL_FIELDS } from '../src/panel.js'
import { apply } from '../index.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN_DIR = join(HERE, '..')
const RUNTIME_DIR = join(PLUGIN_DIR, 'runtime', 'ort')

// 精排模型不进插件包（≈280MB）：优先用环境变量指到本地目录，其次看完整包布局，
// 再退回「用户级共享缓存」（<legacy>/assets，所有 run 共用一份，见 v0.9.2），
// 最后兜底选型评测时下载的开发目录。都没有 → 真实打分用例 skip，其余用例照跑。
const RERANK_MODEL_CANDIDATES = [
  process.env.CM_RERANK_MODEL_DIR || '',
  join(PLUGIN_DIR, 'models', RERANK_MODEL.name),
  join(PLUGIN_DIR, 'assets', 'models', RERANK_MODEL.name),
  join(homedir(), '.dsh', 'companion-memory', 'assets', 'models', RERANK_MODEL.name),
  'D:/工作区/memory-research/_rerank/models/jina-reranker-v2-base-multilingual',
].filter(Boolean)
const RERANK_MODEL_DIR = RERANK_MODEL_CANDIDATES.find((dir) => checkRerankModel({ modelDir: dir }).ok) || ''
const HAS_RERANK_ASSETS = Boolean(RERANK_MODEL_DIR) && existsSync(join(RUNTIME_DIR, 'ort.node.min.mjs'))

/** 最小 Unigram tokenizer.json：Metaspace + 句对模板，用来在无资产时验证分词逻辑。 */
function syntheticUnigramTokenizer() {
  return {
    normalizer: null,
    pre_tokenizer: { type: 'Metaspace', replacement: '\u2581', add_prefix_space: true, split: true },
    decoder: { type: 'Metaspace', replacement: '\u2581', add_prefix_space: true, split: true },
    model: {
      type: 'Unigram',
      unk_id: 3,
      byte_fallback: false,
      vocab: [
        ['<s>', 0],
        ['<pad>', 0],
        ['</s>', 0],
        ['<unk>', 0],
        ['\u2581he', -1],
        ['llo', -1],
        ['\u2581', -2],
        ['你', -2],
        ['好', -2],
        ['\u2581world', -1],
        ['中', -2],
        ['文', -2],
      ],
    },
    post_processor: {
      type: 'TemplateProcessing',
      single: [{ SpecialToken: { id: '<s>', type_id: 0 } }, { Sequence: { id: 'A', type_id: 0 } }, { SpecialToken: { id: '</s>', type_id: 0 } }],
      pair: [
        { SpecialToken: { id: '<s>', type_id: 0 } },
        { Sequence: { id: 'A', type_id: 0 } },
        { SpecialToken: { id: '</s>', type_id: 0 } },
        { SpecialToken: { id: '</s>', type_id: 0 } },
        { Sequence: { id: 'B', type_id: 0 } },
        { SpecialToken: { id: '</s>', type_id: 0 } },
      ],
    },
    added_tokens: [
      { id: 0, content: '<s>' },
      { id: 1, content: '<pad>' },
      { id: 2, content: '</s>' },
      { id: 3, content: '<unk>' },
    ],
  }
}

async function writeSyntheticTokenizer(dir, json = syntheticUnigramTokenizer()) {
  await mkdir(dir, { recursive: true })
  const target = join(dir, 'tokenizer.json')
  await writeFile(target, JSON.stringify(json), 'utf8')
  return target
}

test('rerank-tokenizer: Unigram + Metaspace 切分与 Viterbi 打分符合预期', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-rerank-tok-'))
  try {
    const path = await writeSyntheticTokenizer(dir)
    const tok = loadRerankTokenizer(path, { maxLength: 64 })
    // Metaspace 会在词首补 ▁；Viterbi 选总分最高的切分（不是贪心最长）
    assert.deepEqual(tok.encodeText('hello'), [4, 5])
    assert.deepEqual(tok.encodeText('hello world'), [4, 5, 9])
    assert.deepEqual(tok.encodeText('你好'), [6, 7, 8])
    assert.equal(tok.info.hasPairTemplate, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rerank-tokenizer: 句对模板拼出 <s> A </s> </s> B </s> 与 attention mask', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-rerank-tok-'))
  try {
    const path = await writeSyntheticTokenizer(dir)
    const tok = loadRerankTokenizer(path, { maxLength: 64 })
    const { inputIds, attentionMask, typeIds } = tok.encodePairs([['你好', 'hello world'], ['hello', '你好']])
    assert.deepEqual(inputIds[0], [0, 6, 7, 8, 2, 2, 4, 5, 9, 2])
    assert.deepEqual(attentionMask[0], [1, 1, 1, 1, 1, 1, 1, 1, 1, 1])
    assert.deepEqual(typeIds[0], new Array(10).fill(0))
    // 两行等长 → 直接对齐
    assert.equal(inputIds[1].length, inputIds[0].length)
    // 空文档仍要保留句对模板里的 </s>（不能退化成单序列模板）
    const empty = tok.encodePairs([['你好', '']])
    assert.deepEqual(empty.inputIds[0], [0, 6, 7, 8, 2, 2, 2])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rerank-tokenizer: longest_first 截断到 maxLength 并右填充', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-rerank-tok-'))
  try {
    const path = await writeSyntheticTokenizer(dir)
    const tok = loadRerankTokenizer(path, { maxLength: 8, padId: 1 })
    const { inputIds, attentionMask } = tok.encodePairs([['你好', 'hello world']])
    assert.equal(inputIds[0].length, 8)
    assert.equal(inputIds[0][0], 0, '以 <s> 开头')
    assert.equal(inputIds[0].filter((id) => id === 2).length, 3, '句对模板 3 个 </s> 都保留')
    // 未完成任务时也允许 padding 行更短 —— 只要长度 <= maxLength
    const shorter = tok.encodePairs([['hello', 'hello']])
    assert.ok(shorter.inputIds[0].length <= 8)
    assert.deepEqual(attentionMask[0], inputIds[0].map(() => 1))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rerank-tokenizer: 非 Unigram（WordPiece）分词器明确报错，不做静默错算', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-rerank-tok-'))
  try {
    const wordpiece = {
      model: { type: 'WordPiece', vocab: { '[UNK]': 0, '[CLS]': 1, '[SEP]': 2, hello: 3 } },
      normalizer: { type: 'BertNormalizer', clean_text: true, handle_chinese_chars: true, lowercase: true },
      pre_tokenizer: { type: 'BertPreTokenizer' },
    }
    const path = await writeSyntheticTokenizer(dir, wordpiece)
    assert.throws(() => loadRerankTokenizer(path), /Unigram|unsupported/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

function fakeHits(texts) {
  return texts.map((text, index) => ({ item: { id: 'm' + index, summary: text }, score: 1 - index * 0.1 }))
}

test('rerankHits: 按分数重排，同分保持原顺序，topN 之外的尾部原样保留', async () => {
  const hits = fakeHits(['甲', '乙', '丙', '丁', '戊'])
  const seen = []
  const reranker = {
    async scorePairs(query, docs) {
      seen.push({ query, docs })
      // 只给前三名打分（topN=3 ⇒ head 3 条），把第 3 条顶到第一
      return [0.1, 0.2, 9.9].slice(0, docs.length)
    },
  }
  const ranked = await rerankHits(reranker, '查询', hits, { topN: 3 })
  assert.deepEqual(ranked.map((h) => h.item.id), ['m2', 'm1', 'm0', 'm3', 'm4'])
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].docs, ['甲', '乙', '丙'])
  assert.equal(ranked.length, hits.length, '重排不增删候选')
})

test('rerankHits: 查询会拼上第一跳命中文本（多跳桥接）', async () => {
  const hits = fakeHits(['成都办公室最近在装修', '无关背景'])
  let captured = null
  const reranker = { async scorePairs(query) { captured = query; return [1, 0] } }
  await rerankHits(reranker, '下周出差要注意什么？', hits, { topN: 10 })
  assert.ok(captured.startsWith('下周出差要注意什么？'))
  assert.ok(captured.includes('成都办公室最近在装修'), '第一跳文本应拼进查询:' + captured)
  assert.equal(buildRerankQuery('原始查询', []), '原始查询', '没有命中时不扩展')
})

test('rerankHits: 少于 2 条候选直接返回，不加载模型', async () => {
  let called = 0
  const reranker = { async scorePairs() { called += 1; return [] } }
  assert.deepEqual(await rerankHits(reranker, 'q', [], { topN: 10 }), [])
  assert.deepEqual(await rerankHits(reranker, 'q', fakeHits(['唯一']), { topN: 10 }), fakeHits(['唯一']))
  assert.equal(called, 0)
})

test('rerankHits: 底层打分抛错时向上抛（由 index.js 静默降级）', async () => {
  const reranker = { async scorePairs() { throw new Error('boom') } }
  await assert.rejects(() => rerankHits(reranker, 'q', fakeHits(['a', 'b']), { topN: 10 }), /boom/)
})

test('createReranker: 模型目录缺失时给出可降级错误', async () => {
  const missing = join(tmpdir(), 'cm-rerank-missing-' + Date.now())
  await assert.rejects(
    () => createReranker({ runtimeDir: RUNTIME_DIR, modelDir: missing }),
    /rerank|not found|unreadable|ENOENT/i,
  )
})

test('createReranker: tokenizer 不是 Unigram 时报错而不是算错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-rerank-badtok-'))
  try {
    const wordpiece = {
      model: { type: 'WordPiece', vocab: { '[UNK]': 0 } },
      normalizer: null,
      pre_tokenizer: null,
    }
    const tokPath = join(dir, 'tokenizer.json')
    await writeFile(tokPath, JSON.stringify(wordpiece), 'utf8')
    await mkdir(join(dir, 'onnx'), { recursive: true })
    await writeFile(join(dir, 'onnx', 'model_int8.onnx'), 'not-a-real-model', 'utf8')
    await assert.rejects(
      () => createReranker({ runtimeDir: RUNTIME_DIR, modelDir: dir }),
      /Unigram|tokenizer/i,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('assets: 精排模型 manifest 齐全且 checkRerankModel 能识别缺失', () => {
  assert.equal(RERANK_MODEL.name, DEFAULT_RERANK_MODEL)
  assert.ok(RERANK_MODEL.files.length >= 2)
  for (const file of RERANK_MODEL.files) {
    assert.ok(file.size > 0, file.name + ' 应有大小')
    assert.match(file.sha256, /^[0-9a-f]{64}$/, file.name + ' 应有 sha256')
  }
  const missing = checkRerankModel({ modelDir: join(tmpdir(), 'cm-rerank-none-' + Date.now()) })
  assert.equal(missing.ok, false)
  assert.ok(missing.missing.length >= 1)
  assert.equal(checkRerankModel({}).ok, false)
  assert.equal(locateRerankModel({}).ok, false)
})

test('assets: ensureRerankModel 关闭自动下载时返回 unavailable（不阻塞调用方）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-rerank-assets-'))
  try {
    const result = await ensureRerankModel({ dataDir: dir, autoDownload: false })
    assert.equal(result.ok, false)
    assert.equal(result.source, 'unavailable')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('assets: ensureRerankModel 下载失败时返回 ok:false 而不抛错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cm-rerank-assets-'))
  try {
    const result = await ensureRerankModel({
      dataDir: dir,
      autoDownload: true,
      fetchImpl: async () => { throw new Error('network down') },
    })
    assert.equal(result.ok, false)
    assert.equal(result.source, 'unavailable')
    assert.match(String(result.reason), /network down|size mismatch|sha256/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('panel: 精排四个配置项已注册且有合理范围', () => {
  const byKey = new Map(PANEL_FIELDS.map((f) => [f.key, f]))
  for (const key of ['rerankEnabled', 'rerankTopN', 'rerankTimeoutMs', 'rerankModelDir']) {
    assert.ok(byKey.has(key), '缺少配置项 ' + key)
    assert.equal(byKey.get(key).section, 'extraction')
  }
  assert.equal(byKey.get('rerankEnabled').type, 'bool')
  assert.equal(byKey.get('rerankTopN').type, 'int')
  assert.ok(byKey.get('rerankTopN').min >= 2)
  assert.equal(byKey.get('rerankTimeoutMs').type, 'int')
  assert.equal(byKey.get('rerankModelDir').type, 'str')
})

test('plugin: rerankEnabled=true 但模型缺失时检索结果与关闭时一致（静默降级）', async () => {
  const dirOff = await mkdtemp(join(tmpdir(), 'cm-rerank-off-'))
  const dirOn = await mkdtemp(join(tmpdir(), 'cm-rerank-on-'))
  const mkCtx = () => {
    const handlers = new Map()
    const tools = []
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      tools: { register(def) { tools.push(def); return () => {} } },
      on(event, fn) { const list = handlers.get(event) || []; list.push(fn); handlers.set(event, list); return () => {} },
      effect(fn) { return fn() },
      inject(_deps, cb) { return cb(this) },
      emit(event, ...args) { for (const fn of handlers.get(event) || []) fn(...args) },
      registeredTools: tools,
    }
    return ctx
  }
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  try {
    const run = async (dataDir, extraConfig) => {
      const ctx = mkCtx()
      apply(ctx, {
        dataDir,
        autoIngest: false,
        agentInstructions: false,
        embedEnabled: false,
        embedAutoDiscover: false,
        assetsAutoDownload: false,
        ...extraConfig,
      })
      await wait(60)
      const remember = ctx.registeredTools.find((t) => t.name === 'memory_remember')
      await remember.execute({ content: '成都办公室最近在装修，只有两个工位可用。', type: 'semantic' })
      await remember.execute({ content: '我下周去成都出差三天。', type: 'episodic' })
      const search = ctx.registeredTools.find((t) => t.name === 'memory_search')
      const result = await search.execute({ query: '下周出差要注意什么？', k: 5 })
      // id 里带时间戳、两个 store 各自生成，没法跨实例比较；比摘要顺序即可。
      return result.results.map((r) => r.summary)
    }
    const off = await run(dirOff, { rerankEnabled: false })
    const on = await run(dirOn, { rerankEnabled: true, assetsAutoDownload: false })
    assert.ok(off.length >= 1)
    assert.deepEqual(on, off, '模型缺失时精排必须静默跳过，不能改变原排序')
  } finally {
    await rm(dirOff, { recursive: true, force: true })
    await rm(dirOn, { recursive: true, force: true })
  }
})

test('rerank: 真实模型打分（需要本地模型资产）', { skip: !HAS_RERANK_ASSETS && '未找到精排模型资产（设置 CM_RERANK_MODEL_DIR）' }, async () => {
  const reranker = await createReranker({ runtimeDir: RUNTIME_DIR, modelDir: RERANK_MODEL_DIR, maxLength: 128 })
  const scores = await reranker.scorePairs('搬楼后有什么影响？新楼在科技园，通勤要多四十分钟。', [
    '新楼在科技园，通勤要多四十分钟。',
    '上周把阳台改成了小书房。',
    '邻居家的狗一直在叫。',
  ])
  assert.equal(scores.length, 3)
  for (const score of scores) assert.equal(typeof score, 'number')
  assert.ok(scores[0] > scores[1], '相关文档应高于无关背景: ' + scores.join(', '))
  assert.ok(scores[0] > scores[2], '相关文档应高于无关背景: ' + scores.join(', '))
  // 确定性：同一输入两次打分一致
  const again = await reranker.scorePairs('搬楼后有什么影响？新楼在科技园，通勤要多四十分钟。', [
    '新楼在科技园，通勤要多四十分钟。',
    '上周把阳台改成了小书房。',
    '邻居家的狗一直在叫。',
  ])
  assert.deepEqual(again, scores)
})

test('rerank: 真实模型能把 M05 的第二条事实从第 7 提到前列', { skip: !HAS_RERANK_ASSETS && '未找到精排模型资产（设置 CM_RERANK_MODEL_DIR）' }, async () => {
  const reranker = await createReranker({ runtimeDir: RUNTIME_DIR, modelDir: RERANK_MODEL_DIR, maxLength: 128 })
  // 复刻终验集 M05 的 hybrid 顺序（第 7 名才是需要的那条事实）
  const texts = [
    '我们部门下季度要搬到新楼。',
    '上周把阳台改成了小书房。',
    '电脑风扇最近有点响。',
    '楼下的快递柜晚上十点关门。',
    '会议改到周四下午三点。',
    '今天天气多云转晴，气温 18 度。',
    '新楼在科技园，通勤要多四十分钟。',
    '明天要早起赶高铁。',
    '邻居家的狗一直在叫。',
    '公司年会定在十二月。',
  ]
  const hits = fakeHits(texts)
  const started = performance.now()
  const ranked = await rerankHits(reranker, '搬楼后有什么影响？', hits, { topN: 10, timeoutMs: 10000 })
  const ms = Math.round(performance.now() - started)
  const targetIndex = ranked.findIndex((hit) => hit.item.summary.includes('通勤'))
  assert.ok(targetIndex >= 0 && targetIndex <= 2, '通勤那条应进前 3，实际第 ' + (targetIndex + 1))
  assert.ok(ms < 1500, '10 对精排应 < 1.5s，实际 ' + ms + 'ms')
  console.log('[rerank] 真实模型 10 对耗时 ' + ms + 'ms（WASM）')
})
