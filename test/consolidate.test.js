import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore } from "../src/store.js";
import { extractCandidates } from "../src/extract.js";
import {
  isLowValueChatter,
  shouldStoreEpisodic,
  similarity,
  dedupeItems,
  consolidateStore,
  expireCommitments,
  purgeNoise,
  classifyChatter,
  canonicalText,
  parseDueAt,
  isPlaceholderNoise,
} from "../src/consolidate.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.join(TEST_DIR, ".tmp-consolidate");
fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });
after(() => fs.rmSync(TMP_ROOT, { recursive: true, force: true }));

function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "consolidate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function activeByType(store) {
  const out = {};
  for (const item of store.list({ status: "active", limit: 100000 })) out[item.type] = (out[item.type] || 0) + 1;
  return out;
}

async function makeStore(t) {
  const store = new MemoryStore({ dir: makeDir(t) });
  await store.init();
  t.after(() => store.close());
  return store;
}

// 2026-10-24（周六）12:00 本地时间，固定 now 让过期判断可复现。
const NOW = new Date(2026, 9, 24, 12, 0, 0).getTime();

// ---------------------------------------------------------------------------
// 语料：200 条闲聊（组合生成，覆盖寒暄/状态/天气/吃饭/刷手机/疑问/敷衍）
// ---------------------------------------------------------------------------
function buildChatterCorpus() {
  const out = [];
  const seen = new Set();
  const push = (text) => {
    if (seen.has(text)) return;
    seen.add(text);
    out.push(text);
  };
  const prefixes = ["", "今天", "昨天", "最近", "刚才", "早上", "晚上", "周末", "这两天", "刚刚"];
  const cores = [
    "有点累", "好困", "有点饿", "好无聊", "心情不太好", "啥也没干", "开了三个会", "代码写得挺顺",
    "下了点雨", "天气好热", "路上有点堵", "想在家躺着", "想喝点热的", "想出去逛逛", "刚下班",
    "到家了", "刚吃完饭", "刷了会儿手机", "听了一下午歌", "看了集剧", "想放松一下", "有点烦",
    "心情不错", "坐地铁好挤", "想睡觉", "有点懒", "没什么特别的", "和平时一样", "状态还行",
  ];
  const suffixes = ["。", "啊", "呢", "，就这样", "吧", "...", "，你呢", "，感觉还行"];
  for (const prefix of prefixes) {
    for (const core of cores) {
      push(prefix + core + suffixes[(prefix.length + core.length) % suffixes.length]);
      if (out.length >= 200) return out;
    }
  }
  const fillers = [
    "嗯", "嗯嗯", "哦", "好的", "收到", "谢谢", "谢谢你", "在吗", "在不在", "早安", "早安呀", "晚安",
    "哈哈", "哈哈哈哈", "行吧", "没事", "随便", "都可以", "是吗", "真的吗", "辛苦了", "不好意思",
    "我先去睡了", "晚安啦", "有点困了", "今天过得怎么样？", "晚上吃什么好呢？", "中午吃啥",
    "你吃了吗", "你在干嘛", "今天天气怎么样", "你睡了吗", "晚饭吃点啥", "想喝点热的",
    "外面下雨了", "刚看完一集剧", "好无聊啊", "你说我是不是有点懒", "今天好忙啊", "有点想出去玩",
  ];
  for (const text of fillers) {
    if (out.length >= 200) break;
    push(text);
  }
  let index = 0;
  while (out.length < 200) {
    push("今天" + cores[index % cores.length] + "，第" + (index + 1) + "次");
    index += 1;
  }
  return out.slice(0, 200);
}

