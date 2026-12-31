'use strict';

/**
 * 测试：Cookie 失效自动降级游客态（lib/bilibili.js 的 handleClose）
 *
 * 背景（2026-12-20 少爷反馈「cookie 掉了也能看弹幕」）：
 *   原来认证前被 1006 断开 → 判定 Cookie 失效 → running=false 停止重连 → 一条弹幕都收不到。
 *   现在：清掉失效 Cookie → 立即以游客态（uid=0、不带 Cookie）重连继续收弹幕；
 *   面板仍收到 cookie_invalid 提示（文案改成"已自动切换游客态…"）。
 *
 * 不联网：只要一个假 ws 对象（handleClose 只读 _closeCode/_closeMessage）。
 */

const path = require('path');
const fs = require('fs');
const { BiliDanmaku } = require(path.join(__dirname, '..', 'lib', 'bilibili.js'));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  \u2713 ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + n + '  [' + (d || '断言失败') + ']'); }
};

const LOGIN_COOKIE = 'SESSDATA=old%2C1700000000%2Cabcde%2A11; DedeUserID=44780177; buvid3=xxx';

/** 造一个实例（不调 connect，只测 handleClose） */
function mk(cookie) {
  const logs = [], statuses = [];
  const d = new BiliDanmaku({
    roomId: 6766752,
    cookie,
    onLog: (m) => logs.push(String(m)),
    onStatus: (s) => statuses.push(s),
    onError: () => {},
    onEvent: () => {},
  });
  d.running = true;
  d.authDone = false;
  d.ws = { _closeCode: 1006, _closeMessage: '' };
  let connectCalls = 0;
  d.connect = () => { connectCalls++; d.running = true; };
  return { d, logs, statuses, getConnectCalls: () => connectCalls };
}

console.log('\n[Cookie 失效 → 自动游客态重连]');

console.log('\n[A] 触发条件满足：登录态 + 认证前 1006');
{
  const { d, logs, statuses, getConnectCalls } = mk(LOGIN_COOKIE);
  d.reconnectAttempts = 3;   // 故意设非 0：验证降级时确实归零（否则游客首连会沿用退避次数）
  d.handleClose();
  ok('A1 失效 Cookie 被清掉', d.cookie === '', JSON.stringify(d.cookie));
  ok('A2 立刻调了 connect()（不等退避 30s）', getConnectCalls() === 1, 'calls=' + getConnectCalls());
  ok('A3 没有排重连定时器（走的是立即重连）', d.reconnectTimer === null);
  ok('A4 running 仍为 true（没有停死）', d.running === true);
  ok('A5 日志说明自动改用游客态', logs.some(l => l.includes('Cookie 失效') && l.includes('游客态')),
    JSON.stringify(logs));
  ok('A6 面板收到 cookie_invalid 状态', statuses.some(s => s.state === 'cookie_invalid'),
    JSON.stringify(statuses.map(s => s.state)));
  ok('A7 状态文案提示已自动切换游客态', statuses.some(s => s.state === 'cookie_invalid' && s.msg.includes('游客态')),
    JSON.stringify(statuses.map(s => s.msg)));
  ok('A8 降级后 getUid()=0（真正游客身份）', d.getUid() === 0, 'uid=' + d.getUid());
  ok('A9 reconnectAttempts 归零', d.reconnectAttempts === 0, 'attempts=' + d.reconnectAttempts);
}

