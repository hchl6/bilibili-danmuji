'use strict';

/**
 * 测试：P2-2 事件归一化接线（server.js）+ 端到端验收
 *
 * 静态 W 段：
 *   W1 handleEvent 只有一个调用口（ingestEvent 内）—— 绕过它 = 绕过判重
 *   W2 三个来源都走 ingestEvent：WS(onEvent) / gethistory(pollHistory) / debugEvent
 *   W3 enterSeen 是 session defaults 字段（随 dispose 自动清）+ normalize(raw, session.enterSeen)
 *   W4 shouldSpeak 只认归一化 key（ev.dedupeKey / ev.antispamKey），旧的下游拼 key 已删除
 *   W5 bufferGift 用 ev.dedupeKey（连击 key 由归一化层算）
 *
 * 端到端 E 段（真起服务，端口 3947，DM_ENTER_DEDUPE_MS=800 缩短窗口，隔离 save）：
 *   E1 单条进场照常播报（事件 + SAPI 语音）
 *   E2 ★验收点②★ enter 先 / effect_enter 后（同一次进场两通道）→ 事件 1 条、语音 1 次
 *   E3 反向：effect_enter 先 / enter 后 → 同样只留 1 条
 *   E4 窗口过期（>800ms）后同昵称再次进场 → 重新放行（不永久吞）
 *   E5 同名不同 uid 两个人 → 都放行（不误杀）
 *   E6 关注（msgType=2）照常即时播报「感谢关注」
 *   E7 断开重连后同一个人再次进场照常播报（enterSeen 随 session.dispose 清零）
 */

const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');
const TMP = path.join(ROOT, 'save', 'tmp', '_test-event-normalizer');
const TEST_SAVE = path.join(TMP, 'save');
const PORT = 3947;

const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  \u2713 ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + n + '  [' + (d || '断言失败') + ']'); }
};