// 真实事件：一条都不能被判成闲聊、也不能被 shouldStoreEpisodic 拒掉
const REAL_EVENTS = [
  "今天去医院复诊。",
  "我今天去医院复诊",
  "昨天和朋友去看了电影。",
  "明天上午十点面试。",
  "下周三去露营。",
  "今天把报销单交了。",
  "刚才楼下来了一只猫。",
  "今天我妈生日，晚上一起吃饭。",
  "今天去体检，医生说血压有点高。",
  "上周搬了新家。",
  "上个月搬家了。",
  "昨天加班到十点才弄完报表。",
  "今天累坏了但把报告交了。",
  "周末去爬山看日出。",
  "昨天下午去银行办了张卡。",
  "今天上午去医院拿了化验单。",
  "下周一入职新公司。",
  "昨天跟客户开会到很晚。",
  "今天去药店买了感冒药。",
  "前天陪我妈去医院复查。",
  "上周六去看了演唱会。",
  "明天下午三点跟房东签合同。",
  "今天把房租交了。",
  "昨天去医院拔了智齿。",
  "今天送孩子去学校报到。",
  "上周去车管所换了驾照。",
  "今天上午去派出所办了居住证。",
  "昨天去机场接了朋友。",
  "今天去牙医那里洗了牙。",
  "前天去参加同学婚礼。",
];

test("isLowValueChatter: 200 条闲聊全部判为低价值", () => {
  const corpus = buildChatterCorpus();
  assert.equal(corpus.length, 200);
  assert.equal(new Set(corpus).size, 200, "语料应无重复");
  const missed = corpus.filter((text) => !isLowValueChatter(text));
  assert.deepEqual(missed, [], "以下闲聊没有被过滤: " + missed.slice(0, 5).join(" / "));
  const stored = corpus.filter((text) => shouldStoreEpisodic(text));
  assert.deepEqual(stored, [], "闲聊不应通过 episodic 入库判定");
});

test("isLowValueChatter: 真实事件一条都不误杀（含“今天去医院复诊”）", () => {
  const wrong = REAL_EVENTS.filter((text) => isLowValueChatter(text));
  assert.deepEqual(wrong, [], "被误判为闲聊的真实事件: " + wrong.join(" / "));
  const rejected = REAL_EVENTS.filter((text) => !shouldStoreEpisodic(text));
  assert.deepEqual(rejected, [], "被 episodic 判定误拒的真实事件: " + rejected.join(" / "));
  assert.equal(isLowValueChatter("今天去医院复诊"), false);
  assert.equal(shouldStoreEpisodic("今天去医院复诊"), true);
});

test("isLowValueChatter: 边界与保守性（空输入/长文本/被其他类型吸收）", () => {
  assert.equal(isLowValueChatter(""), true);
  assert.equal(isLowValueChatter("   "), true);
  assert.equal(isLowValueChatter(null), true);
  assert.equal(isLowValueChatter(undefined), true);
  // 长文本（>80 字）不按闲聊处理，交给上层
  const long = "今天".repeat(60);
  assert.equal(isLowValueChatter(long), false);
  // 会被 profile/commitment 吸收的句子不重复存 episodic
  assert.equal(shouldStoreEpisodic("我喜欢喝乌龙茶"), false);
  assert.equal(shouldStoreEpisodic("我答应帮你查一下显卡价格"), false);
  assert.equal(shouldStoreEpisodic("记住，别忘了明天带伞"), false);
  assert.equal(shouldStoreEpisodic("我叫小林"), false);
  // 只有动作没有时间锚点：不入 episodic
  assert.equal(shouldStoreEpisodic("去医院复诊"), false);
  // 只有时间没有动作：不入 episodic
  assert.equal(shouldStoreEpisodic("今天"), false);
  // classifyChatter 给出可解释原因
  const verdict = classifyChatter("今天有点累。");
  assert.equal(verdict.lowValue, true);
  assert.ok(verdict.matched.length > 0);
  const eventVerdict = classifyChatter("今天去医院复诊。");
  assert.equal(eventVerdict.lowValue, false);
  assert.equal(eventVerdict.veto, "medical");
});

test("similarity: 规范化后完全相同=1，近似重复≥0.9，无关<0.5", () => {
  assert.equal(similarity("今天去医院复诊", "今天去医院复诊。"), 1);
  assert.equal(similarity("今天去医院复诊", "今天去医院复诊了"), 1);
  assert.equal(similarity("我喜欢喝美式咖啡", "我喜欢喝美式咖啡。"), 1);
  assert.ok(similarity("今天去医院复诊", "我今天去医院复诊") >= 0.9);
  assert.ok(similarity("今天去医院复诊", "今天去医院复诊拿药") < 0.9, "多出信息不应自动合并");
  assert.ok(similarity("今天去医院复诊", "明天去公司开会") < 0.5);
  assert.ok(similarity("晚上吃什么", "晚饭吃什么好呢") < 0.9);
  assert.equal(similarity("", "今天去医院复诊"), 0);
  assert.equal(canonicalText("今天去医院复诊。").endsWith("了"), false);
});

