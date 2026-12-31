'use strict';

/**
 * EventNormalizer — 多来源事件归一化层（P2-2）
 *
 * 存在的唯一理由：同一件"用户行为"从几条协议通道进来，各自解析、各自去重 → 必漏。
 * 本项目已是同类第三次（进场 INTERACT_WORD / ENTRY_EFFECT、弹幕 WS / gethistory、两套搜索）。
 * 这里把「来源 → 统一事件」收敛到一个函数：normalize(raw, seen)。
 *
 * 归一化后事件 = 原事件字段 + 三个统一字段：
 *   kind      : 语义类型（下游判断用，不再关心来源）
 *               danmaku | enter | follow | share | gift | superchat | guard | like | watched | online
 *               （未知 type 原样透传，kind=type —— 保持旧行为不吞）
 *   source    : 'ws' | 'history' | 'debug'（来源标记，只用于排查）
 *   dedupeKey : 去重/合并 key —— **统一在这里算好，下游不再各自拼 key**
 *               danmaku  : text|sendtime（双通道去重；无 sendtime 时为空）
 *               antispamKey: text|uid（防刷屏窗口；无 uid 时为空）
 *               gift     : uid|giftName（连击合并：同一人同一礼物 3 秒累计）
 *               enter    : enter:uid:<uid> / enter:name:<name>（进场双通道判重）
 *               follow/share: follow:<uid|name> / share:<uid|name>（仅标记，不判重）
 *
 * ★进场双通道去重（P2 验收点②）★
 *   INTERACT_WORD / INTERACT_WORD_V2（msg_type=1，type='enter'，有 uid+uname）
 *   和 ENTRY_EFFECT（type='effect_enter'，往往只有 uname）描述的是**同一次进场**。
 *   以前两条都进 handleEvent → 都进 bufferEnter，靠 2 秒合并窗口按昵称 Set 勉强凑合：
 *   两条隔开超过 2 秒就念两次；面板事件日志也记两条。
 *   现在：kind 都是 'enter'，在**归一化层**就判重（window 默认 3 秒，可调）：
 *     - 同一 uid（两次都带 uid）→ 第 2 条直接丢弃（return null）
 *     - 只有一方带 uname → 用 uname 桥接判重（先到者记 uid+name 两把 key）
 *     - ★同名不同 uid 的两个人不误杀★：name key 里存了来者的 uid，
 *       新来的带 uid 且与旧 uid 不同 → 不算重复，照常放行
 *     - 缺任何身份（无 uid 也无 uname）→ 无法判重 → 照常放行（宁多念一次不吞正常进场）
 *     - 不是进场（关注 msg_type=2 / 分享 msg_type=3）不参与判重（follow/share 各有语义）
 *   seen Map 由调用方传入**会话级**的 session.enterSeen：随 session.dispose() 自动变新 Map，
 *   断开重连后不会把上一场的人误当重复（P1 的 Session 正好接住它，不用手工清）。
 *
 * ★为什么只归一化"场外"事件，不重写协议解码★
 *   lib/bilibili.js 的 parseCommand 负责把 B站原始 JSON（info[0][4]、data.pb…）解析成
 *   **带 type 的原始事件** —— 原始下标只在那一层出现（协议解码层）。本模块不碰原始下标，
 *   只做"这份已解码事件属于哪一类语义、来自哪个源、去重 key 是什么、是不是重复"。
 *   历史通道（gethistory）的 timeline→秒 时间戳换算也收在这里（_fromHistory），
 *   不再散在 pollHistory 里手工拼一条假 danmaku 事件。
 */

const DEFAULT_ENTER_WINDOW_MS = 3000;

