'use strict';

/**
 * 纯文本/编码工具（P4-2b 从 server.js 抽出）
 * 共同点：无 IO、不读全局 state —— 参数一律显式传入，可 require、可单测。
 * 行为与原 server.js 内同名函数逐字一致；带 state 依赖的两处（词表、昵称上限）由 server.js 薄封装注入。
 */

// 屏蔽词：数组遍历每项独立匹配（"广告"/"芜湖"是两个词分别屏蔽）
function isBlocked(text, words) {
  if (!Array.isArray(words) || !words.length) return false;
  return words.some(w => w && text.includes(w));
}

// 判断弹幕是否"只有表情"：B站 [xxx] 表情 + Unicode emoji 占满整条（空格忽略）
function isOnlyEmoji(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  const cleaned = s.replace(/\[[^\]]*\]/g, '').replace(/\s+/g, '');
  if (!cleaned) return true; // 去掉 [表情] 后为空 → 纯表情
  const noEmoji = cleaned.replace(/\p{Extended_Pictographic}/gu, '').replace(/[\u200d\ufe0f]/g, '');
  return noEmoji.length === 0; // 去掉 emoji 后为空 → 纯 emoji
}

// B站匿名化/星号昵称判定（如 "X***"）
function isPrivateUname(name) {
  return typeof name === 'string' && /^[^\s*]\*+$/.test(name);
}

// 清洗 B 站特殊昵称/文案格式（<%xxx%> 会把 < % > 符号都念出来）—— 保留纯文字
// 处理：1) <%xxx%> 包裹 → xxx  2) <...> 任何 HTML 标签剥掉  3) 残留孤立 < > % 剥掉
function cleanName(name) {
  if (typeof name !== 'string') return name;
  return name
    .replace(/<%([^%]+)%>/g, '$1')   // <%花吹_花落%> → 花吹_花落
    .replace(/<[^>]*>/g, '')          // <font> <svg> 等 HTML 标签全部剥掉
    .replace(/[<>%]/g, '')            // 残留孤立符号
    .trim();
}

// 进场昵称截断（上限来自 state.cfg.enterNameMax，由调用方传；null/undefined/非法值沿用原 `?? 20` 语义按 20）
function truncateName(name, max) {
  const n = (max === null || max === undefined || !Number.isFinite(Number(max))) ? 20 : Number(max);
  return (typeof name === 'string' && name.length > n) ? name.slice(0, n) : name;
}

// 登录态指纹：只返回内部用的指纹，**绝不进日志**（SESSDATA 是登录凭证）
function cookieFingerprint(cookie) {
  const s = String(cookie || '');
  if (!s.trim()) return 'guest';
  const pick = (k) => {
    const m = s.match(new RegExp('(?:^|[;,]\\s*)' + k + '=([^;,]*)'));
    return m ? m[1].trim() : '';
  };
  const uid = pick('DedeUserID');
  const sess = pick('SESSDATA');
  if (!uid && !sess) return 'guest';
  return uid + '|' + sess;
}

// WAV PCM16 音量缩放（用于压过音乐时的 TTS 音量）
function scaleWav(buf, factor) {
  if (factor >= 1 || !buf || buf.length <= 44) return buf;
  const out = Buffer.from(buf);
  for (let i = 44; i + 1 < out.length; i += 2) {
    let s = out.readInt16LE(i);
    s = Math.max(-32768, Math.min(32767, Math.round(s * factor)));
    out.writeInt16LE(s, i);
  }
  return out;
}

module.exports = { isBlocked, isOnlyEmoji, isPrivateUname, cleanName, truncateName, cookieFingerprint, scaleWav };
