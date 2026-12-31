'use strict';

/**
 * Session — 会话级状态 + 会话级定时器的**唯一归属**（P1-1）
 *
 * 存在的唯一理由：把「断开时该清哪些东西」从**人肉枚举**变成**结构保证**。
 *
 * 为什么必须收（RC-1 / RC-2 的现场证据）：
 *   server.js 的 stopAll() 里原来是一份手写清单 ——
 *   清 synthQueue、清 pumpTimer、清 enterTimer、清 giftBuffer（还要逐个 clearTimeout）、
 *   清 enterBuffer、清 likeCounter、清 roomStatsTimer、清 dmStatsTimer、清 historyTimer、
 *   清 recentByTime、清 recentByUser、重置 historyLastTs… 十来行。
 *   历史教训就摆在那里：礼物缓冲的兄弟（进场缓冲）漏了，是**后来**才发现补上的；
 *   每加一个会话级缓冲，都得记得回来补一行 —— 靠记性维护的清单，迟早再漏一次。
 *
 * 契约：
 *   new Session(defaults, opts)
 *     defaults : 字段初值表（**唯一需要声明的地方**）—— 见下面 ★第一条★
 *     opts     : { sessionId?, connectSeq? } 起始值（默认 0）
 *   session.setTimeout(fn, ms, ...args) / session.setInterval(fn, ms, ...args)
 *   session.clearTimeout(handle) / session.clearInterval(handle)
 *   session.dispose()   → 清全部登记定时器 + 字段逐键还原成初值 + sessionId +1
 *
 * ★第一条：新增会话级字段 = 往 defaults 里加一行，dispose 一行代码都不用动★
 *   dispose() 里不写任何字段名，只做两件事：
 *     ① 把 _timers 里登记的 handle 全清掉
 *     ② for (k of _keys) this[k] = clone(_defaults[k])
 *   所以「往 defaults 表里加一个 probeBuf: []，不碰 dispose」——
 *   断开重连后 probeBuf 必然是空数组。这就是 P1 的验收点，也是这个类唯一的价值。
 *   ⚠️ 注意区分：**只写 session.probeBuf = [] 不算声明**（不在 defaults 里，
 *   dispose 就不知道该还原它）。反过来说"声明"是必须的、且只需写这一处。
 *
 * ★为什么初值要深拷贝（而不是直接赋值）★
 *   defaults 里的数组/Map 如果被直接赋给字段，会话 1 往里 push 的垃圾，
 *   会话 2 拿到的"初值"就带着上一场的残留 —— 清了个寂寞。
 *   同理 dispose 还原时也必须重新 clone，否则会还原成"被 session 自己改过的那份"。
 *
 * ★为什么 sessionId / connectSeq 不进 defaults★
 *   它们是**只增不减的代次号**，拿来比对「异步结果落地时是否已过期」：
 *     sessionId  : 每次断开/换房间 +1（旧会话的异步判定落地必须被丢弃）
 *     connectSeq : 每次 connectRoom 调用 +1（被取代的那次自己收摊）
 *   如果把它们放进 defaults，dispose 会把它们**重置成 0** ——
 *   上一场我的 mySeq=1 还没落地，这一场又从 0 加到 1，旧的那次一看 1===1 就**不算过期**，
 *   于是旧连接往新会话里灌数据。必须跨 dispose 单调递增，所以它们归 Session 内置，
 *   只由 sessionId 在 dispose 时 +1（connectSeq 完全由调用方 ++，dispose 不碰）。
 *
 * ★为什么不自动给定时器 unref★
 *   会话级定时器（节流、进场合并、统计推送、补漏轮询）在会话结束前**就该让进程活着**，
 *   自动 unref 等于"服务可能因没有其它事件源而提前退出"。需要 unref 的（心跳、服务级
 *   周期清理）本来就不该登记到 session 里 —— 返回原生 handle，调用方自己 unref。
 *
 * ★opts.keep：声明了但**故意不还原**的字段（P1-3 加）★
 *   极少数状态一旦回零反而出错，典型是 `synthesizing`（在飞合成标志）：
 *   断开时老的 Edge 合成还挂在 `await synthByEngine` 上，若 dispose 把它清成 false，
 *   新会话就能立刻再起一个合成 → 两个合成并发，且旧的那个 finally 还会把新会话的
 *   synthesizing 踩回 false。原 stopAll 本来就没清它，这里也不许清。
 *   用法：new Session(defaults, { keep: ['synthesizing'] }) —— 名字必须也在 defaults 里
 *   （写错名字当场抛错，否则"以为保住了其实没有"）。keep 的字段不计入 fieldsReset。
 */

const _setTimeout = global.setTimeout;
const _setInterval = global.setInterval;
const _clearTimeout = global.clearTimeout;

// 这些名字会被 Session 自己占用 —— defaults 里出现就当场报错，
// 而不是静默覆盖（覆盖了 dispose 就坏了，而且坏得看不出来）
const RESERVED = new Set([
  'sessionId', 'connectSeq', 'stats', 'dispose',
  'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
  '_defaults', '_keys', '_timers',
]);

