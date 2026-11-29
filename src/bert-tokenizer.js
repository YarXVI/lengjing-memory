/**
 * bert-tokenizer.js — zero-dependency BERT WordPiece tokenizer (pure ESM, Node 22+).
 *
 * Reproduces the exact behaviour of HuggingFace `tokenizers` for the BERT-family
 * tokenizer shipped with BAAI/bge-small-zh-v1.5:
 *
 *   normalizer      BertNormalizer(clean_text, handle_chinese_chars, strip_accents=null, lowercase=false)
 *   pre_tokenizer   BertPreTokenizer (split on whitespace + Unicode punctuation, delimiters isolated/removed)
 *   model           WordPiece (vocab, unk_token=[UNK], continuing_subword_prefix="##", max_input_chars_per_word=100)
 *   post_processor  TemplateProcessing(single = [CLS] $A [SEP], all type_id 0)
 *   padding/trunc  truncation max_length (512 default), right; padding to the longest row in the batch, pad_id 0
 *
 * Expected values were produced with Python tokenizers 0.22:
 *
 *   from tokenizers import Tokenizer
 *   tok = Tokenizer.from_file("models/bge-small-zh-v1.5/tokenizer.json")
 *   tok.enable_truncation(max_length=512)
 *   tok.enable_padding(pad_id=0, pad_token="[PAD]")
 *   enc = tok.encode_batch(["..."])[0]
 *   enc.ids, enc.attention_mask, enc.type_ids
 *
 * Usage:
 *
 *   import { loadBertTokenizer } from './bert-tokenizer.js';
 *   const tok = loadBertTokenizer('/abs/path/to/tokenizer.json');
 *   const { inputIds, attentionMask, typeIds } = tok.encode(['你好', 'hello']);
 *
 * Notes / limitations (intentional, matches the shipped model):
 * - Only the `single` template of TemplateProcessing is used (this tokenizer has no pairs).
 * - `AddedToken` matching is implemented for the shipped tokenizer.json: special tokens are
 *   matched verbatim before normalisation (normalized:false, single_word:false, no strip flags).
 */

import { readFileSync } from 'node:fs';

const DEFAULT_MAX_LENGTH = 512;
const DEFAULT_MAX_INPUT_CHARS_PER_WORD = 100;

// Unicode White_Space property (same set as Rust's char::is_whitespace()).
function isWhitespaceCodePoint(cp) {
  return (
    cp === 0x20 ||
    (cp >= 0x09 && cp <= 0x0d) ||
    cp === 0x85 ||
    cp === 0xa0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000
  );
}

// Unicode "control/format/...": category C* (the Cc and Cf sets the model's clean_text drops).
// Tab, LF and CR are explicitly preserved by BertNormalizer.
const UNICODE_CATEGORY_C = /\p{C}/u;

function isControlCodePoint(cp, ch) {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return false;
  return UNICODE_CATEGORY_C.test(ch);
}

const CJK_RANGES = [
  [0x4e00, 0x9fff],
  [0x3400, 0x4dbf],
  [0x20000, 0x2a6df],
  [0x2a700, 0x2b73f],
  [0x2b740, 0x2b81f],
  [0x2b820, 0x2ceaf],
  [0xf900, 0xfaff],
  [0x2f800, 0x2fa1f],
];

function isChineseChar(codePoint) {
  for (const [lo, hi] of CJK_RANGES) {
    if (codePoint >= lo && codePoint <= hi) return true;
  }
  return false;
}

const UNICODE_PUNCTUATION = /\p{P}/u;

function isPunctuationChar(ch) {
  const cp = ch.codePointAt(0);
  // ASCII symbol/punctuation ranges used by BERT (`!-/`, `:-@`, `[-``, `{-~`).
  if (
    (cp >= 0x21 && cp <= 0x2f) ||
    (cp >= 0x3a && cp <= 0x40) ||
    (cp >= 0x5b && cp <= 0x60) ||
    (cp >= 0x7b && cp <= 0x7e)
  ) {
    return true;
  }
  if (cp < 0x80) return false;
  return UNICODE_PUNCTUATION.test(ch);
}

