/**
 * factkey.js — 事实槽位（fact key）推断：把"同一件事的不同版本"归到同一个槽位。
 *
 * 为什么需要：记忆里"我原来住杭州 / 去年搬到苏州了"是两条独立记录，
 * 纯相似度/embedding 分不出谁是当前状态；但只要它们共享槽位 `居住地`，
 * 写入侧就能确定地做 **supersede**（旧的标 validTo/supersededBy，检索只回当前值）。
 *
 * 设计原则：
 * - 确定性启发式，不调用模型；LLM 抽取若能给出 factKey/factValue 优先用它；
 * - 只覆盖高频、状态型事实（居住地/手机号/密码/生日/工作/偏好/端口/模型/审批策略…）；
 * - 过敏是"多项并存"而不是单一状态（花粉+芒果都成立），**不**作为超槽位，避免误取代；
 * - 主语（我妈/我爸/我女儿）进 key，避免把"我妈住南京"当成用户自己的居住地；
 * - 拿不准就返回 null（宁可不合并，也不要把两件不同的事合并掉）。
 */

const PARTS = ["了", "的", "啦", "呢", "吧", "啊", "哦", "呀", "嘛"];

/** 传闻/假设/转述语气：这类句子描述的是"别人说的可能性"，不是用户当前状态。 */
const RUMOR_OR_HYPOTHETICAL_RE =
  /(?:可能|也许|大概|或许|说不定|听说|据[说称]|传说|传闻|转述|据说|要是|如果|假如|万一|会不会|是不是要|打算|准备要)/u;

function clip(value, max = 40) {
  const text = String(value == null ? "" : value).replace(/\s+/gu, " ").trim();
  return text.length <= max ? text : text.slice(0, max);
}

/** 值归一：去首尾助词/标点、统一小写、去空格，用于判断"是不是同一个值"。 */
export function normalizeFactValue(value) {
  let text = String(value == null ? "" : value).replace(/\s+/gu, "").trim();
  text = text.replace(/^[，,。.、；;：:！!？?~～\-—]+|[，,。.、；;：:！!？?~～\-—]+$/gu, "");
  let changed = true;
  while (changed) {
    changed = false;
    for (const part of PARTS) {
      if (text.endsWith(part) && text.length > part.length + 1) {
        text = text.slice(0, -part.length);
        changed = true;
      }
    }
  }
  return text.toLowerCase();
}

/**
 * 第三方主语判定（factkey 用）：
 * 句首/前 8 字出现第三人称或"别人在说"标记，且没有「我+亲属」主语时，视为在讲别人。
 * 只用高频关系词与第三人称代词，宁漏不误（漏了只是不合并，误了会污染用户槽位）。
 */
const THIRD_PARTY_HEAD_RE =
  /^(?:他|她|他们|她们|对方|别人|人家|隔壁|邻居|房东|师傅|同事|朋友|同学|老板|客户|[A-Za-z\u4e00-\u9fff]{2,4}(?=说|讲|问|让|叫|告诉|觉得|认为))/u;

/**
 * 常见姓氏（第三方主语识别用）。只认高频姓，避免把「我住」「他说」这类普通字当成名字。
 */
const SURNAMES = "王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方邹孟熊秦邱江尹薛段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤";

/**
 * 第三方主语判定：句首就是第三人称/关系词，或者是「姓+名」开头的转述。
 *
 * 为什么要这么严：v0.6.4 第一次写成「任意 2-3 汉字 + 说/在」，
 * 结果把「我住在杭州」里的「我住」也当成名字，正常句子全被拦了。
 */
function isThirdPartySubject(text) {
  const head = String(text || "").trim();
  if (!head) return false;
  if (THIRD_PARTY_HEAD_RE.test(head)) return true;
  // 「李楠午饭时说…」：姓 + 1-2 字名 + 时间/谓语
  const nameMatch = head.match(/^([\u4e00-\u9fff]{2,3})(?=午饭|上午|下午|晚上|说|讲|刚|在|跟|和|昨天|今天)/u);
  if (!nameMatch) return false;
  return SURNAMES.includes(nameMatch[1][0]);
}

/** 亲属名词表（factkey 主语识别用）。 */
const KIN_NOUNS = "妈|妈妈|母亲|爸|爸爸|父亲|女儿|儿子|老婆|老公|妻子|丈夫|女朋友|男朋友|弟弟|妹妹|哥哥|姐姐|猫|狗|宠物";

/**
 * 主语：识别「我+亲属/宠物」这种明确换主语的模式，其他返回空。
 *
 * v0.6.4：不再只认句首 —— 「我说我妈住在绍兴」里亲属出现在句中，
 * 只认开头会把它的居住地记成用户自己的（误合并同类问题）。这里扫描前 12 字内的
 * 「我(的)?亲属」，命中即视为亲属主语；句首的「我」单独出现仍返回空。
 */
function subjectOf(text) {
  const head = String(text || "").slice(0, 12);
  const match = head.match(new RegExp(`(?:我|用户|主人)的?(${KIN_NOUNS})`, "u"));
  return match ? match[1] : "";
}

