/**
 * query-rewrite.js — 多轮指代/省略改写（v0.9.0 P4，规则版）。
 *
 * 为什么需要：真实对话里大量 query 是「那次会议呢？」「它修好了吗？」这类**指代/省略**，
 * 直接拿去检索必然召回为零 —— 实测这类 query 是最大的召回漏项之一。
 *
 * ✅ **评测桥现在会给历史**（v1.0 起，别再用旧结论）：
 *   `adapters/bridge.mjs` 的 `renderBlock()` 把最近若干轮先拼成 priorMessages，
 *   `deriveMessages()` 返回 `[...priorMessages, { role: 'user', content: query }]`；
 *   `bench22/lengjing.py` 每道题都通过 `recent` 传最近几轮（默认 BENCH22_RECENT_N=6）。
 *   因此规则版在评测里**有机会生效** —— 前提是 recent 非空且其中确有可替换的实体。
 *   只有在 recent 为空、或宿主不提供 deriveMessages / 不返回历史时，才退化回「无历史」
 *   分支：替换不上就原样返回，不会改错（见下面的设计原则）。
 *   —— 旧注释曾断言「评测里不生效」，那是真实的 bug（桥只喂当前一句），现已修在桥上。
 *
 * 设计原则：
 *   - 只做**确定性替换**，不猜、不调模型；
 *   - 替换不上就原样返回（宁可漏改写，不可改错）；
 *   - 改写结果只用于**召回**，不改变 prompt 里的原始 query。
 */

/**
 * 指代短语（**整体**捕获，不能只抓单字）。
 *
 * 为什么必须整体：若只匹配「那」，「那次会议呢」会被替换成「<实体>次会议呢」——
 * 实测就是这样产生了「下周三次会议呢」这种垃圾 query。
 */
const ANAPHORA_RE = /(?:这个|那个|这件|那件|这次|那次|这位|那位|这里|那里|这样|那样|这些|那些|这种|那种|这事|那事|这回事|它|他|她|该事|上述)/u;

/** 省略式追问：主语缺失，只靠上下文才成立。 */
const ELLIPSIS_RE = /^(?:呢|怎么|怎样|咋样|如何|什么时候|哪天|哪个|多少|几点|谁)[？?]?$/u;

/** 指代短语后面跟的疑问/追问形态：「那次会议呢」「它修好了吗」。 */
const ANAPHORA_WITH_NOUN_RE = new RegExp(ANAPHORA_RE.source + '[一-龥]{0,4}', 'u');

/**
 * 从一段历史文本里抽实体候选，**按「可替换性」排序**。
 *
 * 优先级依据：越具体的对象越能替代指代词。
 *   ① 「X会议 / X面试 / X培训 …」这类**事件对象**（最具体）
 *   ② 「我的/你的 X」这类**归属物**
 *   ③ 日期（可替换「那天」，但替换不了「那件事」）
 *   ④ 「X说 / X问 / X帮」这类**人名称谓**
 *   ⑤ 「X坏了 / 修了 / 到了」这类**动作主语**
 */
function extractEntities(text) {
  const src = String(text || '');
  const out = [];
  const push = (s) => {
    const v = String(s || '').trim();
    if (!v || v.length > 14 || out.includes(v)) return;
    out.push(v);
  };

  // ① 事件对象：X + 事件名词
  for (const m of src.matchAll(/([一-龥]{2,4})(会议|面试|培训|检查|手术|报告|合同|饭局|约|聚会|考试|复诊|出差|搬家|面试)/gu)) push(m[1] + m[2]);
  // ② 归属物：我的/你的/他的/她的 + X
  for (const m of src.matchAll(/(?:我的|你的|他的|她的|自个儿的?)([一-龥]{2,5})/gu)) push(m[1]);
  // ③ 日期
  for (const m of src.matchAll(/(\d{1,2}\s*月\s*\d{1,2}\s*[日号]?|\d{1,2}\s*[日号]|下周[一二三四五六日天]|这周[一二三四五六日天]|明天|后天|月底|月初)/gu)) push(m[1]);
  // ④ 人名称谓：X + 说/问/通知/帮/让/给/跟/和
  for (const m of src.matchAll(/([一-龥]{2,3})(?:说|问|通知|帮|让|给|跟|和|打电话|发消息)/gu)) push(m[1]);
  // ⑤ 动作主语：X + 坏了/修了/丢了/到了/买了/换了
  for (const m of src.matchAll(/([一-龥]{2,5})(?:坏了|修了|修好|丢了|到了|买好|换了|送到)/gu)) push(m[1]);

  return out;
}

/**
 * 改写一条 query。
 *
 * @param {string} query 当前 query
 * @param {string[]} history 历史 user 消息
 * @param {{ lookback?: number }} [options] 只看最近几条历史
 * @returns {{ rewritten: string, changed: boolean, reason: string, entity?: string }}
 */
export function rewriteQuery(query, history, options = {}) {
  const original = String(query || '').trim();
  if (!original) return { rewritten: '', changed: false, reason: 'empty' }

  const lookback = Number.isFinite(options.lookback) && options.lookback > 0
    ? Math.floor(options.lookback)
    : 3
  const recent = (Array.isArray(history) ? history : [])
    .filter((t) => typeof t === 'string' && t.trim())
    .slice(-lookback)
    .reverse()

  const hasAnaphora = ANAPHORA_RE.test(original)
  const isEllipsis = ELLIPSIS_RE.test(original)
  if (!hasAnaphora && !isEllipsis) return { rewritten: original, changed: false, reason: 'no-anaphora' }
  if (recent.length === 0) return { rewritten: original, changed: false, reason: 'no-history' }

  for (const turn of recent) {
    const entities = extractEntities(turn)
    if (entities.length === 0) continue
    const entity = entities[0]

    // 省略式追问（「呢？」「什么时候？」）→ 把实体接到后面
    if (isEllipsis) {
      return { rewritten: original.replace(/[？?]$/u, '') + ' ' + entity, changed: true, reason: 'ellipsis+entity', entity }
    }

    // 指代短语 → **整体**替换为实体
    // 「那次会议呢」→「<实体>会议呢」；先试「指代+名词」整体，再试裸指代
    const replaced = original.replace(ANAPHORA_WITH_NOUN_RE, (match) => entity + match.replace(ANAPHORA_RE, ''))
    if (replaced !== original && !ANAPHORA_RE.test(replaced)) {
      return { rewritten: replaced, changed: true, reason: 'anaphora→entity', entity }
    }
  }
  return { rewritten: original, changed: false, reason: 'no-entity-found' }
}

export default { rewriteQuery }
