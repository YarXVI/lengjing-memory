import test from "node:test";
import assert from "node:assert/strict";
import { extractCandidates } from "../src/extract.js";

const NOW = new Date(2026, 9, 23, 12, 0, 0).getTime();

const rules = (list) => list.map((c) => c.meta?.rule || "");

test("v0.4: 物品落点句（口语句省略动词）能抽到", () => {
  const [byWeekday] = extractCandidates({
    userText: "周四快递把修好的耳机送到门卫，我下班顺手拿了。",
    now: NOW,
  });
  assert.ok(byWeekday, "应有候选");
  assert.match(rules([byWeekday]).join(","), /item_location|episodic/);

  const [clause] = extractCandidates({ userText: "钥匙我收在玄关抽屉里。", now: NOW });
  assert.ok(clause);
  assert.match(rules([clause]).join(","), /item_location/);
});

test("v0.4: 学历/专业句能抽到 profile", () => {
  const list = extractCandidates({ userText: "我本科读的是土木工程，选修课记不太清了。", now: NOW });
  assert.ok(list.length > 0);
  assert.equal(list[0].type, "profile");
  assert.match(rules(list).join(","), /education_major/);
});

test("v0.4: 虚构设定打 fiction 标记（不当成现实事实）", () => {
  const list = extractCandidates({ userText: "换个小故事：钟表铺门口有只橘猫，每天守着伞。", now: NOW });
  const hit = list.find((c) => c.meta?.fiction === true);
  assert.ok(hit, "虚构设定应有 fiction 标记");
});

test("v0.4: 助手的做法/习惯进记忆并标 subject=assistant", () => {
  const list = extractCandidates({
    userText: "",
    assistantText: "我自己会先按日期分堆，再把要报销的单独夹起来。",
    now: NOW,
  });
  const hit = list.find((c) => c.meta?.rule === "assistant_method");
  assert.ok(hit, "应抽到 assistant_method");
  assert.equal(hit.meta.subject, "assistant");
  assert.equal(hit.meta.method, true);
  assert.equal(hit.type, "procedural");
});

test("v0.4: 助手转述第三方（亲属属性）入库并标 third_party", () => {
  const list = extractCandidates({
    userText: "",
    assistantText: "你爸腰不好，久坐得垫个小枕头。",
    now: NOW,
  });
  const hit = list.find((c) => c.meta?.rule === "assistant_third_party");
  assert.ok(hit, "应抽到 assistant_third_party");
  assert.equal(hit.meta.subject, "third_party");
  assert.equal(hit.meta.subjectLabel, "爸");
});

test("v0.4: 第三方属性碎句（年龄/职业/忌口）入库", () => {
  const list = extractCandidates({ userText: "她30了，小学老师，吃辣就胃疼。", now: NOW });
  const hit = list.find((c) => c.meta?.rule === "third_party_attribute");
  assert.ok(hit, "应抽到 third_party_attribute");
  assert.equal(hit.meta.subject, "third_party");
});

test("v0.4: 疑问句/纯寒暄仍然不误抽", () => {
  assert.equal(extractCandidates({ userText: "你吃了吗？", now: NOW }).length, 0);
  assert.equal(extractCandidates({ userText: "嗯嗯", now: NOW }).length, 0);
  assert.equal(extractCandidates({ userText: "好的我知道了", now: NOW }).length, 0);
});

test("v0.4: 助手侧的疑问句不产生候选", () => {
  const list = extractCandidates({ userText: "", assistantText: "你要不要先按日期分堆？", now: NOW });
  assert.equal(list.filter((c) => c.meta?.subject === "assistant").length, 0);
});