console.log('\n[B] 不该触发降级的情况（原行为不变）');
{
  // 已收到 AUTH_REPLY（authDone=true）后才断 → 正常重连（保持 cookie）
  const { d, getConnectCalls } = mk(LOGIN_COOKIE);
  d.authDone = true;
  d.handleClose();
  ok('B1 认证成功后断开：保留 cookie', d.cookie === LOGIN_COOKIE);
  ok('B2 认证成功后断开：不走立即游客重连', getConnectCalls() === 0);
  ok('B3 认证成功后断开：走 scheduleReconnect 退避', d.reconnectTimer !== null);
  d.close();
}
{
  // 断码不是 1006（如正常关闭 1000/self）→ 不判失效
  const { d, getConnectCalls } = mk(LOGIN_COOKIE);
  d.ws = { _closeCode: 1000, _closeMessage: '' };
  d.handleClose();
  ok('B4 code=1000：不判 Cookie 失效、保留 cookie', d.cookie === LOGIN_COOKIE && getConnectCalls() === 0);
  ok('B5 code=1000：走正常退避重连', d.reconnectTimer !== null);
  d.close();
}
{
  // 本来就是游客（cookie 里没有 DedeUserID → uid=0）→ 不判失效
  const { d, getConnectCalls } = mk('buvid3=onlyvisitor');
  d.handleClose();
  ok('B6 游客态 1006：不进入失效分支', getConnectCalls() === 0 && d.cookie === 'buvid3=onlyvisitor');
  ok('B7 游客态 1006：照常退避重连', d.reconnectTimer !== null);
  d.close();
}
{
  // 已 close()（running=false）→ 什么都不做
  const { d, logs, getConnectCalls } = mk(LOGIN_COOKIE);
  d.running = false;
  d.handleClose();
  ok('B8 running=false：不重连也不清 cookie', getConnectCalls() === 0 && d.cookie === LOGIN_COOKIE);
  ok('B9 running=false：无失效日志', !logs.some(l => l.includes('Cookie 失效')));
}

console.log('\n[C] 降级后再次断开不循环');
{
  const { d, getConnectCalls } = mk(LOGIN_COOKIE);
  d.handleClose();                       // 第一次：降级游客态并立即重连
  const after1 = getConnectCalls();
  // 游客态重连又碰上 1006（此时 cookie 已空、uid=0）
  d.ws = { _closeCode: 1006, _closeMessage: '' };
  d.authDone = false;
  d.handleClose();
  ok('C1 降级后再断：不再走失效分支（getUid=0）', getConnectCalls() === after1,
    'before=' + after1 + ' after=' + getConnectCalls());
  ok('C2 降级后再断：走普通退避重连', d.reconnectTimer !== null);
  ok('C3 cookie 仍为空（不会又变回失效 cookie）', d.cookie === '');
  d.close();
}

console.log('\n[D] 真实游客态可连上（联网，慢则跳过不影响结论）');
(async () => {
  // 实连一次：不带 Cookie 的 BiliDanmaku 能走到 connected（12/20 实测过，这里固化为回归）
  const logs = [], statuses = [];
  let connected = false;
  const live = new BiliDanmaku({
    roomId: 6766752,
    cookie: '',
    onLog: (m) => logs.push(String(m)),
    onStatus: (s) => { statuses.push(s); if (s.state === 'connected') connected = true; },
    onError: () => {},
    onEvent: () => {},
  });
  const done = new Promise((resolve) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (connected || Date.now() - t0 > 15000) { clearInterval(iv); resolve(); }
    }, 200);
  });
  live.connect();
  await done;
  live.close();
  ok('D1 无 Cookie 游客态连上直播间并认证成功', connected,
    connected ? '' : JSON.stringify(statuses.map(s => s.state + ':' + (s.msg || ''))));

  console.log('\n[E] 静态锚点（防被以后改动悄悄改回"停止重连"）');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'bilibili.js'), 'utf8');
  const block = (src.match(/if \(this\.running && !this\.authDone && this\.getUid\(\) > 0 && code === 1006\) \{[\s\S]*?\n {4}\}/) || [''])[0];
  ok('E1 找到失效分支', block.length > 0);
  ok('E2 分支里有 this.cookie = \'\'', /this\.cookie\s*=\s*''/.test(block));
  ok('E3 分支里调用了 this.connect()', /this\.connect\(\)/.test(block));
  ok('E4 分支里不再 running = false 停死', !/this\.running\s*=\s*false/.test(block));
  ok('E5 仍然发出 cookie_invalid 状态', /state:\s*'cookie_invalid'/.test(block));

  console.log('\n' + '='.repeat(60));
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
