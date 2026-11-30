/**
 * tokenize.js — 中英混合分词、归一化与 token 估算（纯 ESM，零依赖）。
 * 契约：M0-CONTRACT.md tokenize.js 一节。
 */

const CJK_RANGE = "\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\u{20000}-\\u{2fa1f}";
const CJK_CHAR_RE = new RegExp(`[${CJK_RANGE}]`, "u");
// 一次扫描同时匹配 CJK 连续片段与拉丁/数字连续片段，保证 token 顺序与原文一致。
const SCAN_RE = new RegExp(`[${CJK_RANGE}]+|[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*`, "gu");

/**
 * 归一化文本：全角转半角、去掉零宽字符、合并空白并去首尾空格。
 * @param {string} text
 * @returns {string}
 */
export function normalize(text) {
  if (typeof text !== "string" || text.length === 0) return "";
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code >= 0xff01 && code <= 0xff5e) out += String.fromCodePoint(code - 0xfee0);
    else if (code === 0x3000) out += " ";
    else if (code === 0x200b || code === 0xfeff || code === 0x200c || code === 0x200d) continue;
    else out += ch;
  }
  return out.replace(/\s+/gu, " ").trim();
}

/**
 * 分词：CJK 连续片段取相邻二元组（单字片段保留单字），拉丁字母/数字取小写整词，按出现顺序去重。
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  const normalized = normalize(text);
  if (!normalized) return [];
  const seen = new Set();
  const tokens = [];
  const push = (token) => {
    if (token && !seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  };
  for (const match of normalized.matchAll(SCAN_RE)) {
    const chunk = match[0];
    // 修复：必须按**码点**取首字符。chunk[0] 取的是 UTF-16 code unit，
    // 扩展 B 区汉字（U+20000+，代理对）会取到孤立高代理，CJK_CHAR_RE 不匹配 →
    // 整个 CJK 片段落入拉丁分支，中文二元组分词静默失效。
    if (CJK_CHAR_RE.test(Array.from(chunk)[0] || "")) {
      const chars = Array.from(chunk);
      if (chars.length === 1) push(chars[0]);
      else for (let i = 0; i + 1 < chars.length; i++) push(chars[i] + chars[i + 1]);
    } else {
      push(chunk.toLowerCase().replace(/[._-]+$/u, ""));
    }
  }
  return tokens;
}

/**
 * 估算 token 数：CJK 1.5/字 + 其他字符 1/4，向上取整，最小 1。
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  const normalized = normalize(text);
  if (!normalized) return 1;
  let cjk = 0;
  let other = 0;
  for (const ch of normalized) {
    if (CJK_CHAR_RE.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(cjk * 1.5 + other / 4));
}
