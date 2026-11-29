/**
 * rerank-tokenizer.js — zero-dependency SentencePiece/Unigram tokenizer for
 * cross-encoder rerankers (XLM-R family: bge-reranker-base, bge-reranker-v2-m3,
 * jina-reranker-v2, mxbai-rerank, …).
 *
 * 为什么单独一份：src/bert-tokenizer.js 只支持 BERT WordPiece + 单序列；重排模型全是
 * XLM-R（SentencePiece Unigram + Metaspace 预分词）+ 句对（query / document）输入。
 * 这里实现 tokenizers(Rust) 里的对应语义，覆盖本插件会用到的子集：
 *
 *   normalizer      [Sequence] BertNormalizer / Strip / Precompiled / NFKC / Lowercase
 *                   （`Precompiled` 的二进制 charsmap 不复刻，退化为 String.normalize('NFKC')）
 *   pre_tokenizer   Metaspace（add_prefix_space / split / prepend_scheme）、Sequence、
 *                   WhitespaceSplit、null
 *   model           Unigram（Viterbi + fuse_unk + unk 惩罚，等价 tokenizers 的 Lattice）
 *   post_processor  TemplateProcessing 的 single / pair 模板
 *   padding/trunc   right padding；长优先（longest_first）截断到 maxLength
 *
 * 与 tokenizers 0.22 的差异（README/RERANK-REPORT 有实测数字）：
 * - `Precompiled` normalizer 用 NFKC 近似，中文语料的 token id 重合率 >95%，不影响重排排序；
 * - 不处理 `byte_fallback`（本插件用到的三个模型都是 false）。
 *
 * 用法：
 *   import { loadRerankTokenizer } from './rerank-tokenizer.js'
 *   const tok = loadRerankTokenizer('/abs/model/tokenizer.json', { maxLength: 256 })
 *   const { inputIds, attentionMask, typeIds } = tok.encodePairs([['查询', '文档']])
 */

import { readFileSync } from 'node:fs'

const DEFAULT_MAX_LENGTH = 256
/** tokenizers 里 Unigram 的 K_UNK_PENALTY：unk 节点分数 = 全表最低分 - 10 */
const UNK_PENALTY = 10

const METASPACE = '\u2581' // ▁

function codepointsOf(text) {
  return Array.from(text)
}

/**
 * 把 tokenizer.json 的 normalizer 段展开成一串可执行步骤。
 * 未知类型记进 ignored（调用方可以在 info 里暴露），不抛错——重排是可选增强，
 * 分词近似不影响降级路径。
 */
function collectNormalizerSteps(json, steps = [], ignored = []) {
  if (!json) return { steps, ignored }
  const type = json.type
  if (type === 'Sequence') {
    for (const item of json.normalizers || []) collectNormalizerSteps(item, steps, ignored)
    return { steps, ignored }
  }
  if (type === 'Precompiled') {
    // 二进制 charsmap 不复刻：NFKC 覆盖了它主要的全角/兼容字符归一化。
    steps.push({ kind: 'nfkc' })
    return { steps, ignored }
  }
  if (type === 'NFKC') {
    steps.push({ kind: 'nfkc' })
    return { steps, ignored }
  }
  if (type === 'NFD') {
    steps.push({ kind: 'nfd' })
    return { steps, ignored }
  }
  if (type === 'NFC') {
    steps.push({ kind: 'nfc' })
    return { steps, ignored }
  }
  if (type === 'NFKD') {
    steps.push({ kind: 'nfkd' })
    return { steps, ignored }
  }
  if (type === 'Strip') {
    steps.push({ kind: 'strip', left: json.strip_left !== false, right: json.strip_right !== false })
    return { steps, ignored }
  }
  if (type === 'Lowercase') {
    steps.push({ kind: 'lowercase' })
    return { steps, ignored }
  }
  if (type === 'Replace') {
    steps.push({ kind: 'replace', pattern: json.pattern, content: json.content ?? '' })
    return { steps, ignored }
  }
  if (type === 'Prepend') {
    steps.push({ kind: 'prepend', content: json.prepend ?? '' })
    return { steps, ignored }
  }
  if (type === 'Append') {
    steps.push({ kind: 'append', content: json.append ?? '' })
    return { steps, ignored }
  }
  if (type === 'BertNormalizer') {
    // XLM-R 不用这套；保留最小实现，避免混用模型时静默出错。
    steps.push({
      kind: 'bert',
      cleanText: json.clean_text === true,
      handleChineseChars: json.handle_chinese_chars === true,
      lowercase: json.lowercase === true,
    })
    return { steps, ignored }
  }
  ignored.push(String(type))
  return { steps, ignored }
}

