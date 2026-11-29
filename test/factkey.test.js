import test from "node:test";
import assert from "node:assert/strict";
import { inferFactKey, normalizeFactValue, isSameFact, factOf } from "../src/factkey.js";

test("factkey: 居住地槽位（住/住在/搬到/租住/家在）", () => {
  assert.deepEqual(inferFactKey("我原来住杭州。"), { key: "居住地", value: "杭州" });
  assert.deepEqual(inferFactKey("去年搬到苏州了。"), { key: "居住地", value: "苏州" });
  assert.deepEqual(inferFactKey("我目前租房在成都。"), { key: "居住地", value: "成都" });
  assert.deepEqual(inferFactKey("我家住在南京。"), { key: "居住地", value: "南京" });
});

test("factkey: 主语进 key（我妈/我爸），不把家人事实当用户自己的", () => {
  const mother = inferFactKey("我妈住在南京。");
  assert.equal(mother.key, "妈|居住地");
  assert.equal(mother.value, "南京");
  const father = inferFactKey("我爸的手机号是 13900001111。");
  assert.equal(father.key, "爸|手机号");
});

test("factkey: 手机号/生日/过敏/偏好/端口/模型", () => {
  assert.equal(inferFactKey("我的手机号是 13900001111。")?.value, "13900001111");
  assert.equal(inferFactKey("我生日是 7 月 4 日。")?.key, "生日");
  assert.equal(inferFactKey("我对芒果过敏。"), null, "过敏是多项并存，不做状态槽位");
  assert.equal(inferFactKey("我最喜欢的颜色是墨绿色。")?.value, "墨绿色");
  assert.equal(inferFactKey("我把端口改成了 47300。")?.value, "47300");
  assert.equal(inferFactKey("这周开始主力模型换成 Qwen3.8-Flash-Next 了。")?.value.toLowerCase(), "qwen3.8-flash-next");
});

test("factkey: 显式 factKey/factValue 优先于规则推断", () => {
  const fact = inferFactKey("用户搬到了苏州", { factKey: "home_city", factValue: "Suzhou" });
  assert.deepEqual(fact, { key: "home_city", value: "suzhou" });
});

test("factkey: 拿不准的返回 null（宁可不合并）", () => {
  assert.equal(inferFactKey("今天天气不错。"), null);
  assert.equal(inferFactKey(""), null);
  assert.equal(inferFactKey("用户喜欢喝美式咖啡。"), null);
});

test("factkey: normalizeFactValue 去助词/标点/空格并小写", () => {
  assert.equal(normalizeFactValue("苏州了"), "苏州");
  assert.equal(normalizeFactValue(" 47300 "), "47300");
  assert.equal(normalizeFactValue("Ask"), "ask");
  assert.equal(normalizeFactValue("南京。"), "南京");
});

test("factkey: isSameFact / factOf", () => {
  const a = { key: "居住地", value: "苏州" };
  assert.equal(isSameFact(a, { key: "居住地", value: "苏州了" }), true);
  assert.equal(isSameFact(a, { key: "居住地", value: "杭州" }), false);
  assert.equal(isSameFact(a, { key: "手机号", value: "苏州" }), false);

  const item = { summary: "用户搬到苏州了", meta: { factKey: "居住地", factValue: "苏州" } };
  assert.deepEqual(factOf(item), { key: "居住地", value: "苏州" });
  assert.equal(factOf({ summary: "今天去了西湖" }), null);
});