/** 深拷贝初值：只支持纯数据（原始值 / 数组 / Map / Set / Date / 普通对象） */
function cloneValue(v, keyPath) {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'function') {
      throw new Error('Session: defaults.' + (keyPath || '?') + ' 是函数 —— 初值表只能放纯数据'
        + '（函数没法"还原"，放进来等于没清理）');
    }
    return v;
  }
  if (Array.isArray(v)) return v.map((x, i) => cloneValue(x, (keyPath || '') + '[' + i + ']'));
  if (v instanceof Map) {
    const m = new Map();
    for (const [mk, mv] of v) m.set(cloneValue(mk, keyPath), cloneValue(mv, keyPath));
    return m;
  }
  if (v instanceof Set) {
    const s = new Set();
    for (const x of v) s.add(cloneValue(x, keyPath));
    return s;
  }
  if (v instanceof Date) return new Date(v.getTime());
  const o = {};
  for (const k of Object.keys(v)) o[k] = cloneValue(v[k], (keyPath ? keyPath + '.' : '') + k);
  return o;
}

class Session {
  /**
   * @param {object} defaults 会话级字段初值表（唯一需要声明的地方）
   * @param {object} [opts] { sessionId?, connectSeq?, keep? }
   */
  constructor(defaults, opts) {
    if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) {
      throw new Error('Session: defaults 必须是对象（会话级字段初值表）');
    }
    for (const k of Object.keys(defaults)) {
      if (RESERVED.has(k)) {
        throw new Error('Session: defaults 里的 "' + k + '" 是 Session 内置保留名，换个字段名');
      }
    }
    const o = opts || {};
    // 快照一份干净初值：调用方之后改他传进来的那个 defaults 对象，不会污染本会话的还原基准
    this._defaults = cloneValue(defaults);
    this._keys = Object.keys(this._defaults);
    // opts.keep：声明了但故意不随 dispose 还原的字段名（见文件头 ★opts.keep★）
    const keepNames = Array.isArray(o.keep) ? o.keep : [];
    for (const k of keepNames) {
      if (!Object.prototype.hasOwnProperty.call(this._defaults, k)) {
        throw new Error('Session: opts.keep 里的 "' + k + '" 不在 defaults 里（字段名写错了？）');
      }
    }
    this._keep = new Set(keepNames);
    this._timers = new Set();
    // 只增不减的代次号（见文件头 ★为什么 sessionId / connectSeq 不进 defaults★）
    this.sessionId = Number(o.sessionId) || 0;
    this.connectSeq = Number(o.connectSeq) || 0;
    this.stats = { disposals: 0, timersCreated: 0, timersCleared: 0 };
    for (const k of this._keys) this[k] = cloneValue(this._defaults[k], k);
  }

  // ---------------- 会话级定时器（自动登记，dispose 全清） ----------------

  /**
   * 登记一个一次性定时器。触发后自动从登记表摘掉（长跑会话不会越攒越多）。
   * @returns {Timeout} 原生 handle（调用方可以自己 unref / 保存 / 用 clearTimeout 提前清）
   */
  setTimeout(fn, ms, ...args) {
    let h = null;
    h = _setTimeout(() => {
      this._timers.delete(h);
      fn(...args);
    }, ms);
    this._timers.add(h);
    this.stats.timersCreated++;
    return h;
  }

  /** 登记一个周期定时器（一直挂在登记表里，直到被 clearInterval 或 dispose 清掉） */
  setInterval(fn, ms, ...args) {
    const h = _setInterval(() => fn(...args), ms);
    this._timers.add(h);
    this.stats.timersCreated++;
    return h;
  }

  /** 清一个超时定时器（同时摘登记）—— 传 null/undefined 安全，无副作用 */
  clearTimeout(h) {
    if (!h) return;
    _clearTimeout(h);
    if (this._timers.delete(h)) this.stats.timersCleared++;
  }

  /** 清一个周期定时器（同时摘登记） */
  clearInterval(h) {
    if (!h) return;
    _clearTimeout(h);   // Node 里 clearTimeout/clearInterval 对 Timeout 等价
    if (this._timers.delete(h)) this.stats.timersCleared++;
  }

  /** 当前还登记着的定时器数（测试/排查用） */
  get pendingTimerCount() { return this._timers.size; }

  // ---------------- 断开即还原 ----------------

  /**
   * 会话结束：清全部登记定时器 → 字段逐键还原成初值 → sessionId +1。
   * 可重复调用（同步、不抛）：重复调不会让字段变脏，只是 sessionId 继续 +1（与旧 stopAll 行为一致）。
   * ⚠️ 只还原状态，不执行"动作"（关连接、purge 引擎、停音乐、推面板……）——
   *    那些是副作用，留在 server.js 的 stopAll() 里，别揉进来。
   * @returns {{ timersCleared:number, fieldsReset:number, sessionId:number }}
   */
  dispose() {
    let cleared = 0;
    for (const h of this._timers) { _clearTimeout(h); cleared++; }
    this._timers.clear();
    this.stats.timersCleared += cleared;
    for (const k of this._keys) {
      if (this._keep.has(k)) continue;   // opts.keep 的字段故意保留（见 ★opts.keep★）
      this[k] = cloneValue(this._defaults[k], k);
    }
    this.sessionId++;
    this.stats.disposals++;
    return {
      timersCleared: cleared,
      fieldsReset: this._keys.length - this._keep.size,
      sessionId: this.sessionId,
    };
  }
}

module.exports = { Session, cloneValue };
