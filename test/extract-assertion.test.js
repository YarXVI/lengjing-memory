/**
 * extract-assertion.test.js — v0.6.1 新增的 assistant_assertion 规则。
 *
 * 背景：实测 714 题里 318 题的失分涉及「助手说过的话没入库」；
 * 助手侧原有规则只覆盖承诺/交付/称呼/方法/转述，2346 轮助手发言只抽出 163 条。
 * 这里用**通用例句**（不含任何评测语料）固定三类行为：
 *   1) 有具体锚点 + 断言框架 → 入库；
 *   2) 纯附和/纯情绪/疑问/元对话 → 不入库；
 *   3) 长说明性句子（助手解释设定/规则）→ 不入库（超 120 字）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractCandidates } from "../src/extract.js";

const NOW = Date.parse("2026-05-01T10:00:00+08:00");

function rulesOf(assistantText) {
  return extractCandidates({ assistantText, now: NOW }).map((c) => c.meta?.rule);
}

test("assistant_assertion: 带具体锚点的断言会入库", () => {
  const cases = [
    "明天晚上八点之前我把开头写好给你。",
    "那家店是周三休息，别白跑一趟。",
    "你妈生日是三月八号，我记着呢。",
    "以后只叫书宁，谈女士太正式了。",
    "规矩定好了：睡前听歌音量不超过两格。",
  ];
  for (const text of cases) {
    const rules = rulesOf(text);
    assert.ok(rules.includes("assistant_assertion"), "应命中 assistant_assertion: " + text);
  }
});

test("assistant_assertion: 入库条目带 subject=assistant 与 assertion 标记", () => {
  const list = extractCandidates({ assistantText: "那家店是周三休息，别白跑一趟。", now: NOW });
  const candidate = list.find((c) => c.meta?.rule === "assistant_assertion");
  assert.ok(candidate, "应抽到候选");
  assert.equal(candidate.meta.subject, "assistant");
  assert.equal(candidate.meta.assertion, true);
  assert.equal(candidate.source.kind, "assistant");
});

test("assistant_assertion: 纯附和/纯情绪/疑问/元对话不入库", () => {
  const noise = [
    "嗯嗯，好呀。",
    "好的收到，谢谢。",
    "别太难过了。",
    "真的太累了。",
    "你明天要不要早点睡？",
    "你是说昨天那件事吗？",
    "我刚才说的那个你记得吗？",
  ];
  for (const text of noise) {
    assert.ok(!rulesOf(text).includes("assistant_assertion"), "不应命中: " + text);
  }
});

test("assistant_assertion: 太短或太长的句子不入库", () => {
  assert.ok(!rulesOf("是周三。").includes("assistant_assertion"));
  // 单句超过 120 字不抽（长段落留给摘要层，不逐句塞进原子条目）
  const long = "我们要先把清单列出来再按顺序一项一项核对".repeat(10);
  assert.ok(!rulesOf(long).includes("assistant_assertion"), "超过 120 字不抽");
});

test("assistant_assertion: 陈述句里的疑问类字眼不会被全局过滤器误杀", () => {
  // 「几点」是全局疑问词表的成员，但这句是陈述（给出时间约定），应当入库。
  const declarative = "以后见面别问几点，晚上十点就是十点。";
  assert.ok(rulesOf(declarative).includes("assistant_assertion"), "陈述句应入库");
  // 真正的疑问句仍由规则自己排除。
  assert.ok(!rulesOf("你几点下班？").includes("assistant_assertion"));
});

test("assistant_assertion: 不影响用户侧抽取", () => {
  const candidates = extractCandidates({ userText: "我今年三十六岁。", now: NOW });
  assert.ok(candidates.length > 0);
  assert.ok(!candidates.some((c) => c.meta?.rule === "assistant_assertion"), "用户文本不该走助手断言规则");
});
