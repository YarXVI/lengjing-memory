import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { extractCandidates } from "../src/extract.js";

const NOW = new Date(2026, 9, 23, 12, 0, 0).getTime();

test("extract: 明确“记住”生成候选，confidence 0.9", () => {
  const candidates = extractCandidates({ userText: "记住我喜欢喝美式咖啡。", sessionId: "s1", now: NOW });
  assert.equal(candidates.length, 1);
  const [candidate] = candidates;
  assert.equal(candidate.type, "profile");
  assert.equal(candidate.confidence, 0.9);
  assert.ok(candidate.content.includes("喜欢喝美式咖啡"));
  assert.equal(candidate.summary, candidate.content);
  assert.equal(candidate.source.kind, "user");
  assert.equal(candidate.source.ref, "s1");
  assert.match(candidate.meta.rule, /^explicit_remember/);
  assert.equal(candidate.meta.extractedAt, NOW);
  assert.ok(Array.isArray(candidate.keywords));
  assert.ok(candidate.keywords.length > 0);
});

test("extract: “记住 + 别忘了 + 时间”识别为 commitment", () => {
  const [candidate] = extractCandidates({ userText: "记住，别忘了明天带伞。", sessionId: "s1", now: NOW });
  assert.equal(candidate.type, "commitment");
  assert.equal(candidate.confidence, 0.9);
  assert.equal(candidate.importance, 0.8);
  assert.equal(candidate.meta.status, "open");
});

test("extract: 我叫/我的名字 抽 profile 并抽到人名实体", () => {
  const [byCall] = extractCandidates({ userText: "我叫林阿元，你呢？", now: NOW });
  assert.equal(byCall.type, "profile");
  assert.ok(byCall.entities.includes("林阿元"));

  const [byName] = extractCandidates({ userText: "我的名字是林阿元。", now: NOW });
  assert.equal(byName.type, "profile");
  assert.ok(byName.entities.includes("林阿元"));
});

test("extract: 我是 -> profile", () => {
  const [candidate] = extractCandidates({ userText: "我是做前端的。", now: NOW });
  assert.equal(candidate.type, "profile");
  assert.ok(candidate.content.includes("我是"));
});

test("extract: 喜欢/讨厌 -> profile，习惯/偏好 -> procedural，confidence 0.8", () => {
  const [like] = extractCandidates({ userText: "我喜欢在雨天听爵士乐。", now: NOW });
  assert.equal(like.type, "profile");
  assert.equal(like.confidence, 0.8);
  assert.equal(like.importance, 0.6);

  const [hate] = extractCandidates({ userText: "我讨厌香菜。", now: NOW });
  assert.equal(hate.type, "profile");

  const [habit] = extractCandidates({ userText: "我习惯晚上十一点后工作。", now: NOW });
  assert.equal(habit.type, "procedural");

  const [preference] = extractCandidates({ userText: "我偏好清淡口味。", now: NOW });
  assert.equal(preference.type, "procedural");
});

test("extract: 答应/约好/提醒我 + 时间词 -> commitment", () => {
  const [promise] = extractCandidates({ userText: "我答应你明天下午三点把报告发你。", now: NOW });
  assert.equal(promise.type, "commitment");
  assert.equal(promise.importance, 0.8);
  assert.equal(promise.confidence, 0.8);
  assert.equal(promise.meta.status, "open");
  // entities 不再收时间词（设计见 extract.js：时间词是限定词，落 meta.timePhrase）。
  // 旧断言 entities.includes("明天") 已经落后于实现，这里改为验证时间落点。
  assert.equal(promise.meta.timePhrase, "明天");

  const [reminder] = extractCandidates({ userText: "提醒我明天下午三点开会。", now: NOW });
  assert.equal(reminder.type, "commitment");
});

test("extract: 今天/昨天/上次 + 事件 -> episodic，importance 0.5", () => {
  const [past] = extractCandidates({ userText: "昨天我们去了西湖，还吃了桂花糕。", now: NOW });
  assert.equal(past.type, "episodic");
  assert.equal(past.importance, 0.5);
  // 同上：时间词进 meta.timePhrase，不进 entities。
  assert.ok(past.meta.timePhrase, "应记录时间短语");
  assert.ok(past.entities.includes("西湖"), "地名仍应进 entities");

  const [lastTime] = extractCandidates({ userText: "上次我们一起看了海。", now: NOW });
  assert.equal(lastTime.type, "episodic");
});

