import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBertTokenizer } from "../src/bert-tokenizer.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODEL_DIR = path.join(HERE, "..", "models", "bge-small-zh-v1.5");
const FIXTURE = path.join(HERE, "fixtures", "bert-tokenizer-expected.json");

const available = fs.existsSync(path.join(MODEL_DIR, "tokenizer.json")) && fs.existsSync(FIXTURE);
const fixture = available ? JSON.parse(fs.readFileSync(FIXTURE, "utf8")) : null;

test("bert-tokenizer: 单条编码与 Python tokenizers 逐 id 一致（6 条）", { skip: !available }, () => {
  const tok = loadBertTokenizer(path.join(MODEL_DIR, "tokenizer.json"));
  for (const sample of fixture.samples) {
    const out = tok.encode([sample.text]);
    assert.equal(out.inputIds.length, 1);
    assert.deepEqual(out.inputIds[0], sample.ids, "ids 不一致: " + sample.text);
    assert.deepEqual(out.attentionMask[0], sample.mask, "mask 不一致: " + sample.text);
    assert.deepEqual(out.typeIds[0], sample.type, "typeIds 不一致: " + sample.text);
  }
});

test("bert-tokenizer: 批量编码的 padding 与 Python encode_batch 一致（含超长截断）", { skip: !available }, () => {
  const tok = loadBertTokenizer(path.join(MODEL_DIR, "tokenizer.json"));
  const out = tok.encode(fixture.batch.texts);
  assert.equal(out.inputIds.length, fixture.batch.texts.length);
  for (let i = 0; i < fixture.batch.texts.length; i += 1) {
    assert.deepEqual(out.inputIds[i], fixture.batch.ids[i], "batch ids 不一致 @" + i);
    assert.deepEqual(out.attentionMask[i], fixture.batch.masks[i], "batch mask 不一致 @" + i);
    assert.deepEqual(out.typeIds[i], fixture.batch.types[i], "batch typeIds 不一致 @" + i);
  }
  assert.equal(out.inputIds[0].length, 512, "超长样本应截断/补齐到 512");
});

test("bert-tokenizer: 会加 [CLS]/[SEP]，emoji 走 [UNK]，控制字符按 clean_text 丢弃", { skip: !available }, () => {
  const tok = loadBertTokenizer(path.join(MODEL_DIR, "tokenizer.json"));
  const hello = tok.encode(["hello"]).inputIds[0];
  assert.deepEqual(hello, [101, 8701, 102], "与 Python 一致");

  const emoji = tok.encode(["\u{1F600}"]).inputIds[0];
  assert.deepEqual(emoji, [101, 100, 102], "emoji 应为 [CLS] [UNK] [SEP]");

  const control = tok.encode(["\u0001\u0002"]).inputIds[0];
  assert.deepEqual(control, [101, 102], "控制字符被 clean_text 丢弃，只剩 [CLS] [SEP]");
});