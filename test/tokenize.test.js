import test from "node:test";
import assert from "node:assert/strict";
import { tokenize, estimateTokens, normalize } from "../src/tokenize.js";

test("tokenize: 中文连续片段按相邻二元组切分", () => {
  assert.deepEqual(tokenize("我喜欢喝咖啡"), ["我喜", "喜欢", "欢喝", "喝咖", "咖啡"]);
});

test("tokenize: 中文单字片段保留单字", () => {
  assert.deepEqual(tokenize("好"), ["好"]);
  assert.deepEqual(tokenize("我 爱 你"), ["我", "爱", "你"]);
});

test("tokenize: 拉丁字母与数字转小写整词并保留顺序", () => {
  assert.deepEqual(tokenize("Hello WORLD"), ["hello", "world"]);
  assert.deepEqual(tokenize("用 Python 写 代码"), ["用", "python", "写", "代码"]);
  assert.deepEqual(tokenize("版本 3.12 发布"), ["版本", "3.12", "发布"]);
});

test("tokenize: 重复 token 只保留一次", () => {
  assert.deepEqual(tokenize("咖啡咖啡"), ["咖啡", "啡咖"]);
});

test("tokenize: 空输入返回空数组", () => {
  assert.deepEqual(tokenize(""), []);
  assert.deepEqual(tokenize("   "), []);
  assert.deepEqual(tokenize(null), []);
  assert.deepEqual(tokenize(undefined), []);
  assert.deepEqual(tokenize(123), []);
});

test("tokenize: 全角归一化后仍能命中", () => {
  assert.deepEqual(tokenize("ＣＯＦＦＥＥ　　咖啡"), ["coffee", "咖啡"]);
});

test("estimateTokens: CJK 1.5/字、其他 1/4 字符，向上取整，最小 1", () => {
  assert.equal(estimateTokens("你好"), 3);
  assert.equal(estimateTokens("hello"), 2);
  assert.equal(estimateTokens("你好hello"), 5);
  assert.equal(estimateTokens(""), 1);
  assert.equal(estimateTokens(null), 1);
  assert.equal(estimateTokens("   "), 1);
});

test("normalize: 全角转半角、去多余空白", () => {
  assert.equal(normalize("Ｈｅｌｌｏ　Ｗｏｒｌｄ"), "Hello World");
  assert.equal(normalize("  a   b  "), "a b");
  assert.equal(normalize("a\n\tb"), "a b");
  assert.equal(normalize(""), "");
  assert.equal(normalize(null), "");
});
