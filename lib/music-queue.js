/**
 * 点歌队列（点歌机 P1）
 * =================================================
 * 纯逻辑模块：不碰 IO、不起定时器 —— 队列状态怎么变、规则怎么拦，全在这里，
 * 便于单独测（点歌规则的 bug 是最难现场复现的那类）。
 *
 * 规则来源是 state.cfg（前端面板可调），默认值在这里兜底：
 *   musicUserCooldown   同一观众两次点歌的最小间隔（秒）
 *   musicUserMax        同一观众同时最多排几首
 *   musicQueueMax       队列总容量
 *   musicTrackCooldown  同一首歌重复点的冷却（分钟）
 *   musicBlockTitles    歌曲黑名单（关键词，不区分大小写）
 *   musicBlockArtists   歌手黑名单
 */
const DEFAULT_CFG = {
  musicUserCooldown: 120,
  musicUserMax: 1,        // 每人上限（1-10，含正在播的那首）
  musicQueueMax: 20,      // 总池子上限 20 首（少爷 2026-11-13 定）
  musicTrackCooldown: 0,
  musicBlockTitles: [],
  musicBlockArtists: [],
  musicAllowSameSong: false,   // 允许相同歌曲（v5.0 面板勾选项，含"正在放的那首"也能再点）
};

function norm(s) {
  return String(s || '').trim().toLowerCase();
}

class MusicQueue {
  constructor(cfgProvider) {
    this.getCfg = typeof cfgProvider === 'function' ? cfgProvider : () => ({});
    this.items = [];              // 等待队列（按先来后到；房管插队会 unshift）
    this.current = null;          // 正在播的 {track, uname, uid, startedAt}
    this.lastByUser = new Map();  // uid|uname -> ts（点歌冷却）
    this.lastPlay = new Map();    // trackId -> ts（单曲冷却）
  }

  cfg() {
    return Object.assign({}, DEFAULT_CFG, this.getCfg() || {});
  }

  // 观众标识：优先 uid，没有就用昵称（本地手动点歌可能没有 uid）
  userKey(uid, uname) {
    return uid ? 'u:' + uid : 'n:' + norm(uname);
  }

  // ---------------- 与"具体歌曲"无关的规则（可在下载前预检） ----------------
  // ★为什么单独拆出来★（v5.2 优化）：观众弹幕点歌在本地没命中时会转在线下载，
  // 而 checkRules 需要 track 才能跑 —— 也就是说"冷却中/每人满了/池子满了"这三种拒绝，
  // 原来是**先把整首歌下完（5~10MB）再报给他**。观众等了三秒，听到的是"你还在冷却"。
  // 而且在线回落路径是单锁窜行的，白下载还占着锁，别人也点不了。
  // 参考开源实现（bili-song-requests / gugu-aod）：冷却检查放在**指令过滤层**，入队前就拦。
  // 所以把这两段抽成独立函数，供 precheck() 在下载前先问一次。
  /** 队列容量（管理员也不豁免：池子是物理上限） */
  _capacityBlock() {
    const c = this.cfg();
    if (this.items.length >= c.musicQueueMax) return { ok: false, reason: '点歌池满了，等前面的唱完' };
    return null;
  }

  /** 同一观众的占用数 + 点歌冷却（bypass 时豁免，跟老逻辑一致） */
  _userBlock(uid, uname, bypass = false) {
    if (bypass) return null;
    const c = this.cfg();
    const key = this.userKey(uid, uname);
    // 同一观众占用数：★正在播的那首也要算★
    // 只数等待队列的话，某人点的第一首会被提成「正在播」，items 里就查不到他了，
    // 于是他立刻能再点一首 —— musicUserMax=1 形同虚设，一个人能占 2 个位置（实测踩过）。
    let mine = this.items.filter(it => this.userKey(it.uid, it.uname) === key).length;
    if (this.current && this.userKey(this.current.uid, this.current.uname) === key) mine++;
    if (mine >= c.musicUserMax) return { ok: false, reason: '你已经排了 ' + mine + ' 首，等唱完再点' };
    // 观众冷却
    if (c.musicUserCooldown > 0) {
      const last = this.lastByUser.get(key) || 0;
      const wait = c.musicUserCooldown * 1000 - (Date.now() - last);
      if (last && wait > 0) return { ok: false, reason: '点歌冷却中，还要等 ' + Math.ceil(wait / 1000) + ' 秒' };
    }
    return null;
  }

  /**
   * 下载前预检：只查「不依赖歌曲信息」的规则（队列容量 / 每人上限 / 观众冷却）。
   * 黑名单、单曲冷却、重复歌需要知道具体是哪首歌，只能等拿到曲目信息后再判。
   * @returns {{ok:boolean, reason?:string}}
   */
  precheck(uid, uname, bypass = false) {
    return this._capacityBlock() || this._userBlock(uid, uname, bypass) || { ok: true };
  }

