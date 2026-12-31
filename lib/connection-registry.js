'use strict';

/**
 * ConnectionRegistry — 连接登记处（P1-2）
 *
 * 存在的唯一理由：把「还有没有面板连着」这件事从**每次现翻 `wss.clients` + 现场判 role**
 * 收成**一次登记、处处查询**。
 *
 * 原来 server.js 里同一个问题问了三遍，每遍都自己写一遍判据：
 *   ① 新连接进来：`if (role === 'panel') state.browserGone = false;`
 *   ② 新连接进来：`if (role === 'panel' && shutdownTimer) { 取消 7 秒倒计时 }`
 *   ③ 连接断开：`for (const c of wss.clients) if (c !== ws && readyState===OPEN && (c._role||'panel')==='panel')`
 * 三处口径必须永远一致，而真正干活的那份在 ③ 里 —— 历史教训是 OBS 小窗（display）被算成"还有人盯着"，
 * 于是叉掉面板永远走不到 stopAll：音乐不停、B站连接不断、服务也不退。
 *
 * 契约：
 *   add(ws, role, via)  登记。role 只认 'panel' | 'display'；**认不出来的一律当 panel**（保守：
 *                       宁可多算一个主控，也不要误判"没人了"而把服务关了 —— 与旧码默认值完全一致）
 *   remove(ws)          摘除（`ws.on('close')` 里调；heartbeat 的 terminate() 也会触发 close → 同一条路）
 *   anyPanel()          还有活着的 panel 吗（= 旧 otherLive 的否定）
 *   otherPanel(ws)      除了 ws 自己，还有别的活 panel 吗
 *   panels / displays / size 只读视图（测试 / 排查用）
 *
 * ★活着的判据是 `ws.readyState === 1`（WebSocket.OPEN）★
 * 不能只看"登记过" —— 浏览器崩溃/拔网线时 TCP 不发 FIN，服务端要到心跳 terminate 才收到 close；
 * 即便在 close 回调里，连接对象也已经不是 OPEN 了。判 open + 身份 两层，和旧代码一模一样。
 * （这里不 require('ws')，直接写数字 1 —— 避免 lib 层粘上第三方依赖；WebSocket.OPEN 就是 1）
 *
 * ★close 回调里必须先 remove 再查★
 * 旧代码是在 `wss.clients` 里用 `c !== ws` 把自己排除掉；到了登记处，自己也是登记的一员：
 *   - 摘除不能省：否则 Map 里攒死连接（内存泄漏）。摘除时机就是 close 回调（心跳 terminate 也走这里）。
 *   - 顺序先摘后查只是让语义直白（"我不在场了，还有别人吗"）。
 *     实测 ws 库是在 emit('close') **之前**把 readyState 置 CLOSED 的，所以就算先查也已被 OPEN 判据排除；
 *     但把顺序写死成先摘，将来判据改了也不会自己挡自己。
 *   close 里的写法固定为：connections.remove(ws);  →  if (connections.anyPanel()) return;
 */

const WS_OPEN = 1;   // WebSocket.OPEN

class ConnectionRegistry {
  constructor() {
    this._map = new Map();   // ws → { ws, role, via, connectedAt }
    this.stats = { added: 0, removed: 0, rejected: 0 };
  }

  /**
   * 登记一条连接。同一 ws 重复登记 = 覆盖（不重复计数）。
   * @param {object} ws ws 连接对象（只用到 readyState）
   * @param {string} [role] 'panel' | 'display'；其它值/缺省 → 'panel'（保守兜底）
   * @param {string} [via] 判定依据（query / referer / ua / default），只用于日志排查
   */
  add(ws, role, via) {
    if (!ws || typeof ws !== 'object') { this.stats.rejected++; return null; }
    const r = (role === 'display' || role === 'panel') ? role : 'panel';
    const entry = { ws, role: r, via: via || 'default', connectedAt: Date.now() };
    this._map.set(ws, entry);
    this.stats.added++;
    return entry;
  }

  /** 摘除连接。摘不存在的安全（返回 false，不抛）。 */
  remove(ws) {
    const had = this._map.delete(ws);
    if (had) this.stats.removed++;
    return had;
  }

  /** 登记总数（含已断开尚未摘除的） */
  get size() { return this._map.size; }

  /** 当前活着的面板连接（数组，快照） */
  get panels() {
    const out = [];
    for (const e of this._map.values()) if (e.role === 'panel' && e.ws.readyState === WS_OPEN) out.push(e);
    return out;
  }

  /** 当前活着的展示连接（OBS 浏览器源 / 透明窗 / 弹幕小窗） */
  get displays() {
    const out = [];
    for (const e of this._map.values()) if (e.role === 'display' && e.ws.readyState === WS_OPEN) out.push(e);
    return out;
  }

  /** 还有活着的面板吗 */
  anyPanel() {
    for (const e of this._map.values()) if (e.role === 'panel' && e.ws.readyState === WS_OPEN) return true;
    return false;
  }

  /** 除了 ws 自己，还有别的活面板吗（按对象身份排除，不是按 role） */
  otherPanel(ws) {
    for (const e of this._map.values()) {
      if (e.ws !== ws && e.role === 'panel' && e.ws.readyState === WS_OPEN) return true;
    }
    return false;
  }
}

module.exports = { ConnectionRegistry, WS_OPEN };
