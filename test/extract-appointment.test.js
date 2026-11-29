/**
 * extract-appointment.test.js — v0.6.2 新增的两类补漏：
 *   1) appointment：时间 + 目的地/机构 + 能动性的行程句；
 *   2) birthday 放宽：允许「阴历/阳历/农历」插在「生日」前后，含「九月初五」这种农历写法。
 * 全部用通用例句（与评测语料无关）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractCandidates } from "../src/extract.js";

const NOW = Date.parse("2026-05-01T10:00:00+08:00");

function rulesOf(userText) {
  return extractCandidates({ userText, now: NOW }).map((c) => c.meta?.rule);
}

test("appointment: 时间 + 地点 + 能动性的行程句会入库", () => {
  const cases = [
    "下周三我要去医院复查胃镜，早上八点。",
    "下周三上午八点我在市一医院复查胃镜。",
    "明天上午十点去公司开会。",
  ];
  for (const text of cases) {
    assert.ok(rulesOf(text).includes("appointment"), "应命中 appointment: " + text);
  }
});

test("appointment: 没有能动性/没有地点的不算行程", () => {
  const noise = [
    "医院那个排队真烦。",
    "下周三你有空吗？",
  ];
  for (const text of noise) {
    assert.ok(!rulesOf(text).includes("appointment"), "不应命中: " + text);
  }
});

test("appointment: 入库条目带 appointment 标记", () => {
  const list = extractCandidates({ userText: "下周三我要去医院复查胃镜，早上八点。", now: NOW });
  const item = list.find((c) => c.meta?.rule === "appointment");
  assert.ok(item, "应抽到 appointment 候选");
  assert.equal(item.meta.appointment, true);
});

test("birthday: 阳历写法与历法前缀都能识别", () => {
  const cases = [
    "我生日是十月十七号，阴历是九月初五。",
    "我生日10月17号。",
    "我阳历生日是 10 月 17 日。",
  ];
  for (const text of cases) {
    const rules = rulesOf(text);
    assert.ok(
      rules.includes("birthday") || rules.includes("attribute_pair"),
      "生日应入库: " + text + " 实际=" + rules.join(","),
    );
  }
});

test("birthday: 农历写法「我阴历生日九月初五」不再漏抽", () => {
  assert.ok(rulesOf("我阴历生日九月初五。").includes("birthday"));
});

test("birthday: 含历法名但不是生日的句子不该误判", () => {
  assert.ok(!rulesOf("今年农历九月要去庙会。").includes("birthday"));
});
