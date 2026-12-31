'use strict';

/**
 * ProcessSupervisor — 子进程统一登记与回收（P0-2）
 *
 * 存在的唯一理由：把「7 秒自动退出」「gracefulExit（Ctrl+C / SIGTERM）」「启动失败」
 * 这几条各自手写、各自漏项的退出路径，收成**一个**出口。
 *
 * 为什么必须收：RC-4 的现场证据 —— 7 秒路径漏了 disposeOnlineMusic()（在线音源子进程成孤儿），
 * gracefulExit 漏了 player.kill()（TTS 播放进程成孤儿），而且两条路径的「该杀谁」清单长度都不一样。
 * 人肉清单的正确性只取决于写它的人当时记性好不好，这不是工程。
 *
 * 契约（与《架构优化方案-2026-12-12.md》5.3 一致）：
 *   adopt(name, spec)   登记。spec = { politeExit, getChild, forceKill, alive, label }
 *   dispose(name)       回收单个
 *   disposeAll()        进程退出前的唯一入口，幂等
 *
 * 统一时序（一步都不能省）：
 *   ① 并发发"礼貌退出"（写 __QUIT__ / 关 stdin）—— 优先让它体面地自己走
 *   ② 等 graceMs（默认 150），或全部提前退出（先到者赢）
 *   ③ 仍然活着的才 kill() —— kill 是最后一道保险，不是首选手段
 *   ④ 等 exitMs（默认 300），或全部退出
 *   ⑤ 返回之后，调用方才允许 process.exit()
 *
 * ★为什么不在这里调 process.exit★
 * 这模块只负责"子进程没了"，"主进程什么时候死"是 server.js 的决策。
 * 混在一起就没法单独测 —— 测试进程自己先 exit 掉了，断言根本跑不到。
 *
 * ★getChild 为什么是函数，而不是直接传 child 对象★
 * musicService 和 lxHost 都会**重启**子进程（播放器崩了自动拉起、音源断开重连）。
 * 登记时抓住的那个 ChildProcess 过一会儿就是一个 dead 对象，
 * 拿它判活永远返回"已经退出了" → 真进程变成孤儿还查不出来。
 * 每次判活都重新问一句"你现在这个进程是谁"，才对。
 *
 * ★child.killed 不能用来判活★
 * 它只表示"kill() 被调用过"，不代表进程已经死了（Windows 上 TerminateProcess 是异步生效的）。
 * 判活只看 exitCode / signalCode。
 */

const DEFAULT_GRACE_MS = 150;  // 礼貌退出后等多久才动刀
const DEFAULT_EXIT_MS = 300;   // 动刀后等多久才允许主进程退
const POLL_MS = 25;            // 判活轮询粒度

const noop = () => { };

