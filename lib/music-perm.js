'use strict';

/**
 * 点歌操作权限判定（P4-3a 从 server.js 抽出的模块）
 *
 * 为什么要独立出来：权限判定是最不能靠"看代码觉得对"的逻辑 ——
 * 写错就是权限放大（粉丝能切主播的歌）或权限锁死（房管动不了）。
 * 原来是 server.js 里的内联函数（无法 require），测试只能抽源码跑；
 * 现在用工厂注入依赖（getCfg / isMusicAdmin / isMusicFan），可 require、可单测。
 *
 * 逻辑与 server.js 原 musicCanOperate 逐字一致（含 v5.1 越权 bug 的修复说明）。
 */

function createMusicPerm(deps) {
  const d = deps || {};
  const getCfg = typeof d.getCfg === 'function' ? d.getCfg : () => ({});
  const isMusicAdmin = typeof d.isMusicAdmin === 'function' ? d.isMusicAdmin : () => false;
  const isMusicFan = typeof d.isMusicFan === 'function' ? d.isMusicFan : () => Promise.resolve(false);

  return function musicCanOperate(ev, action, admin) {
    const key = {
      add: 'musicPermAdd',
      skip: 'musicPermSkip', pause: 'musicPermPause',
      clear: 'musicPermClear', volume: 'musicPermVolume',
    }[action];
    const cfg = getCfg() || {};
    const perm = cfg[key] || {};
    const isAdminNow = admin === undefined ? isMusicAdmin(ev) : !!admin;
    if (isAdminNow) return Promise.resolve(perm.admin !== false);
    // 粉丝与非粉丝结论相同 → 不必去查粉丝列表（省一次 HTTP）
    if (!!perm.fan === !!perm.guest) return Promise.resolve(!!perm.fan);
    // ★★v5.1 修的权限放大 bug★★
    // 老代码下面还有一行 `if (!perm.fan) return Promise.resolve(!!perm.guest);`，
    // 本意是"粉丝那档没开就省一次 HTTP"，但它把**粉丝当成了非粉丝**：
    // 面板设成「粉丝✗ 非粉丝✓」时，粉丝（关注了你的人）居然能切歌/清空队列，
    // 而主播的意图明明是不给粉丝这个权力。（实测：粉丝档关 + 非粉丝档开 → 粉丝返回 true）
    // 省 HTTP 只有在"两档结论相同"时才成立，那已经被上面那个 if 覆盖了；
    // 两档结论不同就必须真的去问一句"这人是不是粉丝"。少查一次 HTTP 不值得换一个越权漏洞。
    return isMusicFan(ev).then(fan => (fan ? !!perm.fan : !!perm.guest));
  };
}

module.exports = { createMusicPerm };
