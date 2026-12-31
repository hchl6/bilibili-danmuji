'use strict';

/**
 * gethistory 弹幕补漏轮询器（A 档收尾从 server.js 抽出的模块）
 *
 * 为什么抽出来：补丁 C 的游标规则（同秒 >= + historyLastKeys 跳重、处理完才推游标、
 * 失败不推游标、失败日志节流）以前只能躺在 server.js 里靠字符串 includes 断言"看着在"，
 * 逻辑写坏了字符串照样在（假绿）。抽成工厂注入 fetchImpl / getSession / ingestHistory 后：
 *   · server.js 里只留一个实例 + 4 个同名薄包装，connectRoom 调用点不变；
 *   · 单测用假 fetch 直接 require 本模块真跑轮询流程，不联网、不起服务。
 *
 * 状态归属：
 *   · historyPolling / historyFailLogAt 为实例字段（server 只建一个实例，与原模块级 let 等价；
 *     不属于会话状态——historyPolling 由每次 poll 自己的 finally 复位，跨会话保留 30s 日志节流无碍）。
 *   · 游标 historyLastTs / historyLastKeys / 定时器 historyTimer 全部在 session 上（随 session.dispose 还原）。
 */

const HISTORY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';

function createHistoryPoller(deps) {
  const d = deps || {};
  const fetchImpl = typeof d.fetchImpl === 'function' ? d.fetchImpl : (url, opts) => fetch(url, opts);
  const getSession = typeof d.getSession === 'function' ? d.getSession : () => null;
  const ingestHistory = typeof d.ingestHistory === 'function' ? d.ingestHistory : () => false;
  const log = typeof d.log === 'function' ? d.log : () => {};
  const onFetched = typeof d.onFetched === 'function' ? d.onFetched : () => {};
  const onInjected = typeof d.onInjected === 'function' ? d.onInjected : () => {};
  const now = typeof d.now === 'function' ? d.now : () => Date.now();
  const isDebug = typeof d.isDebug === 'function' ? d.isDebug : () => !!process.env.DM_DEBUG;
  const intervalMs = Number(d.intervalMs) || 3000;
  const timeoutMs = Math.max(200, Number(d.timeoutMs) || 5000);   // 单次 gethistory 请求硬超时（防挂起拖死轮询锁与 connectRoom）

  let historyPolling = false;   // 防重入（只由当代 poll 自己的 finally 复位）
  let historyFailLogAt = 0;     // gethistory 失败日志节流（30 秒最多一行，防 3s 轮询刷屏）
  let pollSeq = 0;              // 轮询代次：stop/重开 +1，过期轮次的结果、游标写入与锁释放一律作废

  // 拉取 gethistory 弹幕列表（公共：pollHistory 轮询 + startHistoryPoll 建游标共用，避免两处重复 fetch 逻辑）
  async function fetchHistory(roomId) {
    const url = `https://api.live.bilibili.com/xlive/web-room/v1/dM/gethistory?roomid=${roomId}`;
    const opts = {
      headers: { 'User-Agent': HISTORY_UA, 'Referer': `https://live.bilibili.com/${roomId}` }
    };
    // 超时双保险：AbortController 让真 fetch 尽早断开底层连接；Promise.race 保证即使注入的
    // fetchImpl 不理会 signal（或底层库不响应 abort），挂起请求也会在 timeoutMs 内判负。
    // 没有这层时，网络「挂着不返回」会让 historyPolling 锁永远不释放（换房重连也空转），
    // 首次连接 connectRoom 的 await startHistoryPoll 也会被一并拖死。
    const ctl = new AbortController();
    opts.signal = ctl.signal;
    let timer = null;
    const timeoutErr = new Error('gethistory 请求超时(' + timeoutMs + 'ms)');
    const TIMEOUT_SENTINEL = { __dmTimeout: true };
    // 用「哨兵 resolve」而不是 reject：保证这个 Promise 无论有没有被 race 采用都不会触发 unhandledRejection；
    // 拿到哨兵后显式 throw，让 pollHistory 的 catch 走既有的「拉取失败」节流日志路径。
    const timeoutP = new Promise((resolve) => {
      timer = setTimeout(() => { try { ctl.abort(timeoutErr); } catch (e) { /* 忽略 */ } resolve(TIMEOUT_SENTINEL); }, timeoutMs);
      if (timer.unref) timer.unref();
    });
    let j;
    try {
      j = await Promise.race([fetchImpl(url, opts).then(res => res.json()), timeoutP]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (j === TIMEOUT_SENTINEL) throw timeoutErr;
    if (j.code !== 0 || !j.data) {
      // 原来静默 return []：补漏坏了完全看不见（"不稳"排查时像没问题一样）—— 节流记一行
      if (now() - historyFailLogAt > 30000) {
        historyFailLogAt = now();
        log('[补漏] gethistory 返回异常 code=' + j.code + ' ' + (j.message || ''));
      }
      return [];
    }
    const all = [...(j.data.room || []), ...(j.data.admin || [])];
    all.sort((a, b) => (a.timeline || '').localeCompare(b.timeline || ''));
    onFetched(all.length);   // 统计用：拉到的条数（含滚动窗口里重复的）
    return all;
  }

  async function pollHistory(roomId) {
    if (historyPolling) return false;
    const seq = pollSeq;            // 记下本轮所属代次：stop/重开后本轮即为过期轮次
    historyPolling = true;
    try {
      const all = await fetchHistory(roomId);
      if (seq !== pollSeq) return false;   // 过期轮次：结果、游标写入一律丢弃（锁在 finally 也不归它管）
      const session = getSession();
      if (!session) return false;
      // 房间校验：fetch 期间用户可能已断开/切换房间——丢弃旧房间的 in-flight 结果，避免"断开后还读断开前弹幕"
      const currentRoom = session.danmaku ? session.danmaku.inputRoomId : null;
      if (currentRoom !== roomId) {
        log('[pollHistory] 房间已变化(' + roomId + '→' + (currentRoom || '无') + ')，丢弃结果');
        return false;
      }
      if (!all.length) return false;
      // 游标去重（补丁 C）：
      //   · 游标过滤用 `>= cursor`：同秒排在后面的弹幕不再因严格 `>` 被永久跳过；
      //   · 游标那一秒靠 historyLastKeys 精确跳过已处理过的条目；key 带 uid —— 与 shouldSpeak
      //     的按 uid 区分口径一致，避免同秒不同人同文案共用同一个 key 互相顶掉；
      //   · 游标放到全部处理完之后才推：中途异常不会越过去把整批弹幕丢掉。
      // 注意：这里不再调 shouldSpeak——handleEvent 里统一去重（否则 double-check 会把刚 set 的 key 立刻拦截）
      const cursor = session.historyLastTs;
      const boundaryKeys = session.historyLastKeys;
      const hKey = m => (m.uid || '') + '|' + (m.text || '') + '|' + (m.timeline || '');
      const newMsgs = all.filter(m => m && m.text && (
        !m.timeline || m.timeline > cursor
        || (m.timeline === cursor && !boundaryKeys.has(hKey(m)))
      ));
      if (!newMsgs.length) return false;
      for (const m of newMsgs) {
        if (ingestHistory(m)) onInjected();
      }
      const lastTl = newMsgs[newMsgs.length - 1].timeline || '';
      if (lastTl) {
        if (lastTl !== cursor) {
          session.historyLastTs = lastTl;
          session.historyLastKeys = new Set(newMsgs.filter(m => m.timeline === lastTl).map(hKey));
        } else {
          for (const m of newMsgs) if (m.timeline === lastTl) boundaryKeys.add(hKey(m));
        }
      }
      return true;
    } catch (e) {
      // fetch 抛错 / 网络异常 / ingest 异常：游标不推进，下轮还能重拉；日志 30s 节流
      if (now() - historyFailLogAt > 30000) {
        historyFailLogAt = now();
        log('[补漏] gethistory 拉取失败: ' + e.message);
      }
      return false;
    } finally {
      // 只许当代轮次解锁：旧轮次晚返回时若无条件清锁，会把新轮次的在飞锁误清掉（并发重入）
      if (seq === pollSeq) historyPolling = false;
    }
  }

  async function startHistoryPoll(roomId) {
    stopHistoryPoll();
    const seq = pollSeq;             // stopHistoryPoll 已 +1，本代次只属于这次启动
    const session = getSession();
    if (!session) return;
    // 不无条件清游标重取 maxTs：WS 自动重连（同会话）会把空窗期刚发生的弹幕直接跳过去。
    // 断开全停时 session.dispose() 已把 historyLastTs/historyLastKeys 还原为空 → 才建游标。
    if (!session.historyLastTs) {
      // 独立建游标（不依赖 historyPolling 锁——旧房间 poll in-flight 时，若走 pollHistory 建游标会被挡，
      // 游标建失败 → 定时器首轮读到"打开前的旧弹幕"。独立 fetch 直接取最新 timeline 建游标，稳）
      try {
        const all = await fetchHistory(roomId);
        if (seq !== pollSeq) return;   // await 期间被更新的 start/stop 取代：别写旧游标、别抢新轮询
        if (all.length) {
          const maxTs = all[all.length - 1].timeline || ''; // fetchHistory 已按 timeline 排序，最后一条最新
          session.historyLastTs = maxTs;
          session.historyLastKeys = new Set();   // 新建游标：还没有"已处理过的同秒条目"
          if (isDebug()) log('历史游标建立:', maxTs);
        }
      } catch (e) { /* 建游标失败忽略（含超时），定时器首轮会重新建 */ }
    }
    if (seq !== pollSeq) return;   // 过期启动不再补建定时器（否则 stopAll 之后还可能复活出一个轮询）
    // 3 秒轮询（v4.1 从 1.5 秒放宽，防风控；它只是补漏通道，主通道是 WS）
    session.historyTimer = session.setInterval(() => pollHistory(roomId), intervalMs);
    pollHistory(roomId); // 启动后立即拉一次（从游标之后的新弹幕开始读）
  }

  function stopHistoryPoll() {
    pollSeq++;                 // 让一切 in-flight 轮次过期（结果/游标写入/锁释放都不再生效）
    historyPolling = false;    // 允许新轮次立即开始；旧轮次 finally 因 seq 过期不会误清新的在飞锁
    const session = getSession();
    if (session && session.historyTimer) { session.clearInterval(session.historyTimer); session.historyTimer = null; }
  }

  return {
    fetchHistory,
    pollHistory,
    startHistoryPoll,
    stopHistoryPoll,
    isPolling: () => historyPolling,
  };
}

module.exports = { createHistoryPoller, HISTORY_UA };
