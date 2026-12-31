'use strict';
// 测试：补丁 C gethistory 补漏轮询行为单测（require lib/history-poller.js 真模块，不联网、不起服务）
// 守的行为：同秒 >= 不漏、historyLastKeys 精确跳重（key 带 uid）、处理完才推游标、异常不推游标、
//          失败日志 30s 节流、防重入、切房/断开丢弃 in-flight、startHistoryPoll 首次建游标/重连保留游标。
const path = require('path');
const { createHistoryPoller } = require(path.join(__dirname, '..', 'lib', 'history-poller.js'));
const { Session } = require(path.join(__dirname, '..', 'lib', 'session.js'));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  ok   ' + n + (d !== undefined ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  FAIL ' + n + (d !== undefined ? '  [' + d + ']' : '')); }
};
const msg = (uid, text, timeline) => ({ uid, text, timeline });
const hKey = (m) => (m.uid || '') + '|' + (m.text || '') + '|' + (m.timeline || '');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function mk(opts) {
  const o = opts || {};
  const session = new Session({
    danmaku: { inputRoomId: o.roomId || 12345 },
    historyTimer: null,
    historyLastTs: o.cursor || '',
    historyLastKeys: new Set(o.keys || []),
  });
  const calls = { urls: [], fetchedStat: 0, ingested: [], logs: [], ingestedCount: 0 };
  const clock = { t: o.now || 1000000 };
  let responses = (o.responses || []).slice();
  const poller = createHistoryPoller({
    fetchImpl: async (url) => {
      calls.urls.push(url);
      const step = responses.length > 1 ? responses.shift() : responses[0];
      if (step instanceof Error) throw step;
      if (typeof step === 'function') return step();
      return { json: async () => step };
    },
    getSession: () => session,
    ingestHistory: (m) => {
      if (o.onIngest) o.onIngest(m, calls.ingested);
      calls.ingested.push(m);
      calls.ingestedCount++;
      return true;
    },
    log: (m) => calls.logs.push(String(m)),
    onFetched: (n) => { calls.fetchedStat += n; },
    onInjected: () => { calls.injectedOk = (calls.injectedOk || 0) + 1; },
    now: () => clock.t,
    isDebug: () => false,
    timeoutMs: o.timeoutMs,
  });
  return { poller, session, calls, clock };
}
const apiData = (room, admin) => ({ code: 0, data: { room: room || [], admin: admin || [] } });
const T1 = '12:00:10', T2 = '12:00:11', T3 = '12:00:12';