/** 子进程是否还活着（只看 exitCode/signalCode，不看 killed） */
function childAlive(child) {
  if (!child) return false;
  if (child.exitCode !== null && child.exitCode !== undefined) return false;
  if (child.signalCode) return false;
  return true;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

class ProcessSupervisor {
  constructor(opts) {
    const o = opts || {};
    this.items = new Map();
    this.log = typeof o.log === 'function' ? o.log : noop;
    this.graceMs = Number(o.graceMs) > 0 ? Number(o.graceMs) : DEFAULT_GRACE_MS;
    this.exitMs = Number(o.exitMs) > 0 ? Number(o.exitMs) : DEFAULT_EXIT_MS;
    this._running = null;   // disposeAll 的 Promise，并发调用直接复用
    this._done = false;
    this.stats = { disposeAllCalls: 0, politeCalls: 0, kills: 0 };
  }

  /**
   * 登记一个子进程资源。
   * 同一个 name 重复登记 = 覆盖（新 spec 生效，旧的不管）。
   * @param {string} name 唯一名（日志里显示）
   * @param {object} spec { politeExit?, getChild?, forceKill?, alive?, label? }
   *   politeExit : () => void|Promise   礼数（写退出指令 / 关 stdin）
   *   getChild   : () => ChildProcess   惰性取当前进程（支持重启场景）
   *   forceKill  : () => void           多进程/特殊场景自定强杀（优先于 getChild().kill()）
   *   alive      : () => boolean        自定判活（优先于 getChild 判活）
   *   label      : string               日志显示名，默认同 name
   */
  adopt(name, spec) {
    const s = spec || {};
    if (!s.politeExit && !s.getChild && !s.forceKill && !s.alive) {
      // 什么都没给的登记毫无意义 —— 直接拒掉，别让它伪装成"已托管"
      throw new Error('ProcessSupervisor.adopt: ' + name + ' 缺少 politeExit/getChild/forceKill/alive，无法托管');
    }
    this.items.set(name, {
      name,
      label: s.label || name,
      politeExit: typeof s.politeExit === 'function' ? s.politeExit : null,
      getChild: typeof s.getChild === 'function' ? s.getChild : null,
      forceKill: typeof s.forceKill === 'function' ? s.forceKill : null,
      aliveFn: typeof s.alive === 'function' ? s.alive : null,
    });
    return this;
  }

  /** 单个资源的判活（自定 alive 优先） */
  _isAlive(item) {
    try {
      if (item.aliveFn) return !!item.aliveFn();
      if (item.getChild) return childAlive(item.getChild());
      // 只给了 politeExit/forceKill、又没有 alive 判据的（如 lxHost 的多进程场景）
      // 一律按"不知道就不敢跳步"处理 —— 当作还活着，走完完整时序。
      return false;
    } catch (e) {
      this.log('[supervisor] 判活出错 ' + item.label + ': ' + (e && e.message));
      return false;
    }
  }

  /** 发礼数（并发里单个失败不影响其它） */
  async _polite(item) {
    if (!item.politeExit) return;
    this.stats.politeCalls++;
    try {
      const r = item.politeExit();
      if (r && typeof r.then === 'function') await r;
    } catch (e) {
      this.log('[supervisor] ' + item.label + ' 礼貌退出出错: ' + (e && e.message));
    }
  }

  /** 动刀（自定 forceKill 优先；否则 kill 当前那个 child） */
  _kill(item) {
    this.stats.kills++;
    try {
      if (item.forceKill) { item.forceKill(); return; }
      const c = item.getChild ? item.getChild() : null;
      if (childAlive(c)) c.kill();
    } catch (e) {
      this.log('[supervisor] 强制结束 ' + item.label + ' 出错: ' + (e && e.message));
    }
  }

  /** 等到全部不活着，或超时（先到者赢） */
  async _waitGone(items, ms) {
    if (!items.length) return;
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (!items.some(it => this._isAlive(it))) return;
      await sleep(POLL_MS);
    }
  }

  /** 对一组 item 走完整回收时序 */
  async _recycle(items) {
    if (!items.length) return;
    // ① 礼数（并发）
    await Promise.all(items.map(it => this._polite(it)));
    // ② 等它们自己走，最多 graceMs
    await this._waitGone(items, this.graceMs);
    // ③ 还赖着的才动刀
    const stubborn = items.filter(it => this._isAlive(it));
    if (stubborn.length) {
      this.log('[supervisor] ' + this.graceMs + 'ms 内未退出，强制结束: '
        + stubborn.map(it => it.label).join(', '));
      for (const it of stubborn) this._kill(it);
      // ④ 动刀后给系统一点时间（TerminateProcess 是异步生效的）
      await this._waitGone(stubborn, this.exitMs);
      const left = stubborn.filter(it => this._isAlive(it));
      if (left.length) {
        this.log('[supervisor] 警告: 强制结束后仍判活 ' + left.map(it => it.label).join(', ')
          + '（不影响主进程退出，交由操作系统回收）');
      }
    }
    this._done = true;
  }

  /**
   * 回收单个登记项。幂等（重复调用不会重复发指令）。
   * @returns {Promise<void>}
   */
  dispose(name) {
    const item = this.items.get(name);
    if (!item) return Promise.resolve();
    this.items.delete(name);
    return this._recycle([item]);
  }

  /**
   * 进程退出前的唯一入口。幂等 + 并发安全。
   * @returns {Promise<void>} resolve 之后调用方才可以 process.exit()
   */
  disposeAll() {
    if (this._running) return this._running;   // 并发/重复调用复用同一次
    this.stats.disposeAllCalls++;
    const items = Array.from(this.items.values());
    this.items.clear();
    this._running = this._recycle(items).catch(e => {
      // 回收过程本身不许抛 —— 抛了主进程照样得退，否则就是"退不出去"的更严重版本
      this.log('[supervisor] disposeAll 出错: ' + (e && e.message));
    }).then(() => { this._done = true; });
    return this._running;
  }
}

module.exports = { ProcessSupervisor, childAlive, DEFAULT_GRACE_MS, DEFAULT_EXIT_MS };