async function main() {
  console.log('='.repeat(86));
  console.log('P2-2 事件归一化：静态接线 + 端到端（进场双通道只播一次）');
  console.log('='.repeat(86));

  const raw = fs.readFileSync(SERVER, 'utf8');
  console.log('\n[W] 静态接线断言');
  {
    const calls = raw.match(/\bhandleEvent\(/g) || [];
    ok('W1 handleEvent 只有 1 个调用口（+1 处定义）', calls.length === 2, '出现 ' + calls.length + ' 次');
    ok('W2a WS onEvent 走 ingestEvent', raw.includes('onEvent: ev => ingestEvent(ev),'));
    ok('W2b gethistory 走 ingestEvent（source=history）', raw.includes("ingestEvent({ source: 'history', item: m })"));
    ok('W2c debugEvent 走 ingestEvent（source=debug）', raw.includes("ingestEvent(Object.assign({ source: 'debug' }, fakeEv));"));
    ok('W3 enterSeen 是 session defaults 的 Map', /\n\s*enterSeen: new Map\(\),/.test(raw));
    ok('W3b normalize 传入会话级 session.enterSeen', raw.includes('eventNormalizer.normalize(raw, session.enterSeen)'));
    ok('W4 shouldSpeak 只吃归一化事件（ev.dedupeKey / ev.antispamKey）',
      raw.includes('function shouldSpeak(ev) {') && raw.includes('session.recentByTime.get(ev.dedupeKey)')
      && raw.includes('session.recentByUser.get(ev.antispamKey)'));
    ok('W4b 下游旧拼 key 已删除（无 text + \'|\' + time / text + \'|\' + uid）',
      !raw.includes("text + '|' + time") && !raw.includes("text + '|' + uid"));
    ok('W5 bufferGift 用 ev.dedupeKey', raw.includes('const key = ev.dedupeKey ||'));
    ok('W6 归一化窗口可被测试环境变量缩短', raw.includes('DM_ENTER_DEDUPE_MS') && raw.includes('const ENTER_DEDUPE_MS ='));
  }

  console.log('\n[E] 端到端（真服务）');
  let srv = null, ws = null;
  let out = '';
  const msgs = [];
  const evCount = (uname) => msgs.filter(m => m.type === 'event' && m.ev && m.ev.uname === uname).length;
  const sapiCount = (kw) => msgs.filter(m => m.type === 'sapi' && String(m.text || '').includes(kw)).length;
  const waitUntil = async (fn, timeout) => {
    const t0 = Date.now();
    while (Date.now() - t0 < (timeout || 6000)) { if (fn()) return true; await sleep(80); }
    return false;
  };
  const attach = (w) => w.on('message', d => {
    try { msgs.push(JSON.parse(String(d))); } catch (e) { /* 忽略 */ }
  });
  const sendDebug = (w, ev) => new Promise((resolve, reject) => {
    const to = setTimeout(() => { w.off('message', on); reject(new Error('debugEventAck 超时: ' + ev.type)); }, 6000);
    const on = d => {
      let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
      if (m.type === 'debugEventAck' && m.ev === ev.type) { clearTimeout(to); w.off('message', on); resolve(m); }
    };
    w.on('message', on);
    w.send(JSON.stringify({ type: 'debugEvent', ev }));
  });

  try {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(TEST_SAVE, { recursive: true });
    fs.writeFileSync(path.join(TEST_SAVE, 'config.json'), JSON.stringify({
      engine: 'sapi', musicEnabled: false, volume: 0, readDanmaku: true, readEnter: true,
      readFollowing: false, onlyGuardEnter: false, enterNameMax: 20,
    }, null, 2));

    srv = spawn(process.execPath, [SERVER], {
      cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, {
        DM_DEBUG: '1', DM_SAVE_DIR: TEST_SAVE, PORT: String(PORT), DM_ENTER_DEDUPE_MS: '800',
      }),
    });
    srv.stdout.on('data', c => { out += c.toString(); });
    srv.stderr.on('data', c => { out += c.toString(); });

    let port = 0;
    for (let i = 0; i < 150; i++) {
      await sleep(200);
      const pf = path.join(TEST_SAVE, 'port.txt');
      if (fs.existsSync(pf)) {
        const t = fs.readFileSync(pf, 'utf8').trim();
        if (/^\d+$/.test(t)) { port = parseInt(t, 10); break; }
      }
    }
    ok('E0 测试服务已启动（端口隔离）', !!port, port ? '端口 ' + port : '未拿到端口');

    if (port) {
      const connect = async () => {
        const w = new WebSocket(`ws://127.0.0.1:${port}/?role=panel`);
        await new Promise((res, rej) => { w.on('open', res); w.on('error', rej); setTimeout(() => rej(new Error('ws 超时')), 8000); });
        attach(w);
        return w;
      };
      ws = await connect();

      // ---- E1 单条进场照常（事件 + 语音）----
      await sendDebug(ws, { type: 'enter', uid: 101, uname: '单条进场', msgType: 1, ts: Date.now() });
      const got1 = await waitUntil(() => evCount('单条进场') === 1, 3000);
      ok('E1 单条进场照常推送面板事件', got1, 'events=' + evCount('单条进场'));
      const sp1 = await waitUntil(() => sapiCount('单条进场进入了直播间') >= 1, 4000);
      ok('E1b 单条进场照常朗读（SAPI 播报）', sp1, 'sapi=' + sapiCount('单条进场进入了直播间'));
      await sleep(200);

      // ---- E2 ★验收点②：enter 先 / effect_enter 后 ----
      const e2a = await sendDebug(ws, { type: 'enter', uid: 202, uname: '双通道甲', msgType: 1, ts: Date.now() });
      const e2b = await sendDebug(ws, { type: 'effect_enter', uname: '双通道甲', text: '双通道甲 来了', ts: Date.now() });
      ok('E2a 两条 debugEvent 都收到 ack', e2a.ok === true && e2b.ok === true);
      await sleep(400);
      ok('E2 ★验收点②★ 同一次进场两通道 → 面板事件只 1 条（第一条 enter）',
        evCount('双通道甲') === 1 && msgs.some(m => m.type === 'event' && m.ev.uname === '双通道甲' && m.ev.type === 'enter'),
        'events=' + evCount('双通道甲'));
      ok('E2b 第二条 effect_enter 被归一化层丢弃（服务端日志只有 enter）',
        out.includes('事件: enter | 双通道甲') && !out.includes('事件: effect_enter | 双通道甲'));
      const sp2 = await waitUntil(() => sapiCount('双通道甲进入了直播间') >= 1, 4500);
      await sleep(600);
      ok('E2c ★只播报一次★（SAPI 语音 1 次，不是 2 次）',
        sp2 && sapiCount('双通道甲进入了直播间') === 1, 'sapi=' + sapiCount('双通道甲进入了直播间'));

      // ---- E3 反向：effect_enter 先 / enter 后 ----
      await sendDebug(ws, { type: 'effect_enter', uname: '双通道乙', text: '双通道乙 来了', ts: Date.now() });
      await sendDebug(ws, { type: 'enter', uid: 303, uname: '双通道乙', msgType: 1, ts: Date.now() });
      await sleep(400);
      ok('E3 反向（effect 先到）→ 事件也只 1 条，且保留 effect_enter 旧 type 给面板显示',
        evCount('双通道乙') === 1 && msgs.some(m => m.type === 'event' && m.ev.uname === '双通道乙' && m.ev.type === 'effect_enter'),
        'events=' + evCount('双通道乙'));
      const sp3 = await waitUntil(() => sapiCount('双通道乙进入了直播间') >= 1, 4500);
      await sleep(600);
      ok('E3b 反向也只播报一次', sp3 && sapiCount('双通道乙进入了直播间') === 1, 'sapi=' + sapiCount('双通道乙进入了直播间'));

      // ---- E4 窗口过期（800ms）后再次进场放行 ----
      await sendDebug(ws, { type: 'enter', uid: 404, uname: '过期测试丙', msgType: 1, ts: Date.now() });
      await sleep(1000);   // > DM_ENTER_DEDUPE_MS=800
      await sendDebug(ws, { type: 'effect_enter', uname: '过期测试丙', text: '过期测试丙 来了', ts: Date.now() });
      await sleep(400);
      ok('E4 超过判重窗口后同昵称再次进场照常放行（事件 2 条）', evCount('过期测试丙') === 2, 'events=' + evCount('过期测试丙'));

      // ---- E5 同名不同 uid 不误杀 ----
      await sendDebug(ws, { type: 'enter', uid: 505, uname: '同名观众丁', msgType: 1, ts: Date.now() });
      await sendDebug(ws, { type: 'enter', uid: 506, uname: '同名观众丁', msgType: 1, ts: Date.now() });
      await sleep(400);
      ok('E5 同名不同 uid 的两个人 → 都放行（事件 2 条，不误杀）', evCount('同名观众丁') === 2, 'events=' + evCount('同名观众丁'));

      // ---- E6 关注事件照常即时播报 ----
      await sendDebug(ws, { type: 'enter', uid: 606, uname: '关注测试', msgType: 2, ts: Date.now() });
      const sp6 = await waitUntil(() => sapiCount('感谢关注测试关注了直播间') >= 1, 3500);
      ok('E6 关注（msgType=2）照常即时播报「感谢关注」', sp6 && evCount('关注测试') === 1,
        'sapi=' + sapiCount('感谢关注测试关注了直播间'));

      // ---- E7 断开重连后 enterSeen 清零（session.dispose 换新 Map）----
      await sendDebug(ws, { type: 'enter', uid: 707, uname: '重连测试', msgType: 1, ts: Date.now() });
      await waitUntil(() => evCount('重连测试') === 1, 3000);
      const c0 = evCount('重连测试');
      ws.close();                       // close → stopAll → session.dispose()（enterSeen 换新 Map）
      await sleep(300);
      ws = await connect();             // 7 秒内重连面板，取消退出倒计时
      await sleep(300);
      await sendDebug(ws, { type: 'enter', uid: 707, uname: '重连测试', msgType: 1, ts: Date.now() });
      const got7 = await waitUntil(() => evCount('重连测试') > c0, 2500);
      ok('E7 断开重连后同一个人再进场照常放行（enterSeen 已随 dispose 清零，不会当重复吞掉）',
        got7 && evCount('重连测试') === c0 + 1, 'before=' + c0 + ' after=' + evCount('重连测试'));

      // ---- E8 弹幕双通道去重（归一化 dedupeKey = text|sendtime）----
      await sendDebug(ws, { type: 'danmaku', uid: 801, uname: '弹幕甲', text: '同一弹幕', time: 1800000001, isAdmin: false, hasMedal: false, ts: Date.now() });
      await sendDebug(ws, { type: 'danmaku', uid: 801, uname: '弹幕甲', text: '同一弹幕', time: 1800000001, isAdmin: false, hasMedal: false, ts: Date.now() });
      await sleep(500);
      const evA = msgs.filter(m => m.type === 'event' && m.ev && m.ev.uname === '弹幕甲').length;
      ok('E8 同 text+同 sendtime 第二条被双通道去重（面板事件 1 条）', evA === 1, 'events=' + evA);
      ok('E8b 服务端日志有「双通道去重拦截(静默): 同一弹幕」', out.includes('双通道去重拦截(静默): 同一弹幕'));
      const sp8 = await waitUntil(() => sapiCount('同一弹幕') >= 1, 3000);
      await sleep(400);
      ok('E8c 只朗读一次（SAPI 1 次）', sp8 && sapiCount('同一弹幕') === 1, 'sapi=' + sapiCount('同一弹幕'));

      // ---- E9 防刷屏去重（归一化 antispamKey = text|uid，sendtime 不同）----
      await sendDebug(ws, { type: 'danmaku', uid: 802, uname: '弹幕乙', text: '刷屏弹幕', time: 1800000002, isAdmin: false, hasMedal: false, ts: Date.now() });
      await sendDebug(ws, { type: 'danmaku', uid: 802, uname: '弹幕乙', text: '刷屏弹幕', time: 1800000003, isAdmin: false, hasMedal: false, ts: Date.now() });
      await sleep(500);
      const evB = msgs.filter(m => m.type === 'event' && m.ev && m.ev.uname === '弹幕乙').length;
      ok('E9 同 uid+同内容、sendtime 不同 → 防刷屏拦截（面板事件 1 条）', evB === 1, 'events=' + evB);
      ok('E9b 面板收到 suppressed 提示「防刷屏」（拦截可见）',
        msgs.some(m => m.type === 'suppressed' && m.reason === '防刷屏' && m.text === '刷屏弹幕'));
      const sp9 = await waitUntil(() => sapiCount('刷屏弹幕') >= 1, 3000);
      await sleep(400);
      ok('E9c 只朗读一次（SAPI 1 次）', sp9 && sapiCount('刷屏弹幕') === 1, 'sapi=' + sapiCount('刷屏弹幕'));

      // ---- E10 ★v6.2.x 补丁 A★ 同秒同文案：不同 uid 的两个人 → 都放行（不再被双通道去重误杀）----
      await sendDebug(ws, { type: 'danmaku', uid: 901, uname: '同文甲', text: '一起刷666', time: 1800000009, isAdmin: false, hasMedal: false, ts: Date.now() });
      await sendDebug(ws, { type: 'danmaku', uid: 902, uname: '同文乙', text: '一起刷666', time: 1800000009, isAdmin: false, hasMedal: false, ts: Date.now() });
      await sleep(500);
      ok('E10 不同 uid 同秒同文案 → 两条都放行（各 1 条事件）',
        evCount('同文甲') === 1 && evCount('同文乙') === 1, '甲=' + evCount('同文甲') + ' 乙=' + evCount('同文乙'));
      // 同一人的双推副本再来一条 → 仍被吞（uid 已被记进 3 秒窗口）
      await sendDebug(ws, { type: 'danmaku', uid: 901, uname: '同文甲', text: '一起刷666', time: 1800000009, isAdmin: false, hasMedal: false, ts: Date.now() });
      await sleep(400);
      ok('E10b 同 uid 的重复（另一通道副本）仍被吞', evCount('同文甲') === 1, '甲=' + evCount('同文甲'));
    }
  } catch (e) {
    ok('E 段执行异常', false, e.message);
  } finally {
    try { if (ws) ws.close(); } catch (e) { }
    try { if (srv) execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) { }
    await sleep(500);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { }
  }

  console.log('\n' + '='.repeat(86));
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
  console.log('='.repeat(86));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('测试自身异常:', e); process.exit(1); });