(async () => {
  console.log('\n[A] 游标与同秒边界');
  {
    // A1：严格早于游标的不要；同秒未处理的要补；更晚的要补；处理完游标推进到最后一条
    const a = msg(1, '旧秒', '12:00:09'), b = msg(2, '同秒补漏', T2);
    // 注意游标用 T2='12:00:11'，这样 T1='12:00:10' 属于游标那一秒
    const h = mk({ cursor: T2, responses: [apiData([a, b, msg(3, '更晚', T3)])] });
    const r = await h.poller.pollHistory(12345);
    ok('A1 游标前(<cursor)跳过、同秒未处理(=cursor)补回、更晚(>cursor)补回', r === true &&
      h.calls.ingested.map(m => m.text).join(',') === '同秒补漏,更晚', h.calls.ingested.map(m => m.text).join(','));
    ok('A1b 全部处理完后游标推进到最新 timeline', h.session.historyLastTs === T3);
    ok('A1c historyLastKeys 只记游标所在秒的新条目', h.session.historyLastKeys.size === 1 && h.session.historyLastKeys.has(hKey(msg(3, '更晚', T3))));
    h.session.dispose();
  }
  {
    // A2：同秒已处理过的条目靠 historyLastKeys 跳过，未处理的同秒条目补进来并追加进 keys（游标不变）
    const doneA = msg(11, '甲说过', T1);
    const newB = msg(22, '乙同秒', T1);
    const h = mk({ cursor: T1, keys: [hKey(doneA)], responses: [apiData([doneA, newB])] });
    await h.poller.pollHistory(12345);
    ok('A2 游标那一秒已处理过的条目被 historyLastKeys 精确跳过', h.calls.ingested.map(m => m.text).join(',') === '乙同秒');
    ok('A2b 同秒补漏后游标不动、已处理 key 并集保留（旧的没丢新的进来了）', h.session.historyLastTs === T1 &&
      h.session.historyLastKeys.has(hKey(doneA)) && h.session.historyLastKeys.has(hKey(newB)));
    h.session.dispose();
  }
  {
    // A3：窗口里全是已处理过的 → 一条不读、游标不动
    const doneA = msg(11, '甲说过', T1);
    const h = mk({ cursor: T1, keys: [hKey(doneA)], responses: [apiData([doneA])] });
    const r = await h.poller.pollHistory(12345);
    ok('A3 全是重复条目时不注入也不乱推游标', r === false && h.calls.ingested.length === 0 && h.session.historyLastTs === T1);
    h.session.dispose();
  }
  {
    // A4：同秒不同人发同文案，第一批只拉到 A（模拟滚动窗口截断），第二批 A+B 都在 → B 不能被 A 的 key 顶掉
    const A = msg(101, '666', T1), B = msg(202, '666', T1);
    const h = mk({ cursor: '12:00:09', responses: [apiData([A]), apiData([A, B])] });
    await h.poller.pollHistory(12345);
    await h.poller.pollHistory(12345);
    ok('A4 hKey 带 uid：同秒不同人同文案，后到的 B 不被 A 的边界 key 误杀', h.calls.ingested.length === 2 &&
      h.calls.ingested[0].uid === 101 && h.calls.ingested[1].uid === 202 && h.session.historyLastKeys.size === 2);
    h.session.dispose();
  }

  console.log('\n[B] 异常、游标推进时机与节流');
  {
    // B1：处理到一半 ingest 抛错 → 游标绝不先推过去，finally 必须解锁
    const m1 = msg(1, '第一条', T2), m2 = msg(2, '第二条炸', T3);
    const h = mk({
      cursor: T1,
      responses: [apiData([m1, m2])],
      onIngest: (m) => { if (m.text === '第二条炸') throw new Error('ingest boom'); },
    });
    const r = await h.poller.pollHistory(12345);
    ok('B1 ingest 中途异常被捕获且不抛出', r === false && h.poller.isPolling() === false);
    ok('B1b 异常时游标不推进（没被提前推到 T3），下轮可重试', h.session.historyLastTs === T1, 'cursor=' + h.session.historyLastTs);
    ok('B1c 异常日志带原因且不含敏感堆栈溢出', h.calls.logs.some(l => l.includes('[补漏] gethistory 拉取失败: ingest boom')));
    h.session.dispose();
  }
  {
    const h = mk({ cursor: T1, responses: [new Error('socket hang up')] });
    const r = await h.poller.pollHistory(12345);
    ok('B2 fetch 网络抛错不推游标、不崩、finally 解锁', r === false && h.session.historyLastTs === T1 && h.poller.isPolling() === false);
    h.session.dispose();
  }
  {
    const h = mk({ cursor: T1, responses: [apiData([msg(1, 'x', T3)])], now: 1000000 });
    h.responses = null;
    const h2 = mk({ cursor: T1, responses: [{ code: -352, message: '风控' }] });
    const r = await h2.poller.pollHistory(12345);
    ok('B3 返回 code!=0 时当空批处理、不注入、不推游标，日志写「返回异常」', r === false && h2.calls.ingested.length === 0 &&
      h2.session.historyLastTs === T1 && h2.calls.logs.some(l => l.includes('[补漏] gethistory 返回异常 code=-352')));
    h.session.dispose(); h2.session.dispose();
  }
  {
    const h = mk({ now: 1000000, responses: [{ code: -1, message: 'fail' }] });
    await h.poller.pollHistory(12345);
    await h.poller.pollHistory(12345);
    h.clock.t += 10000;
    await h.poller.pollHistory(12345);
    const count1 = h.calls.logs.filter(l => l.includes('[补漏]')).length;
    h.clock.t += 21000; // 距首次正好 31000ms > 30000ms
    await h.poller.pollHistory(12345);
    const count2 = h.calls.logs.filter(l => l.includes('[补漏]')).length;
    ok('B4 失败日志 30 秒节流：窗口内连错 3 次只记 1 条，窗口外恢复记录', count1 === 1 && count2 === 2, count1 + '->' + count2);
    h.session.dispose();
  }
  {
    // B5：防重入锁 —— 第一次 fetch 未返回时第二次调用直接挡回，不并发拉取
    let release;
    let fetches = 0;
    const gate = new Promise(res => { release = res; });
    const session = new Session({ danmaku: { inputRoomId: 12345 }, historyTimer: null, historyLastTs: T1, historyLastKeys: new Set() });
    const poller = createHistoryPoller({
      fetchImpl: async () => { fetches++; await gate; return { json: async () => apiData([msg(1, '慢', T2)]) }; },
      getSession: () => session,
      ingestHistory: () => true,
    });
    const p1 = poller.pollHistory(12345);
    const r2 = await poller.pollHistory(12345);
    ok('B5 poll 进行中重入被挡住（只发 1 次请求）', r2 === false && fetches === 1 && poller.isPolling() === true);
    release();
    const r1 = await p1;
    ok('B5b 首次完成后正常释放锁', r1 === true && poller.isPolling() === false && session.historyLastTs === T2);
    session.dispose();
  }

  console.log('\n[C] 切房 / 断开时丢弃 in-flight 结果');
  {
    let release;
    const gate = new Promise(res => { release = res; });
    const session = new Session({ danmaku: { inputRoomId: 123 }, historyTimer: null, historyLastTs: T1, historyLastKeys: new Set() });
    const ingested = [];
    const logs = [];
    const poller = createHistoryPoller({
      fetchImpl: async () => { await gate; return { json: async () => apiData([msg(1, '旧房间弹幕', T2)]) }; },
      getSession: () => session,
      ingestHistory: (m) => { ingested.push(m); return true; },
      log: (s) => logs.push(s),
    });
    const p = poller.pollHistory(123);
    session.danmaku.inputRoomId = 456; // fetch 期间切到新房
    release();
    await p;
    ok('C1 fetch 期间切换房间：旧房间结果整条丢弃、游标不动', ingested.length === 0 && session.historyLastTs === T1 &&
      logs.some(l => l.includes('房间已变化')));
    session.dispose();
  }
  {
    let release;
    const gate = new Promise(res => { release = res; });
    const session = new Session({ danmaku: { inputRoomId: 123 }, historyTimer: null, historyLastTs: T1, historyLastKeys: new Set() });
    const ingested = [];
    const poller = createHistoryPoller({
      fetchImpl: async () => { await gate; return { json: async () => apiData([msg(1, '断开前弹幕', T2)]) }; },
      getSession: () => session,
      ingestHistory: (m) => { ingested.push(m); return true; },
    });
    const p = poller.pollHistory(123);
    session.danmaku = null; // fetch 期间断开
    release();
    await p;
    ok('C2 fetch 期间断开连接（danmaku=null）：不念断开后残留旧弹幕', ingested.length === 0 && session.historyLastTs === T1);
    session.dispose();
  }

  console.log('\n[D] startHistoryPoll / stopHistoryPoll / 统计');
  {
    const h = mk({ cursor: '', responses: [apiData([msg(1, '启动前的旧弹幕', T1), msg(2, '游标最新', T2)])] });
    await h.poller.startHistoryPoll(12345);
    await sleep(20);
    ok('D1 首次启动先按最新 timeline 建游标（不把开场前的历史弹幕全念一遍）', h.session.historyLastTs === T2 &&
      h.session.historyTimer !== null);
    h.poller.stopHistoryPoll();
    ok('D1b stopHistoryPoll 清掉定时器并置空句柄', h.session.historyTimer === null);
    h.session.dispose();
  }
  {
    // 重连/重复 start：已有游标 T1 → 不重新建游标跳过 T1~T3，立即补拉把 T2/T3 空窗弹幕补回来
    const oldTl = msg(1, '断线空窗期弹幕', T2);
    const h = mk({
      cursor: T1,
      responses: [
        apiData([oldTl, msg(2, '最新', T3)]), // 若错误地重取 maxTs 建游标，游标会被抬到 T3 把 oldTl 跳掉
        apiData([oldTl, msg(2, '最新', T3)]),
      ],
    });
    await h.poller.startHistoryPoll(12345);
    await sleep(20);
    ok('D2 重连重复 startHistoryPoll 保留旧游标不清空，空窗期弹幕补回来', h.session.historyLastTs === T3 &&
      h.calls.ingested.some(m => m.text === '断线空窗期弹幕'), h.calls.ingested.map(m => m.text).join(','));
    h.poller.stopHistoryPoll();
    h.session.dispose();
  }
  {
    const h = mk({
      responses: [apiData([msg(2, 'b', T2)], [msg(3, 'c', T3), msg(1, 'a', T1)])],
    });
    const all = await h.poller.fetchHistory(999);
    ok('D3 fetchHistory 合并 room+admin 并按 timeline 升序、请求 URL 带 roomid', all.length === 3 &&
      all.map(m => m.text).join(',') === 'a,b,c' && h.calls.urls[0].includes('roomid=999') && h.calls.fetchedStat === 3);
    h.session.dispose();
  }

  console.log('\n[E] 请求超时与过期轮次自愈');
  {
    const h = mk({ cursor: T1, timeoutMs: 60, responses: [() => new Promise(() => {})] });
    const t0 = Date.now();
    const r = await Promise.race([h.poller.pollHistory(12345), sleep(1500).then(() => 'HUNG')]);
    const cost = Date.now() - t0;
    ok('E1 挂起的 gethistory 在硬超时内判负（不是永久挂起）', r === false && cost < 1400, 'r=' + r + ' cost=' + cost + 'ms');
    ok('E1b 超时后释放轮询锁且不推游标，日志写「请求超时」', h.poller.isPolling() === false && h.session.historyLastTs === T1 &&
      h.calls.logs.some(l => l.includes('gethistory 拉取失败') && l.includes('请求超时')), h.calls.logs.join(' | '));
    h.session.dispose();
  }
  {
    const h = mk({ cursor: '', timeoutMs: 60, responses: [() => new Promise(() => {})] });
    const t0 = Date.now();
    const r = await Promise.race([h.poller.startHistoryPoll(12345).then(() => 'RET'), sleep(1500).then(() => 'HUNG')]);
    const cost = Date.now() - t0;
    ok('E2 首次建游标请求挂起也不会拖死 connectRoom（start 在超时内返回）', r === 'RET' && cost < 1400, 'r=' + r + ' cost=' + cost + 'ms');
    ok('E2b 建游标失败仍建立轮询定时器（下轮可重试），游标保持空', h.session.historyTimer !== null && h.session.historyLastTs === '');
    h.poller.stopHistoryPoll();
    h.session.dispose();
  }
  {
    let releaseOld, releaseNew;
    const gateOld = new Promise(r => { releaseOld = r; });
    const gateNew = new Promise(r => { releaseNew = r; });
    let callIdx = 0;
    const session = new Session({ danmaku: { inputRoomId: 123 }, historyTimer: null, historyLastTs: T1, historyLastKeys: new Set() });
    const ingested = [];
    const poller = createHistoryPoller({
      fetchImpl: () => {
        const i = callIdx++;
        const gate = i === 0 ? gateOld : gateNew;
        return gate.then(() => ({ json: async () => apiData([i === 0 ? msg(1, '旧轮', T2) : msg(2, '新轮', T3)]) }));
      },
      getSession: () => session,
      ingestHistory: (m) => { ingested.push(m.text); return true; },
    });
    const pOld = poller.pollHistory(123);
    poller.stopHistoryPoll();          // 旧轮次作废，同时允许新轮次立即开跑
    const pNew = poller.pollHistory(123);
    releaseOld();
    const rOld = await pOld;
    ok('E3 过期轮次返回 false：不注入旧弹幕、不回退游标', rOld === false && ingested.length === 0 && session.historyLastTs === T1);
    ok('E3b 旧轮次 finally 不得清掉新轮次的在飞锁', poller.isPolling() === true);
    releaseNew();
    const rNew = await pNew;
    ok('E3c 新轮次正常完成：注入新弹幕、推进游标并释放锁', rNew === true && ingested.join(',') === '新轮' &&
      session.historyLastTs === T3 && poller.isPolling() === false);
    session.dispose();
  }

  console.log('\n' + '='.repeat(60));
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('测试自身未捕获异常:', e);
  process.exit(1);
});