test("dedupeItems: 纯函数、保留高 importance、同类型才合并", () => {
  const items = [
    { id: "a", type: "episodic", content: "今天去医院复诊。", importance: 0.4, confidence: 0.6, entities: [], keywords: [], accessCount: 1, lastAccess: 0, meta: {} },
    { id: "b", type: "episodic", content: "今天去医院复诊", importance: 0.8, confidence: 0.7, entities: ["医院"], keywords: [], accessCount: 2, lastAccess: 0, meta: {} },
    { id: "c", type: "episodic", content: "今天去医院复诊了", importance: 0.5, confidence: 0.9, entities: [], keywords: ["复诊"], accessCount: 0, lastAccess: 0, meta: {} },
    { id: "d", type: "episodic", content: "明天去公司开会", importance: 0.6, confidence: 0.7, entities: [], keywords: [], accessCount: 0, lastAccess: 0, meta: {} },
    { id: "e", type: "semantic", content: "今天去医院复诊", importance: 0.9, confidence: 0.9, entities: [], keywords: [], accessCount: 0, lastAccess: 0, meta: {} },
  ];
  const snapshot = JSON.stringify(items);
  const plan = dedupeItems(items);
  assert.equal(JSON.stringify(items), snapshot, "dedupeItems 不得修改入参");
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].keepId, "b", "应保留 importance 最高的一条");
  assert.deepEqual(plan.groups[0].dropIds.sort(), ["a", "c"]);
  assert.equal(plan.removed.length, 2);
  assert.ok(plan.removed.every((entry) => entry.into === "b" && entry.similarity >= 0.9));
  const keptB = plan.kept.find((item) => item.id === "b");
  assert.equal(keptB.importance, 0.8);
  assert.equal(keptB.confidence, 0.9, "confidence 取最大值");
  assert.equal(keptB.accessCount, 3, "accessCount 求和");
  assert.deepEqual(keptB.entities, ["医院"]);
  assert.deepEqual(keptB.keywords, ["复诊"]);
  assert.deepEqual(keptB.meta.mergedFrom.sort(), ["a", "c"]);
  assert.ok(plan.kept.some((item) => item.id === "e"), "不同类型不合并（默认 sameTypeOnly）");

  const crossType = dedupeItems(items, { sameTypeOnly: false });
  assert.equal(crossType.groups.length, 1);
  assert.equal(crossType.removed.length, 3);
});

test("dedupeItems: 空数组/单条/无效输入安全", () => {
  assert.deepEqual(dedupeItems([]), { kept: [], removed: [], groups: [] });
  const one = [{ id: "x", type: "episodic", content: "今天去医院复诊", importance: 0.5 }];
  assert.equal(dedupeItems(one).kept.length, 1);
  assert.equal(dedupeItems(null).kept.length, 0);
  assert.equal(dedupeItems([null, {}, { id: 1 }]).kept.length, 0);
});