/** B站 gethistory 的 timeline 字符串 "2026-08-28 16:43:06" → 秒级时间戳（与 WS sendtime 对齐） */
function timelineToSec(timeline) {
  if (!timeline || typeof timeline !== 'string') return 0;
  const ms = new Date(timeline.replace(/-/g, '/')).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

/** 昵称归一（与 server.js cleanName 同口径）：<%昵称%> → 昵称；剥标签与残留符号 */
function keyName(s) {
  return String(s == null ? '' : s)
    .replace(/<%([^%]+)%>/g, '$1')
    .replace(/<[^>]*>/g, '')
    .replace(/[<>%]/g, '')
    .trim();
}

const KIND_OTHER = {
  superchat: 'superchat',
  welcome: 'guard',
  guard: 'guard',
  like_click: 'like',
  like_update: 'like',
  watched: 'watched',
  online: 'online',
};

class EventNormalizer {
  /**
   * @param {object} [opts]
   *   now            : () => number   时钟（测试注入；默认 Date.now）
   *   enterWindowMs  : number        进场双通道判重窗口（毫秒，默认 3000）
   */
  constructor(opts) {
    const o = opts || {};
    this.now = typeof o.now === 'function' ? o.now : () => Date.now();
    const w = Number(o.enterWindowMs);
    this.enterWindowMs = w > 0 ? w : DEFAULT_ENTER_WINDOW_MS;
    this.stats = { normalized: 0, droppedDuplicate: 0, rejected: 0, fromHistory: 0 };
  }

  /**
   * 归一化入口。
   * @param {object} raw  事件。两种形态：
   *   ① 已解码事件：{ type, ...字段, source?, ts? }（WS / debug）
   *   ② 历史原始条目：{ source:'history', item:{ uid, nickname, text, timeline } }
   * @param {Map} [seen]  会话级进场判重表（session.enterSeen = Map<key,{ts,uid}>）；不传则不判重
   * @returns {object|null} 归一化事件；null = 非法（rejected）或重复（droppedDuplicate）
   */
  normalize(raw, seen) {
    if (!raw || typeof raw !== 'object') { this.stats.rejected++; return null; }

    // ① 历史来源：原始条目 → 统一 danmaku 事件（timeline 解析只在模块里做一次）
    if (raw.source === 'history' && raw.item && typeof raw.item === 'object') {
      const m = raw.item;
      const time = timelineToSec(m.timeline);
      const base = {
        type: 'danmaku', uid: m.uid, uname: m.nickname || '观众', text: m.text,
        time, ts: this.now(),
      };
      this.stats.fromHistory++;
      return this._danmaku(base, this.now(), 'history');
    }

    // ② 已解码事件（WS / debug / 其它已带 type 的）
    const type = raw.type;
    if (typeof type !== 'string' || !type) { this.stats.rejected++; return null; }
    const ts = Number(raw.ts) || this.now();
    const source = raw.source || 'ws';

    if (type === 'danmaku') return this._danmaku(raw, ts, source);
    if (type === 'enter' || type === 'effect_enter') return this._enter(raw, ts, source, seen);
    if (type === 'gift') {
      const key = (raw.uid || raw.uname || '') + '|' + (raw.giftName || '');
      return this._done(raw, ts, source, 'gift', key);
    }
    const kind = KIND_OTHER[type] || type;
    return this._done(raw, ts, source, kind, '');
  }

  /** 产出归一化事件（浅拷贝 + 三个统一字段；原字段全部保留给下游） */
  _out(raw, ts, source, kind, dedupeKey, antispamKey) {
    return Object.assign({}, raw, {
      ts, source, kind, dedupeKey,
      ...(antispamKey !== undefined ? { antispamKey } : {}),
    });
  }

  _done(raw, ts, source, kind, dedupeKey) {
    this.stats.normalized++;
    return this._out(raw, ts, source, kind, dedupeKey);
  }

  /** 弹幕（WS / gethistory / debug 三来源同一个出口） */
  _danmaku(raw, ts, source) {
    const text = raw.text == null ? '' : String(raw.text);
    // 与旧 shouldSpeak 的 key 口径一致（text|sendtime / text|uid），只是改在归一化层算
    const dedupeKey = raw.time ? (text + '|' + raw.time) : '';
    const antispamKey = raw.uid ? (text + '|' + raw.uid) : '';
    this.stats.normalized++;
    return this._out(raw, ts, source, 'danmaku', dedupeKey, antispamKey);
  }

  /** 进场族：普通进场 / 关注 / 分享 / 特效进场。只有 kind='enter' 参与双通道判重 */
  _enter(raw, ts, source, seen) {
    const msgType = raw.msgType;
    const kind = raw.type === 'effect_enter' ? 'enter'
      : (msgType === 2 ? 'follow' : (msgType === 3 ? 'share' : 'enter'));

    if (kind !== 'enter') {
      const id = raw.uid || keyName(raw.uname) || '';
      return this._done(raw, ts, source, kind, kind + ':' + id);
    }

    const now = this.now();
    const win = this.enterWindowMs;
    const uidKey = raw.uid ? ('enter:uid:' + raw.uid) : '';
    const nm = keyName(raw.uname);
    const nameKey = nm ? ('enter:name:' + nm) : '';

    if (seen && typeof seen.get === 'function') {
      // 判重：先 uid（精确），后 name（桥接 effect_enter / 无 uid 的那条）
      if (uidKey) {
        const v = seen.get(uidKey);
        if (v && (now - v.ts) < win) { this.stats.droppedDuplicate++; return null; }
      }
      if (nameKey) {
        const v = seen.get(nameKey);
        if (v && (now - v.ts) < win) {
          // ★同名不同 uid 不误杀★：只有"旧记录带 uid 且与新 uid 不同"才放过（= 另一个人）
          const differentKnownUser = raw.uid && v.uid && String(v.uid) !== String(raw.uid);
          if (!differentKnownUser) { this.stats.droppedDuplicate++; return null; }
        }
      }
      // 记录（uid + name 两把 key 都写，另一条通道拿任意一把都能撞上）
      if (uidKey) seen.set(uidKey, { ts: now, uid: raw.uid });
      if (nameKey) seen.set(nameKey, { ts: now, uid: raw.uid || null });
      this._pruneSeen(seen, now);
    } else if (!uidKey && !nameKey) {
      // 连 name 都没有：无法判重，照常放行（下面统一出口）
    }

    this.stats.normalized++;
    return this._out(raw, ts, source, 'enter', uidKey || nameKey);
  }

  /** 惰性清理过期判重项（表大时才扫，进场频率下几乎零开销） */
  _pruneSeen(seen, now) {
    if (seen.size <= 64) return;
    const cut = now - this.enterWindowMs;
    for (const [k, v] of seen) {
      if (!v || v.ts <= cut) seen.delete(k);
    }
  }
}

module.exports = { EventNormalizer, timelineToSec, keyName, DEFAULT_ENTER_WINDOW_MS };
