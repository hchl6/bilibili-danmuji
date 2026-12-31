'use strict';
// 测试：v6.2.x 游客态稳定性三件套（第0步观测 / 补丁B 看门狗 / 补丁A 去重 / 补丁C 补漏游标）—— 不联网
const path = require('path');
const fs = require('fs');
const { BiliDanmaku, encodePacket } = require(path.join(__dirname, '..', 'lib', 'bilibili.js'));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  ok   ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  FAIL ' + n + '  [' + (d || '断言失败') + ']'); }
};

const LIB = fs.readFileSync(path.join(__dirname, '..', 'lib', 'bilibili.js'), 'utf8');
const SRV = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function mk() {
  const logs = [], sts = [], errs = [], evs = [];
  const d = new BiliDanmaku({
    roomId: 1, cookie: '',
    onLog: m => logs.push(String(m)), onStatus: s => sts.push(s),
    onError: e => errs.push(e), onEvent: ev => evs.push(ev),
  });
  return { d, logs, sts, errs, evs };
}

console.log('\n[A] 第0步观测埋点（stat / onWsMessage）');
{
  const { d, errs, evs } = mk();
  ok('A1 stat 初值全 0', d.stat.rxPkts === 0 && d.stat.danmaku === 0 && d.stat.lastRxAt === 0 && d.stat.parseErr === 0);
  d.running = true;
  const pkt = encodePacket(5, { cmd: 'DANMU_MSG', info: [[0, 0, 0, 0, 1700000000000], '测试弹幕', [7, '测试昵称', 0]] });
  d.onWsMessage(pkt);
  ok('A2 onWsMessage 计数 + 记活跃时间', d.stat.rxPkts === 1 && d.stat.lastRxAt > 0);
  ok('A3 DANMU_MSG 计数', d.stat.danmaku === 1);
  ok('A4 弹幕事件照旧产出', evs.length === 1 && evs[0].type === 'danmaku' && evs[0].text === '测试弹幕');
  d.onWsMessage(encodePacket(5, null));
  ok('A5 坏帧计 parseErr 不抛', d.stat.parseErr === 1 && errs.length === 1 && d.stat.rxPkts === 2);
}

console.log('\n[B] 补丁B：心跳看门狗');
{
  const { d, logs } = mk();
  d.running = true;
  let terms = 0;
  d.ws = { readyState: 1, terminate() { terms++; } };
  d.stat.lastRxAt = Date.now() - 1000;
  ok('B1 近期有下行不判死', d._watchdogCheck() === false && terms === 0);
  d.stat.lastRxAt = Date.now() - 80000;
  ok('B2 静默超阈值判死并 terminate', d._watchdogCheck() === true && terms === 1);
  ok('B3 日志有心跳超时', logs.some(l => l.includes('心跳超时')));
  d.stat.lastRxAt = 0;
  ok('B4 从未收到过下行不判死', d._watchdogCheck() === false && terms === 1);
  d.stat.lastRxAt = Date.now() - 80000;
  d.running = false;
  ok('B5 running=false 不判', d._watchdogCheck() === false);
  d.running = true;
  d.ws.readyState = 3;
  ok('B6 非 OPEN 不判', d._watchdogCheck() === false);
}
{
  const { d } = mk();
  d.running = true;
  d.ws = { readyState: 1, terminate() {} };
  d.startWatchdog();
  ok('B7 startWatchdog 建定时器', !!d.watchdogTimer);
  d.stopWatchdog();
  ok('B8 stopWatchdog 清掉', d.watchdogTimer === null);
  d.startWatchdog();
  d.close();
  ok('B9 close() 清看门狗（不泄漏）', d.watchdogTimer === null);
}
{
  const { d, sts } = mk();
  d.reconnectAttempts = 5;
  d.dispatch({ op: 8, body: Buffer.from(JSON.stringify({ code: 0 })) });
  ok('B10 认证成功才清零 attempts', d.reconnectAttempts === 0 && d.authDone === true && sts.some(s => s.state === 'connected'));
  d.reconnectAttempts = 5;
  d.dispatch({ op: 8, body: Buffer.from(JSON.stringify({ code: 1 })) });
  ok('B11 认证失败不清零 attempts', d.reconnectAttempts === 5);
}

console.log('\n[S] 静态锚点（补丁 A/B/C + 第0步）');
ok('S1 退避首项 5s', /const RECONNECT_DELAYS = \[5000, 30000, 60000, 120000, 300000\]/.test(LIB));
const openIdx = LIB.indexOf("this.ws.on('open'");
const openSeg = openIdx >= 0 ? LIB.slice(openIdx, openIdx + 800) : '';
ok('S2 open 不再清零 attempts', openIdx >= 0 && openSeg.includes('this.authDone = false') && !openSeg.includes('this.reconnectAttempts = 0'));
ok('S3 [dm-stat] 30s 汇总行存在', SRV.includes('[dm-stat] 30s:'));
ok('S4 去重按 uid 放行（uids 集合）', SRV.includes('rec.uids.has(uid)'));
ok('S5 去重记录改为 {ts,uids:Set}', SRV.includes('session.recentByTime.set(ev.dedupeKey, { ts: now, uids:'));
// 补丁 C 轮询实现已抽入 lib/history-poller.js（A档收尾），静态锚点随迁到模块源码（行为断言见 test-history-poller.js）
const POLLSRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'history-poller.js'), 'utf8');
ok('S6 history 失败日志节流（返回异常+拉取失败两处都在）', POLLSRC.includes('historyFailLogAt') && POLLSRC.includes('[补漏] gethistory 返回异常') && POLLSRC.includes('[补漏] gethistory 拉取失败'));
ok('S7 historyLastKeys 进 session defaults', /\n\s*historyLastKeys: new Set\(\),/.test(SRV));
ok('S8 游标边界同秒过滤', POLLSRC.includes('m.timeline === cursor && !boundaryKeys.has(hKey(m))'));
ok('S9 重连成功补拉 pollHistory', SRV.includes("s.state === 'connected' && session.historyTimer"));
ok('S10 游标在循环之后才推进', POLLSRC.indexOf('for (const m of newMsgs)') > 0 && POLLSRC.indexOf('for (const m of newMsgs)') < POLLSRC.indexOf('const lastTl = newMsgs[newMsgs.length - 1].timeline'));
ok('S11 server 经 createHistoryPoller 接线且不留重复实现', SRV.includes("require('./lib/history-poller')") && SRV.includes('createHistoryPoller({') && !SRV.includes('async function pollHistory('));

console.log('\n' + '='.repeat(60));
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