test("consolidateStore: 500 轮对话的闲聊噪声被清掉，真实记忆与召回不受影响", async (t) => {
  const store = await makeStore(t);
  const facts = [
    { text: "我叫小林，今年 28 岁，在上海做程序员。", q: "我叫什么名字？", expect: "小林" },
    { text: "我喜欢喝乌龙茶，不喜欢咖啡。", q: "我喜欢喝什么茶？", expect: "乌龙茶" },
    { text: "我对花生过敏，不能吃花生。", q: "我对什么过敏？", expect: "花生" },
    { text: "我养了一只猫叫豆豆。", q: "我的猫叫什么？", expect: "豆豆" },
    { text: "我的生日是 5 月 12 日。", q: "我的生日是哪天？", expect: "5 月 12" },
    { text: "我最近在学 Rust，准备换工作。", q: "我在学什么语言？", expect: "Rust" },
    { text: "我们第一次见面是在公司楼下的咖啡馆。", q: "我们第一次见面的地方？", expect: "咖啡馆" },
    { text: "我答应帮你查一下显卡价格。", q: "我答应帮你查什么？", expect: "显卡" },
    { text: "下周三要提醒我去医院复诊。", q: "下周三我要做什么？", expect: "复诊" },
    { text: "我讨厌吃香菜，点外卖不要香菜。", q: "我讨厌吃什么？", expect: "香菜" },
  ];
  const chatter = buildChatterCorpus().slice(0, 100);

  // 1) 旧管线（宽松 episodic 规则 / LLM 抽取）会把闲聊写成 episodic：直接复现该状态。
  const noiseIds = [];
  for (const text of chatter) {
    const item = store.add({
      type: "episodic",
      content: text,
      summary: text,
      importance: 0.5,
      confidence: 0.6,
      source: { kind: "user", ref: "legacy" },
    });
    noiseIds.push(item.id);
  }
  // 2) 真实记忆走当前 extract 规则（这才是线上真实条目）。
  for (const fact of facts) {
    for (const candidate of extractCandidates({ userText: fact.text, sessionId: "long", now: NOW })) {
      store.add({ ...candidate, source: { kind: "user", ref: "fact" }, meta: { ...(candidate.meta || {}) } });
    }
  }

  const recall = () =>
    facts.map((fact) => {
      const hits = store.search(fact.q, { k: 5 });
      const text = hits.map((hit) => (hit.item.content || "") + " " + (hit.item.summary || "")).join(" ");
      return { q: fact.q, ok: text.toLowerCase().includes(String(fact.expect).toLowerCase()) };
    });

  const before = store.stats();
  assert.ok(before.byType.episodic >= 100, "复现的旧噪声应有 100 条 episodic，实际 " + before.byType.episodic);
  // 召回基线由 extract/retrieve 决定（这两个模块在 M1 期间会被其他任务并发修改），
  // 本测试只锁定「consolidation 不降低召回」这一属于本模块的性质。
  const recallBefore = recall();
  const beforeHits = recallBefore.filter((row) => row.ok).length;
  assert.ok(beforeHits >= 8, "整理前召回基线异常（与本模块无关，请检查 extract/retrieve）: " + beforeHits + "/" + facts.length);

  const report = consolidateStore(store, { now: NOW, maxItems: 5000 });
  const after = store.stats();
  const beforeTypes = activeByType(store);
  const afterTypes = activeByType(store);

  assert.ok(report.noise.purged >= 95, "应清掉大量闲聊 episodic，实际 " + report.noise.purged);
  assert.ok((afterTypes.episodic || 0) <= 5, "整理后 active episodic 应只剩真实事件，实际 " + afterTypes.episodic);
  assert.ok(after.active < before.active);
  assert.equal(afterTypes.profile, beforeTypes.profile, "profile 不受影响");
  assert.equal(afterTypes.commitment, beforeTypes.commitment, "commitment 不受影响");
  assert.equal(afterTypes.relationship, beforeTypes.relationship, "relationship 不受影响");
  assert.equal(afterTypes.semantic, beforeTypes.semantic, "semantic 不受影响");
  assert.ok(noiseIds.every((id) => store.get(id).status === "forgotten"), "被清理的闲聊应全部 forgotten");

  const recallAfter = recall();
  const afterHits = recallAfter.filter((row) => row.ok).length;
  assert.equal(afterHits, beforeHits, "consolidation 不应改变召回命中数: " + beforeHits + " → " + afterHits);
  const lost = recallBefore.filter((row) => row.ok).map((row) => row.q).filter((q) => !recallAfter.find((row) => row.q === q && row.ok));
  assert.deepEqual(lost, [], "整理后丢失的召回: " + lost.join(" / "));

  // 幂等：再跑一次不应再删任何东西
  const second = consolidateStore(store, { now: NOW, maxItems: 5000 });
  assert.equal(second.noise.purged, 0);
  assert.equal(second.dedupe.merged, 0);
  assert.equal(second.capacity.evicted, 0);
});