function applyNormalizer(text, steps) {
  let out = text
  for (const step of steps) {
    switch (step.kind) {
      case 'nfkc':
        // SentencePiece 的 Precompiled charsmap 会把制表符/换行这类控制空白折成空格，
        // 这里显式补上（纯 NFKC 不动它们，会退化成 <unk>）。
        out = out.normalize('NFKC').replace(/[\t\r\n\v\f\u0085\u2028\u2029]/gu, ' ')
        break
      case 'nfd':
        out = out.normalize('NFD')
        break
      case 'nfc':
        out = out.normalize('NFC')
        break
      case 'nfkd':
        out = out.normalize('NFKD')
        break
      case 'strip':
        if (step.left) out = out.replace(/^\s+/u, '')
        if (step.right) out = out.replace(/\s+$/u, '')
        break
      case 'lowercase':
        out = out.toLowerCase()
        break
      case 'prepend':
        out = step.content + out
        break
      case 'append':
        out = out + step.content
        break
      case 'replace':
        if (step.pattern?.String) {
          out = out.split(step.pattern.String).join(step.content)
        }
        break
      case 'bert': {
        // 简化版：去控制字符、空白归一化、中文逐字加空格（这里只做清理，分词交给 Unigram）
        if (step.cleanText) {
          out = Array.from(out)
            .filter((ch) => {
              const cp = ch.codePointAt(0)
              if (cp === 0 || cp === 0xfffd) return false
              if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return true
              return !/\p{C}/u.test(ch)
            })
            .map((ch) => (/\s/u.test(ch) ? ' ' : ch))
            .join('')
        }
        if (step.lowercase) out = out.toLowerCase()
        break
      }
      default:
        break
    }
  }
  return out
}

/** 把 pre_tokenizer 段展开成步骤。 */
function collectPreTokenizerSteps(json, steps = [], ignored = []) {
  if (!json) return { steps, ignored }
  const type = json.type
  if (type === 'Sequence') {
    for (const item of json.pretokenizers || []) collectPreTokenizerSteps(item, steps, ignored)
    return { steps, ignored }
  }
  if (type === 'Metaspace') {
    steps.push({
      kind: 'metaspace',
      replacement: json.replacement || METASPACE,
      addPrefixSpace: json.add_prefix_space !== false,
      split: json.split === true,
      prependScheme: json.prepend_scheme || (json.add_prefix_space === false ? 'never' : 'always'),
    })
    return { steps, ignored }
  }
  if (type === 'WhitespaceSplit') {
    steps.push({ kind: 'whitespaceSplit' })
    return { steps, ignored }
  }
  if (type === 'BertPreTokenizer') {
    steps.push({ kind: 'bertPre' })
    return { steps, ignored }
  }
  ignored.push(String(type))
  return { steps, ignored }
}