  /**
   * @param {boolean} bypass 管理员豁免（少爷 2026-11-13 定：主播/房管点歌不受冷却与每人上限约束）
   *   ★只豁免「频率/配额」类限制★：单曲冷却、每人上限、观众冷却。
   *   队列总容量、黑名单、重复歌**照样管** —— 否则主播能把自己的池子塞爆，
   *   或者一句「点歌」把拉黑的歌放出来。
   * ★判定顺序别动★ 观众看到的拒绝原因是"第一个命中的规则"，
   *   换顺序会改变提示语（测试按 reason 断言）。顺序：黑名单 → 容量 → 单曲冷却 → 每人上限/冷却 → 重复歌。
   */
  checkRules(track, uid, uname, bypass = false) {
    const c = this.cfg();
    // 黑名单
    const title = norm(track.title) + ' ' + norm(track.filename);
    const artist = norm(track.artist);
    for (const w of c.musicBlockTitles || []) {
      if (w && title.includes(norm(w))) return { ok: false, reason: '这歌被拉黑了' };
    }
    for (const w of c.musicBlockArtists || []) {
      if (w && artist.includes(norm(w))) return { ok: false, reason: '这个歌手被拉黑了' };
    }
    // 队列容量
    const cap = this._capacityBlock();
    if (cap) return cap;
    // 单曲冷却（同一首歌多久内不能再点）—— 依赖 track.id，预检时判不了
    if (!bypass && c.musicTrackCooldown > 0) {
      const last = this.lastPlay.get(track.id) || 0;
      const wait = c.musicTrackCooldown * 60000 - (Date.now() - last);
      if (last && wait > 0) return { ok: false, reason: '这首刚放过，' + Math.ceil(wait / 60000) + ' 分钟后再点' };
    }
    // 每人上限 + 观众冷却
    const ub = this._userBlock(uid, uname, bypass);
    if (ub) return ub;
    // 已在队列 / 正在播 同一首。
    // v5.0：改成受「允许相同歌曲」开关控制（面板勾选项）——
    //   不勾（默认）：重复点没意义，只会白占位置，保持老行为
    //   勾上：正在放的那首也能再点、队列里已有的也能再排（主播放循环单曲的场景）
    // ★注意每人上限 musicUserMax 仍然生效★：默认 1 且"正在播的那首也算一个名额"，
    //   所以普通观众勾了这项通常还是点不了第二首，要真正放开得把每人上限调大。
    if (!c.musicAllowSameSong) {
      if (this.current && this.current.track.id === track.id) return { ok: false, reason: '这首正在放' };
      if (this.items.some(it => it.track.id === track.id)) return { ok: false, reason: '这首已经在队列里了' };
    }
    return { ok: true };
  }

  /**
   * 入队。opts: {uid, uname, priority, bypass}  priority=true 插到队头（房管/舰长特权）
   */
  enqueue(track, opts = {}) {
    const { uid, uname, priority, bypass } = opts;
    const check = this.checkRules(track, uid, uname, !!bypass);
    if (!check.ok) return check;
    const item = {
      track,
      uid: uid || 0,
      uname: uname || '',
      requestedAt: Date.now(),
      priority: !!priority,
    };
    if (priority) this.items.unshift(item);
    else this.items.push(item);
    this.lastByUser.set(this.userKey(uid, uname), Date.now());
    return { ok: true, item, position: this.items.indexOf(item) + 1 + (this.current ? 1 : 0) };
  }

  // 取下一首（交给播放器）。返回 null = 队列空
  next() {
    const item = this.items.shift();
    if (!item) {
      this.current = null;
      return null;
    }
    this.current = Object.assign({}, item, { startedAt: Date.now() });
    this.lastPlay.set(item.track.id, Date.now());
    return this.current;
  }

  // 当前这首播完了（清掉 current；队列里还有的话调用方再 next）
  finished() {
    this.current = null;
  }

  // 按队列位置删除（1 基），房管"删除第 N 首"用
  removeAt(pos) {
    const i = pos - 1;
    if (i < 0 || i >= this.items.length) return null;
    return this.items.splice(i, 1)[0];
  }

  removeByTrackId(trackId) {
    const i = this.items.findIndex(it => it.track.id === trackId);
    if (i < 0) return null;
    return this.items.splice(i, 1)[0];
  }

  // 清空等待队列（不动正在播的）
  clear() {
    const n = this.items.length;
    this.items = [];
    return n;
  }

  // 全部停（断开时用）
  reset() {
    this.items = [];
    this.current = null;
    // ★刻意不清 lastByUser（点歌冷却）★ 这里只在 service.dispose() 时调用，
    // 清掉冷却记录等于把所有观众的防刷屏限制一起放开；而且 dispose 之后进程就退了，
    // 清不清都不影响行为。要真清冷却请显式调 lastByUser.clear()，别藏在 reset 里。
  }

  // 给面板/弹幕小窗的状态快照
  status() {
    return {
      current: this.current ? {
        title: this.current.track.title,
        artist: this.current.track.artist,
        uname: this.current.uname,
        startedAt: this.current.startedAt,
      } : null,
      queue: this.items.map((it, i) => ({
        pos: i + 1,
        title: it.track.title,
        artist: it.track.artist,
        uname: it.uname,
        priority: it.priority,
      })),
      size: this.items.length,
      cooldownLeftMs: 0,
    };
  }
}

module.exports = { MusicQueue, DEFAULT_CFG };