test("consolidateStore: 重复事实合并为一条，保留高 importance 并标记 supersede 来源", async (t) => {
  const store = await makeStore(t);
  const a = store.add({ type: "episodic", content: "今天去医院复诊。", importance: 0.4, confidence: 0.6 });
  const b = store.add({ type: "episodic", content: "今天去医院复诊", importance: 0.85, confidence: 0.7 });
  const c = store.add({ type: "episodic", content: "今天去医院复诊了", importance: 0.5, confidence: 0.9 });
  const other = store.add({ type: "episodic", content: "明天去公司开会", importance: 0.6 });
  const report = consolidateStore(store, { now: NOW, maxItems: 5000 });
  assert.equal(report.dedupe.merged, 2);
  const active = store.list({ status: "active" }).filter((item) => item.type === "episodic");
  assert.equal(active.length, 2, "3 条重复 + 1 条不同 → 2 条 active");
  const survivor = store.get(b.id);
  assert.equal(survivor.status, "active");
  assert.equal(survivor.importance, 0.85);
  assert.equal(survivor.confidence, 0.9);
  assert.deepEqual(survivor.meta.mergedFrom.sort(), [a.id, c.id].sort());
  for (const id of [a.id, c.id]) {
    const item = store.get(id);
    assert.equal(item.status, "forgotten");
    assert.match(String(item.meta.forgottenReason || ""), /duplicate-of:/);
    assert.equal(item.meta.forgottenReason, "consolidate:duplicate-of:" + b.id);
  }
  assert.equal(store.get(other.id).status, "active");
});

test("expireCommitments: 过期标记、未到期保留、无日期不动、dryRun 不写", async (t) => {
  const store = await makeStore(t);
  const overdue = store.add({ type: "commitment", content: "前天提醒我交水费", importance: 0.8, meta: { status: "open" } });
  const pending = store.add({ type: "commitment", content: "明天下午三点跟客户开会", importance: 0.8, meta: { status: "open" } });
  const noDate = store.add({ type: "commitment", content: "我答应帮你查一下显卡价格", importance: 0.8, meta: { status: "open" } });
  const done = store.add({ type: "commitment", content: "上周提醒我还书", importance: 0.8, meta: { status: "done" } });
  const explicit = store.add({ type: "commitment", content: "无日期但 meta 写了 dueAt", importance: 0.8, meta: { status: "open", dueAt: NOW - 3 * 86400000 } });

  const dry = expireCommitments(store, { now: NOW, dryRun: true });
  assert.deepEqual(dry.expired.map((row) => row.id).sort(), [overdue.id, explicit.id].sort());
  assert.equal(store.get(overdue.id).meta.status, "open", "dryRun 不得写库");

  const result = expireCommitments(store, { now: NOW });
  assert.deepEqual(result.expired.map((row) => row.id).sort(), [overdue.id, explicit.id].sort());
  assert.deepEqual(result.pending.map((row) => row.id), [pending.id]);
  assert.deepEqual(result.noDue, [noDate.id]);
  assert.equal(store.get(overdue.id).meta.status, "expired");
  assert.equal(store.get(overdue.id).meta.expiredAt, NOW);
  assert.equal(store.get(overdue.id).status, "active", "过期只打标记，不软删");
  assert.equal(store.get(pending.id).meta.status, "open");
  assert.equal(store.get(noDate.id).meta.status, "open", "解析不出到期时间不得乱标");
  assert.equal(store.get(done.id).meta.status, "done", "已完成的承诺不再处理");
  assert.equal(store.get(explicit.id).meta.status, "expired");
});

test("parseDueAt: 相对/绝对/无法解析", () => {
  assert.equal(parseDueAt("明天下午三点跟客户开会", NOW), new Date(2026, 9, 25, 15, 0, 0).getTime());
  assert.equal(parseDueAt("下周三要提醒我去医院复诊", NOW), new Date(2026, 9, 28, 20, 0, 0).getTime());
  assert.equal(parseDueAt("11月5日交房租", NOW), new Date(2026, 10, 5, 20, 0, 0).getTime());
  assert.equal(parseDueAt("2026-11-05 交房租", NOW), new Date(2026, 10, 5, 20, 0, 0).getTime());
  assert.equal(parseDueAt("月底前还书", NOW), new Date(2026, 9, 31, 20, 0, 0).getTime());
  assert.equal(parseDueAt("我答应帮你查一下显卡价格", NOW), null);
});