test("extract: 过敏/宠物/生日/初见/无时间承诺/在学 都能抽取", () => {
  const [allergy] = extractCandidates({ userText: "我对花生过敏，不能吃花生。", now: NOW });
  assert.equal(allergy.type, "profile");
  assert.equal(allergy.meta.rule, "allergy");

  const [pet] = extractCandidates({ userText: "我养了一只猫叫豆豆。", now: NOW });
  assert.equal(pet.type, "profile");
  assert.equal(pet.meta.rule, "pet");

  const [birthday] = extractCandidates({ userText: "我的生日是 5 月 12 日。", now: NOW });
  assert.equal(birthday.type, "profile");
  assert.equal(birthday.meta.rule, "birthday");

  const [firstMeet] = extractCandidates({ userText: "我们第一次见面是在公司楼下的咖啡馆。", now: NOW });
  assert.equal(firstMeet.type, "relationship");
  assert.equal(firstMeet.meta.rule, "first_meeting");

  const [promise] = extractCandidates({ userText: "我答应帮你查一下显卡价格。", now: NOW });
  assert.equal(promise.type, "commitment");
  assert.equal(promise.meta.status, "open");

  const studyCandidates = extractCandidates({ userText: "我最近在学 Rust。", now: NOW });
  assert.ok(studyCandidates.some((candidate) => candidate.meta.rule === "study"));
});

test("extract: 单条文本最多 3 条候选", () => {
  const candidates = extractCandidates({
    userText: "记住我叫林阿元。我答应你明天交报告。我喜欢下雨天。昨天去了西湖。今天我加班到很晚。",
    now: NOW,
  });
  assert.equal(candidates.length, 3);
  const types = new Set(candidates.map((candidate) => candidate.type));
  assert.ok(types.has("profile"));
  assert.ok(types.has("commitment"));
});

test("extract: 显式“记住”后同句不再被其他规则重复抽取", () => {
  const candidates = extractCandidates({ userText: "记住我喜欢咖啡。", now: NOW });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].meta.rule.startsWith("explicit_remember"), true);
});

test("extract: 重复句子去重", () => {
  const candidates = extractCandidates({ userText: "我喜欢咖啡。我喜欢咖啡。", now: NOW });
  assert.equal(candidates.length, 1);
});

test("extract: summary 截断到 120 字以内，content 保留但不超过 1000 字", () => {
  const candidates = extractCandidates({ userText: "记住" + "我喜欢在雨天听爵士乐".repeat(20) + "。", now: NOW });
  assert.equal(candidates.length, 1);
  assert.ok(candidates[0].summary.length <= 120);
  assert.ok(candidates[0].summary.endsWith("…"));
  assert.ok(candidates[0].content.length <= 1000);
  assert.ok(candidates[0].content.length > candidates[0].summary.length);
});

test("extract: 空输入/无规则命中返回空数组", () => {
  assert.deepEqual(extractCandidates({ userText: "" }), []);
  assert.deepEqual(extractCandidates({}), []);
  assert.deepEqual(extractCandidates({ userText: "   \n  " }), []);
  assert.deepEqual(extractCandidates({ userText: "好的。" }), []);
  assert.deepEqual(extractCandidates({ userText: 123 }), []);
  // v0.6.1：助手侧的普通断言现在会被抽取（此前完全不入库）。
  // 「记得提醒你明天带伞」是助手的约定，属于该记的内容。
  assert.equal(extractCandidates({ assistantText: "记得提醒你明天带伞。" }).length, 1);
  // 纯附和/情绪仍然不入库。
  assert.deepEqual(extractCandidates({ assistantText: "嗯嗯，好呀。" }), []);
  assert.deepEqual(extractCandidates({ assistantText: "别太难过了。" }), []);
});

test("extract: 候选字段满足 item partial 契约", () => {
  const [candidate] = extractCandidates({ userText: "我偏好安静的咖啡馆。", now: NOW });
  assert.equal(typeof candidate.type, "string");
  assert.equal(typeof candidate.content, "string");
  assert.equal(typeof candidate.summary, "string");
  assert.ok(Array.isArray(candidate.entities));
  assert.ok(Array.isArray(candidate.keywords));
  assert.ok(candidate.importance > 0 && candidate.importance <= 1);
  assert.ok(candidate.confidence > 0 && candidate.confidence <= 1);
  assert.equal(typeof candidate.source, "object");
  assert.equal(typeof candidate.meta, "object");
});