function applyPreTokenizer(text, steps) {
  let words = [text]
  for (const step of steps) {
    const next = []
    for (const word of words) {
      if (word.length === 0) continue
      if (step.kind === 'whitespaceSplit') {
        for (const part of word.split(/\s+/u)) if (part) next.push(part)
        continue
      }
      if (step.kind === 'bertPre') {
        // 空白切分 + 标点独立成词
        let buf = ''
        for (const ch of word) {
          if (/\s/u.test(ch)) {
            if (buf) { next.push(buf); buf = '' }
            continue
          }
          if (/\p{P}/u.test(ch) || /\p{S}/u.test(ch)) {
            if (buf) { next.push(buf); buf = '' }
            next.push(ch)
            continue
          }
          buf += ch
        }
        if (buf) next.push(buf)
        continue
      }
      if (step.kind === 'metaspace') {
        const rep = step.replacement
        let value = word
        const needsPrefix = step.prependScheme === 'always' || (step.prependScheme !== 'never' && step.addPrefixSpace)
        if (needsPrefix && !value.startsWith(rep)) value = rep + value
        value = value.split(' ').join(rep)
        if (!step.split) {
          if (value) next.push(value)
          continue
        }
        // SplitDelimiterBehavior::MergedWithNext：每个词块保留其前面的 ▁
        let current = ''
        for (const ch of value) {
          if (ch === rep) {
            if (current) { next.push(current); current = rep } else { current = rep }
          } else {
            current += ch
          }
        }
        if (current) next.push(current)
        continue
      }
      next.push(word)
    }
    words = next
  }
  return words
}

/** 解析 Unigram 词表：scores + piece → id + 最长 piece 的码点长度（用于 Viterbi 剪枝）。 */
function buildUnigramModel(modelJson) {
  const vocab = modelJson.vocab
  if (!Array.isArray(vocab)) throw new Error('rerank-tokenizer: Unigram model needs [[piece, score], …] vocab')
  const size = vocab.length
  const scores = new Float64Array(size)
  const idOf = new Map()
  let maxPieceChars = 1
  let minScore = Infinity
  for (let id = 0; id < size; id += 1) {
    const entry = vocab[id]
    const piece = entry?.[0]
    const score = Number(entry?.[1])
    if (typeof piece !== 'string') continue
    scores[id] = Number.isFinite(score) ? score : 0
    if (Number.isFinite(score) && score < minScore) minScore = score
    if (!idOf.has(piece)) idOf.set(piece, id)
    const chars = codepointsOf(piece).length
    if (chars > maxPieceChars) maxPieceChars = chars
  }
  if (!Number.isFinite(minScore)) minScore = 0
  const unkId = Number.isInteger(modelJson.unk_id) ? modelJson.unk_id : 0
  return { scores, idOf, size, maxPieceChars, unkId, unkScore: minScore - UNK_PENALTY }
}

const VITERBI_BUDGET = 2000

/** Unigram Viterbi（等价 tokenizers 的 Lattice::populate_nodes + viterbi）。 */
function unigramEncode(chars, model, { maxChars = 2048 } = {}) {
  const limited = chars.length > maxChars ? chars.slice(0, maxChars) : chars
  const n = limited.length
  if (n === 0) return []
  // best[i] = 到达位置 i 的最高累计分；back[i] = { start, id }
  const best = new Float64Array(n + 1).fill(-Infinity)
  const backStart = new Int32Array(n + 1).fill(-1)
  const backId = new Int32Array(n + 1).fill(-1)
  best[0] = 0
  let comparisons = 0
  for (let i = 0; i < n; i += 1) {
    if (best[i] === -Infinity) continue
    const maxLen = Math.min(model.maxPieceChars, n - i)
    for (let len = 1; len <= maxLen; len += 1) {
      comparisons += 1
      if (comparisons > VITERBI_BUDGET * 64) break
      const piece = limited.slice(i, i + len).join('')
      const id = model.idOf.get(piece)
      if (id === undefined) continue
      const score = best[i] + model.scores[id]
      const next = i + len
      if (score > best[next]) {
        best[next] = score
        backStart[next] = i
        backId[next] = id
      }
    }
    // unk 兜底：单字符，分数带惩罚
    const unkScore = best[i] + model.unkScore
    if (unkScore > best[i + 1]) {
      best[i + 1] = unkScore
      backStart[i + 1] = i
      backId[i + 1] = model.unkId
    }
    if (comparisons > VITERBI_BUDGET * 64) break
  }
  if (best[n] === -Infinity) {
    return limited.map(() => model.unkId)
  }
  const ids = []
  let cursor = n
  while (cursor > 0) {
    const start = backStart[cursor]
    const id = backId[cursor]
    if (start < 0) return limited.map(() => model.unkId)
    ids.push(id)
    cursor = start
  }
  ids.reverse()
  // fuse_unk：连续的 unk 合并成一个
  const fused = []
  for (const id of ids) {
    if (fused.length > 0 && id === model.unkId && fused[fused.length - 1] === model.unkId) continue
    fused.push(id)
  }
  return fused
}