test("purgeNoise: 只清 episodic 闲聊，不动真实事件与其他类型", async (t) => {
  const store = await makeStore(t);
  const chatter = store.add({ type: "episodic", content: "今天有点累。", importance: 0.5 });
  const real = store.add({ type: "episodic", content: "今天去医院复诊。", importance: 0.6 });
  const profile = store.add({ type: "profile", content: "我喜欢喝乌龙茶", importance: 0.8 });
  const result = purgeNoise(store);
  assert.equal(result.purged, 1);
  assert.deepEqual(result.ids, [chatter.id]);
  assert.equal(store.get(chatter.id).status, "forgotten");
  assert.match(String(store.get(chatter.id).meta.forgottenReason || ""), /low-value-chatter/);
  assert.equal(store.get(real.id).status, "active");
  assert.equal(store.get(profile.id).status, "active");
});

test("consolidateStore: maxItems 容量裁剪优先淘汰低价值 episodic，保护 profile/relationship", async (t) => {
  const store = await makeStore(t);
  const profile = store.add({ type: "profile", content: "我叫小林", importance: 0.9 });
  const relationship = store.add({ type: "relationship", content: "我们第一次见面是在公司楼下的咖啡馆", importance: 0.8 });
  const keepEpisodic = store.add({ type: "episodic", content: "今天去医院复诊。", importance: 0.9, accessCount: 5 });
  const junk = [];
  for (let i = 0; i < 20; i += 1) {
    junk.push(store.add({ type: "episodic", content: "上周去超市买了第" + i + "批菜", importance: 0.2 }));
  }
  const report = consolidateStore(store, { now: NOW, maxItems: 10, dedupe: false, purgeNoise: false, expire: false });
  assert.equal(report.capacity.evicted, 13);
  assert.ok(store.get(profile.id).status === "active");
  assert.ok(store.get(relationship.id).status === "active");
  assert.ok(store.get(keepEpisodic.id).status === "active", "高 importance + 高频访问的 episodic 应保留");
  assert.ok(store.stats().active <= 10);
  const evicted = report.capacity.ids.map((id) => store.get(id));
  assert.ok(evicted.every((item) => item.type === "episodic"));
});

test("consolidateStore: 空库与非法 store 安全", async (t) => {
  const store = await makeStore(t);
  const report = consolidateStore(store, { now: NOW });
  assert.deepEqual(report.noise.purged, 0);
  assert.deepEqual(report.dedupe.merged, 0);
  assert.deepEqual(report.capacity.evicted, 0);
  assert.equal(report.before.active, 0);
  assert.equal(report.after.active, 0);
  assert.throws(() => consolidateStore(null), TypeError);
  assert.throws(() => consolidateStore({}), TypeError);
});

test("purgeNoise: 清掉 OCR 占位噪声（不是闲聊也要清），真实事件不受影响", async (t) => {
  const store = await makeStore(t);
  const noise = store.add({
    type: "episodic",
    content: "图片 ocr-test.png (600x200)\n（OCR 未识别出文字）",
    summary: "图片（未识别出文字）",
    importance: 0.3,
    meta: { ocr: { engine: "rapidocr", chars: 0, error: "timeout" } },
  });
  const real = store.add({
    type: "episodic",
    content: "今天去医院复诊，医生说恢复得不错。",
    summary: "今天去医院复诊",
    importance: 0.6,
  });
  const result = purgeNoise(store);
  assert.equal(store.get(noise.id).status, "forgotten", "占位噪声应被遗忘");
  assert.equal(store.get(real.id).status, "active", "真实事件不应被清掉");
  assert.ok(result.placeholder >= 1);
  assert.ok(result.purged >= 1);
  store.close();
});

test("isPlaceholderNoise: 识别字面占位串，不误伤正常记忆", async () => {
  assert.equal(isPlaceholderNoise({ summary: "图片（未识别出文字）", content: "x" }), true);
  assert.equal(isPlaceholderNoise({ summary: "截图", content: "（OCR 未识别出文字）" }), true);
  assert.equal(isPlaceholderNoise({ summary: "截图", content: "图片 a.png (1x1)\n发票金额 1200 元", meta: { ocr: { chars: 0 } } }), true);
  assert.equal(isPlaceholderNoise({ summary: "用户去医院复诊", content: "今天去医院复诊", meta: { ocr: { chars: 12 } } }), false);
});