const RULES = [
  // v0.6.4 修：旧写法不检查主语，于是「李楠说隔壁铺子可能要搬去河坊街」被当成用户居住地，
  // 既污染了槽位、又把这条转述标成 superseded（实测 2 题因此查不到证据）。
  // 现在：① 必须出现「我」（或亲属主语，由 subjectOf 处理）；② 排除传闻/假设语境。
  // v0.6.4：撤掉「必须出现我」的强约束（会误伤「去年搬到苏州了」这种省略主语的正常句子），
  // 改用后面的「第三方主语」守卫来排除转述别人的句子。
  { key: "居住地", re: /(?:租住在|租房在|居住在|住在|定居在|搬到|搬去|家在|老家在|住)([^\s，。！？,；;、]{2,12})/u },
  { key: "生日", re: /生日(?:是|为|：|:)?\s*([0-9]{1,2}\s*月\s*[0-9]{1,2}\s*日?|[0-9]{1,2}\s*月\s*[0-9]{1,2})/u },
  { key: "手机号", re: /(?:手机号|手机|电话|联系方式)(?:又|再|也)?(?:是|为|改成|改回|换成|改为|变成|：|:)?了?\s*([0-9+\-\s]{6,20})/u },
  { key: "密码", re: /(?:密码|口令)(?:又|再|也)?(?:是|为|改成|改回|换成|变成|设为|：|:)?了?\s*([^\s，。；;]{4,30})/u },
  { key: "工作单位", re: /(?:在|于)([^\s，。！？]{1,20}?)(?:上班|工作|当老师|读研|读书)/u },
  { key: "主力模型", re: /主力(?:的)?(?:模型)?(?:换成|改为|是|用)\s*([^\s，。！？]{1,20})/u },
  { key: "主力模型", re: /用\s*([^\s，。！？]{1,20})\s*(?:当|做)主力/u },
  { key: "主力模型", re: /主力(?:模型)?(?:就)?是\s*([^\s，。！？]{1,20})/u },
  { key: "端口", re: /端口(?:是|为|改成了|改成|改回|改到|设为|设成)?\s*([0-9]{2,6})/u },
  { key: "颜色偏好", re: /最喜欢的?颜色(?:是|为|：|:)?\s*([^\s，。！？]{1,10})/u },
  { key: "电影偏好", re: /最喜欢的?电影(?:是|为|：|:)?\s*([^\s，。！？《》]{1,20})/u },
  { key: "审批策略", re: /approval\s*policy[^a-z]{0,16}(ask|never|auto|on-request)/iu },
];

/**
 * 推断事实槽位。
 * @param {string} text 记忆正文/摘要
 * @param {{ factKey?: string, factValue?: string }} [explicit] LLM 抽取给的显式槽位（优先）
 * @returns {{ key: string, value: string } | null}
 */
export function inferFactKey(text, explicit = {}) {
  const explicitKey = clip(explicit?.factKey, 40).trim();
  if (explicitKey) {
    const explicitValue = clip(explicit?.factValue, 40).trim();
    return { key: explicitKey, value: explicitValue ? normalizeFactValue(explicitValue) : "" };
  }
  const source = String(text || "");
  if (!source.trim()) return null;
  // v0.6.4：传闻 / 假设 / 转述的句子不进事实槽位。
  // 这类内容是「谁说了什么」的叙述，被误当成状态更新会同时造成两个问题：
  //   ① 错误合并到用户自己的槽位（"他说可能要搬去河坊街" → 居住地=河坊街）；
  //   ② 把原始转述条目标成 superseded，于是"是谁说的/有没有看到告示"永远查不到。
  // 只拦"可能/听说/据说/要是/假如"这类不确定或条件语气，正常陈述不受影响。
  if (RUMOR_OR_HYPOTHETICAL_RE.test(source)) return null;
  // 第三方主语守卫：句子里明确在讲"别人的状态"（他/她/李楠/邻居…）而不含「我+亲属」时，
  // 不能记进用户自己的槽位。否则「隔壁铺子可能要搬去河坊街」会写成用户的居住地。
  if (!subjectOf(source) && isThirdPartySubject(source)) return null;
  const subject = subjectOf(source);
  for (const rule of RULES) {
    const match = source.match(rule.re);
    if (!match) continue;
    const rawValue = clip(match[1], 24);
    const value = normalizeFactValue(rawValue);
    if (!value) continue;
    return { key: subject ? subject + "|" + rule.key : rule.key, value };
  }
  return null;
}

/** 两条记忆是否同一槽位的同一个值（重复写入 → NOOP）。 */
export function isSameFact(factA, factB) {
  if (!factA || !factB) return false;
  if (factA.key !== factB.key) return false;
  return normalizeFactValue(factA.value) === normalizeFactValue(factB.value);
}

/** 从记忆对象里取槽位：meta.factKey/factValue 优先，其次文本推断。 */
export function factOf(item) {
  if (!item || typeof item !== "object") return null;
  const meta = item.meta && typeof item.meta === "object" ? item.meta : {};
  return inferFactKey(item.summary || item.content || "", { factKey: meta.factKey, factValue: meta.factValue });
}