function parsePostProcessor(json) {
  if (!json) return null
  if (json.type !== 'TemplateProcessing') return null
  const parseTemplate = (entries) => {
    if (!Array.isArray(entries)) return null
    return entries.map((entry) => {
      if (entry?.SpecialToken) {
        return { kind: 'special', id: entry.SpecialToken.id, typeId: entry.SpecialToken.type_id ?? 0 }
      }
      if (entry?.Sequence) {
        return { kind: 'sequence', which: entry.Sequence.id, typeId: entry.Sequence.type_id ?? 0 }
      }
      throw new Error(`rerank-tokenizer: unsupported template entry ${JSON.stringify(entry)}`)
    })
  }
  return { single: parseTemplate(json.single), pair: parseTemplate(json.pair) }
}

/**
 * 载入 tokenizer.json（Unigram / SentencePiece）。
 *
 * @param {string} jsonPath tokenizer.json 绝对路径
 * @param {{maxLength?: number, padId?: number, padding?: boolean}} [options]
 */
export function loadRerankTokenizer(jsonPath, options = {}) {
  let json
  try {
    json = JSON.parse(readFileSync(jsonPath, 'utf8'))
  } catch (error) {
    throw new Error(`[rerank-tokenizer] cannot read "${jsonPath}": ${error.message}`, { cause: error })
  }
  const modelJson = json.model
  if (!modelJson || modelJson.type !== 'Unigram') {
    throw new Error(`[rerank-tokenizer] unsupported tokenizer model "${modelJson?.type}" (expected Unigram/SentencePiece)`)
  }
  const model = buildUnigramModel(modelJson)
  const { steps: normalizerSteps, ignored: ignoredNormalizers } = collectNormalizerSteps(json.normalizer)
  const { steps: preTokenSteps, ignored: ignoredPreTokenizers } = collectPreTokenizerSteps(json.pre_tokenizer)
  const postProcessor = parsePostProcessor(json.post_processor)
  const unkToken = (modelJson.vocab[model.unkId] || [])[0] || '<unk>'

  // added_tokens：<s>/</s>/<pad> 等需要从词表直接查
  const addedTokens = new Map()
  for (const entry of json.added_tokens || []) {
    if (typeof entry?.id === 'number') addedTokens.set(entry.content, entry.id)
  }
  const specialId = (content) => {
    if (addedTokens.has(content)) return addedTokens.get(content)
    const id = model.idOf.get(content)
    if (id === undefined) throw new Error(`[rerank-tokenizer] special token "${content}" is not in vocab`)
    return id
  }

  const configuredMax = json.truncation?.max_length
  const maxLength = options.maxLength
    ?? (Number.isFinite(configuredMax) ? configuredMax : DEFAULT_MAX_LENGTH)
  if (!Number.isInteger(maxLength) || maxLength <= 0) {
    throw new Error(`[rerank-tokenizer] invalid maxLength ${maxLength}`)
  }
  const paddingEnabled = options.padding !== false
  const padId = options.padId
    ?? addedTokens.get('<pad>')
    ?? addedTokens.get('[PAD]')
    ?? json.padding?.pad_id
    ?? 1

  function encodeText(text) {
    const normalized = applyNormalizer(String(text ?? ''), normalizerSteps)
    const words = applyPreTokenizer(normalized, preTokenSteps)
    const ids = []
    for (const word of words) {
      for (const id of unigramEncode(codepointsOf(word), model)) ids.push(id)
    }
    return ids
  }

  /** 按模板拼一条序列的 ids（不含句对截断）；返回 { ids, typeIds, specialCount }。 */
  function applyTemplate(seqA, seqB, isPair) {
    const template = isPair ? (postProcessor?.pair || postProcessor?.single) : postProcessor?.single
    const ids = []
    const typeIds = []
    let specialCount = 0
    if (!template) {
      // 没有 post_processor：直接拼（不加特殊符号）
      for (const id of seqA) { ids.push(id); typeIds.push(0) }
      for (const id of seqB || []) { ids.push(id); typeIds.push(0) }
      return { ids, typeIds, specialCount: 0 }
    }
    for (const entry of template) {
      if (entry.kind === 'special') {
        ids.push(specialId(entry.id))
        typeIds.push(entry.typeId)
        specialCount += 1
        continue
      }
      const seq = entry.which === 'B' ? seqB : seqA
      for (const id of seq || []) {
        ids.push(id)
        typeIds.push(entry.typeId)
      }
    }
    return { ids, typeIds, specialCount }
  }

  /** longest_first 截断：从较长的一侧丢弃，直到总长 <= limit（ties 丢 B，同 tokenizers）。 */
  function truncatePair(seqA, seqB, limit) {
    const a = seqA.slice()
    const b = seqB ? seqB.slice() : []
    while (a.length + b.length > limit) {
      if (a.length === 0 && b.length === 0) break
      if (a.length > b.length) a.pop()
      else if (b.length > 0) b.pop()
      else a.pop()
    }
    return [a, b.length ? b : null]
  }

  /**
   * 编码句对（cross-encoder 输入）。
   * @param {Array<[string, string]>} pairs
   * @returns {{inputIds: number[][], attentionMask: number[][], typeIds: number[][]}}
   */
  function encodePairs(pairs) {
    if (!Array.isArray(pairs)) throw new TypeError('[rerank-tokenizer] encodePairs expects an array')
    const rows = []
    for (let index = 0; index < pairs.length; index += 1) {
      const pair = pairs[index]
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new TypeError(`[rerank-tokenizer] encodePairs: element ${index} is not a [query, document] pair`)
      }
      const rawA = encodeText(pair[0])
      const rawB = encodeText(pair[1])
      // 先算一次模板，得到特殊符号数量（句对模板即使 B 为空也要保留 </s> 结构）
      const probe = applyTemplate(rawA, rawB, true)
      const budget = Math.max(1, maxLength - probe.specialCount)
      const [seqA, seqB] = truncatePair(rawA, rawB, budget)
      const { ids, typeIds } = applyTemplate(seqA, seqB, true)
      rows.push({ ids, typeIds })
    }
    const batchLength = paddingEnabled
      ? rows.reduce((max, row) => Math.max(max, row.ids.length), 0)
      : 0
    const inputIds = []
    const attentionMask = []
    const typeIds = []
    for (const row of rows) {
      const length = paddingEnabled ? batchLength : row.ids.length
      const ids = new Array(length)
      const mask = new Array(length)
      const types = new Array(length)
      for (let i = 0; i < length; i += 1) {
        if (i < row.ids.length) {
          ids[i] = row.ids[i]
          mask[i] = 1
          types[i] = row.typeIds[i]
        } else {
          ids[i] = padId
          mask[i] = 0
          types[i] = 0
        }
      }
      inputIds.push(ids)
      attentionMask.push(mask)
      typeIds.push(types)
    }
    return { inputIds, attentionMask, typeIds }
  }

  return {
    encodePairs,
    encodeText,
    maxLength,
    padId,
    unkId: model.unkId,
    unkToken,
    vocabSize: model.size,
    info: {
      maxLength,
      padId,
      vocabSize: model.size,
      ignoredNormalizers,
      ignoredPreTokenizers,
      hasPairTemplate: Boolean(postProcessor?.pair),
    },
  }
}

export default { loadRerankTokenizer }