test("extract M1: 家人称呼+名字 抽 profile 与实体", () => {
  const [candidate] = extractCandidates({ userText: "我妈叫王秀兰。", now: NOW });
  assert.equal(candidate.type, "profile");
  assert.equal(candidate.meta.rule, "family_relation");
  assert.ok(candidate.entities.includes("王秀兰"));
});

test("extract M1: 居住地 + 生日（无“我的”）+ 过敏 都能抽", () => {
  const [residence] = extractCandidates({ userText: "我家住在南京。", now: NOW });
  assert.equal(residence.meta.rule, "residence");
  assert.ok(residence.entities.includes("南京"));

  const [birthday] = extractCandidates({ userText: "我生日是 7 月 4 日。", now: NOW });
  assert.equal(birthday.type, "profile");
  assert.equal(birthday.meta.rule, "birthday");
  assert.ok(birthday.content.includes("7 月 4"));

  const [allergy] = extractCandidates({ userText: "我对芒果过敏。", now: NOW });
  assert.equal(allergy.meta.rule, "allergy");
});

test("extract M1: 宠物名字归一化为“我的X叫Y”，支持逗号/名字叫", () => {
  const [cat] = extractCandidates({ userText: "我养了两只猫，一只叫年糕。", now: NOW });
  assert.equal(cat.meta.rule, "pet");
  assert.equal(cat.summary, "我的猫叫年糕");
  assert.ok(cat.content.includes("两只"));

  const [dog] = extractCandidates({ userText: "我有一只狗，名字叫可乐。", now: NOW });
  assert.equal(dog.meta.rule, "pet");
  assert.equal(dog.summary, "我的狗叫可乐");
});

test("extract M1: 日常习惯/公司/手机号/不吃/出差/童年/在学/约好", () => {
  const [daily] = extractCandidates({ userText: "我每天早上跑步三公里。", now: NOW });
  assert.equal(daily.type, "procedural");
  assert.equal(daily.meta.rule, "daily_habit");

  const [company] = extractCandidates({ userText: "我在一家做医疗器械的公司上班。", now: NOW });
  assert.equal(company.meta.rule, "company");
  assert.ok(company.content.includes("医疗器械"));

  const [phone] = extractCandidates({ userText: "我的手机号是 13900001111。", now: NOW });
  assert.equal(phone.meta.rule, "private_number");
  assert.ok(phone.entities.includes("13900001111"));

  const [diet] = extractCandidates({ userText: "我不吃辣。", now: NOW });
  assert.equal(diet.meta.rule, "dietary");

  const [trip] = extractCandidates({ userText: "我下周三要去北京出差。", now: NOW });
  assert.equal(trip.type, "episodic");
  assert.equal(trip.meta.rule, "travel");
  assert.ok(trip.content.includes("北京"));

  const [childhood] = extractCandidates({ userText: "我小时候在成都长大。", now: NOW });
  assert.equal(childhood.meta.rule, "childhood_place");
  assert.ok(childhood.entities.includes("成都"));

  const [study] = extractCandidates({ userText: "我最近在准备日语 N2。", now: NOW });
  assert.equal(study.meta.rule, "study");
  assert.ok(study.content.includes("日语"));

  const [promise] = extractCandidates({ userText: "我们约好周六一起爬山。", now: NOW });
  assert.equal(promise.type, "commitment");
  assert.equal(promise.meta.status, "open");

  const [wifi] = extractCandidates({ userText: "我家的 Wi-Fi 密码是 889900。", now: NOW });
  assert.equal(wifi.meta.rule, "private_number");
  assert.ok(wifi.content.includes("889900"));
});

test("extract M1: heldout 20 条全部覆盖且摘要含预期关键词", () => {
  const { facts } = JSON.parse(readFileSync(new URL("../eval/heldout-facts.json", import.meta.url), "utf8"));
  let covered = 0;
  for (const fact of facts) {
    const candidates = extractCandidates({ userText: fact.text, sessionId: "heldout" });
    assert.ok(candidates.length >= 1, "抽不到候选: " + fact.text);
    covered += 1;
    const blob = candidates.map((candidate) => candidate.content + " " + candidate.summary).join(" ");
    assert.ok(
      fact.expect.some((expected) => blob.includes(expected)),
      "预期关键词缺失: " + fact.text + " => " + blob,
    );
  }
  assert.equal(covered, facts.length);
  assert.ok(covered >= 18, "覆盖率需 >= 18/20");
});