function normalizeText(text, normalizer) {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (normalizer.cleanText) {
      if (cp === 0 || cp === 0xfffd) continue;
      if (isControlCodePoint(cp, ch)) continue;
      out += isWhitespaceCodePoint(cp) ? ' ' : ch;
    } else {
      out += ch;
    }
  }
  if (normalizer.handleChineseChars) {
    let spaced = '';
    for (const ch of out) {
      if (isChineseChar(ch.codePointAt(0))) spaced += ` ${ch} `;
      else spaced += ch;
    }
    out = spaced;
  }
  if (normalizer.stripAccents) {
    // NFD + drop combining marks, approximating tokenizers' strip_accents.
    out = out.normalize('NFD').replace(/\p{M}/gu, '');
  }
  if (normalizer.lowercase) out = out.toLowerCase();
  return out;
}

function preTokenize(normalized) {
  const words = [];
  let buf = '';
  for (const ch of normalized) {
    const cp = ch.codePointAt(0);
    if (isWhitespaceCodePoint(cp)) {
      if (buf) {
        words.push(buf);
        buf = '';
      }
      continue;
    }
    if (isPunctuationChar(ch)) {
      if (buf) {
        words.push(buf);
        buf = '';
      }
      words.push(ch); // delimiters are isolated into their own token
      continue;
    }
    buf += ch;
  }
  if (buf) words.push(buf);
  return words;
}

function buildNormalizer(json) {
  if (!json) return { cleanText: false, handleChineseChars: false, stripAccents: false, lowercase: false };
  if (json.type !== 'BertNormalizer') {
    throw new Error(`bert-tokenizer: unsupported normalizer type "${json.type}"`);
  }
  const lowercase = json.lowercase === true;
  return {
    cleanText: json.clean_text === true,
    handleChineseChars: json.handle_chinese_chars === true,
    // `null` falls back to `lowercase`, exactly like tokenizers' BertNormalizer.
    stripAccents: json.strip_accents === null || json.strip_accents === undefined ? lowercase : json.strip_accents === true,
    lowercase,
  };
}