test("extract M1: 闲聊与疑问句不误抽", () => {
  const chitchat = [
    "今天有点累。",
    "晚上吃什么好呢？",
    "今天天气不错。",
    "嗯嗯，好的。",
    "我的猫叫什么？",
    "我喜欢什么？",
    "我住在哪里？",
    "我妈叫什么？",
    "我答应什么？",
  ];
  for (const text of chitchat) {
    assert.deepEqual(extractCandidates({ userText: text }), [], "误抽: " + text);
  }
});

test("extract M1: “我妈叫我回家吃饭”不会被当成名字", () => {
  const candidates = extractCandidates({ userText: "我妈叫我回家吃饭。", now: NOW });
  assert.ok(candidates.every((candidate) => candidate.meta.rule !== "family_relation"));
});

test("extract M1-v4: 公司/每周日程/耐受/标识信息/出行/学校 通用句式", () => {
  const [work] = extractCandidates({ userText: "我在银行做风控。", now: NOW });
  assert.equal(work.type, "profile");
  assert.equal(work.meta.rule, "company");
  assert.ok(work.content.includes("银行"));

  const [weekly] = extractCandidates({ userText: "我每周三晚上去游泳。", now: NOW });
  assert.equal(weekly.type, "procedural");
  assert.equal(weekly.meta.rule, "weekly_schedule");

  const [tolerance] = extractCandidates({ userText: "我受不了吵闹的环境。", now: NOW });
  assert.equal(tolerance.meta.rule, "tolerance");

  const [staffId] = extractCandidates({ userText: "我的工号是 A1024。", now: NOW });
  assert.equal(staffId.meta.rule, "private_number");
  assert.ok(staffId.content.includes("A1024"));

  const [email] = extractCandidates({ userText: "我的邮箱是 lin@example.com。", now: NOW });
  assert.equal(email.meta.rule, "private_number");
  assert.ok(email.content.includes("lin@example.com"));

  const [trip] = extractCandidates({ userText: "我下个月要去深圳培训。", now: NOW });
  assert.equal(trip.type, "episodic");
  assert.equal(trip.meta.rule, "travel");
  assert.ok(trip.content.includes("深圳"));

  const [campus] = extractCandidates({ userText: "我在武汉读的大学。", now: NOW });
  assert.equal(campus.meta.rule, "education");
  assert.ok(campus.content.includes("武汉"));
});

test("extract M1-v4: heldout-v4 未见说法覆盖 >= 18/20 且含预期关键词", () => {
  const { facts } = JSON.parse(readFileSync(new URL("../eval/heldout-v4.json", import.meta.url), "utf8"));
  let covered = 0;
  for (const fact of facts) {
    const candidates = extractCandidates({ userText: fact.text, sessionId: "heldout-v4" });
    assert.ok(candidates.length >= 1, "抽不到候选: " + fact.text);
    covered += 1;
    const blob = candidates.map((candidate) => candidate.content + " " + candidate.summary).join(" ");
    assert.ok(
      fact.expect.some((expected) => blob.includes(expected)),
      "预期关键词缺失: " + fact.text + " => " + blob,
    );
  }
  assert.ok(covered >= 18, "v4 覆盖率需 >= 18/20，实际 " + covered);
});

test("extract M1-v5: heldout-v5 未见说法覆盖 >= 18/20 且含预期关键词", () => {
  const { facts } = JSON.parse(readFileSync(new URL("../eval/heldout-v5.json", import.meta.url), "utf8"));
  let covered = 0;
  for (const fact of facts) {
    const candidates = extractCandidates({ userText: fact.text, sessionId: "heldout-v5" });
    assert.ok(candidates.length >= 1, "抽不到候选: " + fact.text);
    covered += 1;
    const blob = candidates.map((candidate) => candidate.content + " " + candidate.summary).join(" ");
    assert.ok(
      fact.expect.some((expected) => blob.includes(expected)),
      "预期关键词缺失: " + fact.text + " => " + blob,
    );
  }
  assert.ok(covered >= 18, "v5 覆盖率需 >= 18/20，实际 " + covered);
});