function buildAddedTokens(json, vocabIndex) {
  const added = Array.isArray(json) ? json : [];
  return added
    .map((t) => {
      const id = vocabIndex.get(t.content);
      if (id === undefined) return null;
      return {
        content: t.content,
        id,
        singleWord: t.single_word === true,
        lstrip: t.lstrip === true,
        rstrip: t.rstrip === true,
        normalized: t.normalized === true,
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.content.length - a.content.length);
}

function isWordChar(ch) {
  if (!ch) return false;
  return /[\p{L}\p{N}]/u.test(ch);
}

/**
 * Split raw text on verbatim added-token matches, before any normalisation.
 * Returns an ordered list of segments: { text } or { addedToken }.
 */
function splitAddedTokens(text, addedTokens) {
  if (addedTokens.length === 0) return [{ text }];
  const segments = [];
  const matchesAt = (index) => {
    for (const token of addedTokens) {
      if (!text.startsWith(token.content, index)) continue;
      if (token.singleWord) {
        const before = index > 0 ? text[index - 1] : undefined;
        const after = index + token.content.length < text.length ? text[index + token.content.length] : undefined;
        if (isWordChar(before) || isWordChar(after)) continue;
      }
      return token;
    }
    return null;
  };
  let i = 0;
  let pending = '';
  while (i < text.length) {
    const token = matchesAt(i);
    if (token) {
      if (token.lstrip) pending = pending.replace(/\s+$/u, '');
      if (pending) {
        segments.push({ text: pending });
        pending = '';
      }
      segments.push({ addedToken: token });
      i += token.content.length;
      if (token.rstrip) {
        while (i < text.length && isWhitespaceCodePoint(text.codePointAt(i))) i += text[i].length;
      }
      continue;
    }
    pending += text[i];
    i += 1;
  }
  if (pending) segments.push({ text: pending });
  return segments;
}

function buildPostProcessor(json, vocabIndex) {
  if (!json) return { type: 'none', single: [] };
  if (json.type !== 'TemplateProcessing') {
    throw new Error(`bert-tokenizer: unsupported post_processor type "${json.type}"`);
  }
  const resolveSpecialId = (content) => {
    const special = json.special_tokens?.[content];
    if (special && Array.isArray(special.ids) && special.ids.length > 0) return special.ids[0];
    const id = vocabIndex.get(content);
    if (id === undefined) throw new Error(`bert-tokenizer: unknown special token "${content}"`);
    return id;
  };
  const single = (json.single ?? []).map((entry) => {
    if (entry.SpecialToken) {
      return { kind: 'special', content: entry.SpecialToken.id, typeId: entry.SpecialToken.type_id ?? 0, tokenId: resolveSpecialId(entry.SpecialToken.id) };
    }
    if (entry.Sequence) {
      if (entry.Sequence.id !== 'A') throw new Error('bert-tokenizer: only single-sequence (A) templates are supported');
      return { kind: 'sequence', typeId: entry.Sequence.type_id ?? 0 };
    }
    throw new Error(`bert-tokenizer: unsupported template entry ${JSON.stringify(entry)}`);
  });
  return { type: 'template', single };
}

/**
 * Load a tokenizer from a parsed `tokenizer.json` object.
 *
 * @param {object} json parsed tokenizer.json
 * @param {{maxLength?: number, padId?: number, padTypeId?: number, padding?: boolean}} [options]
 */
export function loadBertTokenizerFromJSON(json, options = {}) {
  if (!json || typeof json !== 'object') throw new TypeError('bert-tokenizer: tokenizer JSON must be an object');
  const modelJson = json.model;
  if (!modelJson || typeof modelJson !== 'object') throw new Error('bert-tokenizer: tokenizer JSON has no "model" section');
  if (modelJson.type !== 'WordPiece') {
    throw new Error(`bert-tokenizer: unsupported model type "${modelJson.type}" (expected WordPiece)`);
  }
  if (!modelJson.vocab || typeof modelJson.vocab !== 'object') {
    throw new Error('bert-tokenizer: WordPiece model has no vocab');
  }
  if (json.pre_tokenizer && json.pre_tokenizer.type !== 'BertPreTokenizer') {
    throw new Error(`bert-tokenizer: unsupported pre_tokenizer type "${json.pre_tokenizer.type}"`);
  }

  const vocabIndex = new Map(Object.entries(modelJson.vocab));
  const unkToken = modelJson.unk_token ?? '[UNK]';
  const unkId = vocabIndex.get(unkToken);
  if (unkId === undefined) throw new Error(`bert-tokenizer: unk token "${unkToken}" is not in vocab`);

  const normalizer = buildNormalizer(json.normalizer);
  const addedTokens = buildAddedTokens(json.added_tokens, vocabIndex);
  const postProcessor = buildPostProcessor(json.post_processor, vocabIndex);
  const continuingPrefix = modelJson.continuing_subword_prefix ?? '##';
  const maxInputCharsPerWord = modelJson.max_input_chars_per_word ?? DEFAULT_MAX_INPUT_CHARS_PER_WORD;

  const configuredMaxLength = json.truncation?.max_length;
  const maxLength = options.maxLength ?? (Number.isFinite(configuredMaxLength) ? configuredMaxLength : DEFAULT_MAX_LENGTH);
  if (!Number.isInteger(maxLength) || maxLength <= 0) {
    throw new Error(`bert-tokenizer: invalid maxLength ${maxLength}`);
  }
  const padId = options.padId ?? json.padding?.pad_id ?? 0;
  const padTypeId = options.padTypeId ?? json.padding?.pad_type_id ?? 0;
  const paddingEnabled = options.padding !== false;

  // Number of tokens the post-processor adds around sequence A.
  const templateSpecialCount = postProcessor.type === 'template'
    ? postProcessor.single.filter((e) => e.kind === 'special').length
    : 0;
  const maxSequenceTokens = Math.max(0, maxLength - templateSpecialCount);

  function wordPieceWord(word) {
    const chars = Array.from(word);
    if (chars.length > maxInputCharsPerWord) return [unkId];
    const ids = [];
    let start = 0;
    while (start < chars.length) {
      let end = chars.length;
      let matchedId = -1;
      while (start < end) {
        let piece = chars.slice(start, end).join('');
        if (start > 0) piece = continuingPrefix + piece;
        const id = vocabIndex.get(piece);
        if (id !== undefined) {
          matchedId = id;
          break;
        }
        end -= 1;
      }
      if (matchedId === -1) return [unkId];
      ids.push(matchedId);
      start = end;
    }
    return ids;
  }

  /** Tokenize a raw text into the ids of sequence A, capped at `limit` tokens. */
  function encodeSequence(text, limit) {
    const ids = [];
    const pushAll = (more) => {
      for (const id of more) {
        if (ids.length >= limit) return false;
        ids.push(id);
      }
      return ids.length < limit;
    };
    for (const segment of splitAddedTokens(text, addedTokens)) {
      if (segment.addedToken) {
        if (ids.length >= limit) break;
        ids.push(segment.addedToken.id);
        continue;
      }
      const words = preTokenize(normalizeText(segment.text, normalizer));
      for (const word of words) {
        if (!pushAll(wordPieceWord(word))) break;
      }
      if (ids.length >= limit) break;
    }
    return ids;
  }

  function encodeOne(text) {
    const sequenceIds = encodeSequence(text, maxSequenceTokens);
    const ids = [];
    const typeIds = [];
    if (postProcessor.type === 'template') {
      for (const entry of postProcessor.single) {
        if (entry.kind === 'special') {
          ids.push(entry.tokenId);
          typeIds.push(entry.typeId);
        } else {
          for (const id of sequenceIds) {
            ids.push(id);
            typeIds.push(entry.typeId);
          }
        }
      }
    } else {
      // No post-processor: raw sequence, all type ids 0.
      ids.push(...sequenceIds);
      typeIds.push(...sequenceIds.map(() => 0));
    }
    return { ids, typeIds };
  }

  /**
   * Encode one or more texts.
   * Rows are right-padded to the longest row of the batch with `padId`, like
   * `tokenizers.encode_batch` with padding enabled.
   *
   * @param {string[]} texts
   * @returns {{inputIds: number[][], attentionMask: number[][], typeIds: number[][]}}
   */
  function encode(texts) {
    if (!Array.isArray(texts)) throw new TypeError('bert-tokenizer.encode(texts) expects an array of strings');
    const rows = texts.map((text, index) => {
      if (typeof text !== 'string') {
        throw new TypeError(`bert-tokenizer.encode(texts): element ${index} is not a string (got ${typeof text})`);
      }
      return encodeOne(text);
    });
    const batchLength = rows.reduce((max, row) => Math.max(max, row.ids.length), 0);
    const inputIds = [];
    const attentionMask = [];
    const typeIds = [];
    for (const row of rows) {
      const n = row.ids.length;
      const length = paddingEnabled ? batchLength : n;
      const ids = new Array(length);
      const mask = new Array(length);
      const types = new Array(length);
      for (let i = 0; i < length; i += 1) {
        if (i < n) {
          ids[i] = row.ids[i];
          mask[i] = 1;
          types[i] = row.typeIds[i];
        } else {
          ids[i] = padId;
          mask[i] = 0;
          types[i] = padTypeId;
        }
      }
      inputIds.push(ids);
      attentionMask.push(mask);
      typeIds.push(types);
    }
    return { inputIds, attentionMask, typeIds };
  }

  return {
    encode,
    maxLength,
    padId,
    vocabSize: vocabIndex.size,
    unkToken,
    info: { maxLength, padId, vocabSize: vocabIndex.size, addedTokens: addedTokens.map((t) => t.content) },
  };
}

/**
 * Load a tokenizer from a `tokenizer.json` file path.
 *
 * @param {string} jsonPath absolute path to tokenizer.json
 * @param {object} [options] passed to {@link loadBertTokenizerFromJSON}
 */
export function loadBertTokenizer(jsonPath, options = {}) {
  let raw;
  try {
    raw = readFileSync(jsonPath, 'utf8');
  } catch (error) {
    throw new Error(`bert-tokenizer: cannot read tokenizer.json at "${jsonPath}": ${error.message}`, { cause: error });
  }
  let json;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new Error(`bert-tokenizer: invalid JSON in "${jsonPath}": ${error.message}`, { cause: error });
  }
  return loadBertTokenizerFromJSON(json, options);
}

export default { loadBertTokenizer, loadBertTokenizerFromJSON };