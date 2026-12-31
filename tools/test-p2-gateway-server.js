'use strict';

/**
 * 测试：P2-1 服务器侧（路由表 + 网关接线）
 *
 * 静态 T 段（改错就静默坏的地方）：
 *   T0 25 条 wsRoute 登记，类型齐全无重复
 *   T1 每条 route 的 auth 声明 ↔ lib/panel-auth.js 的 PANEL_OP_TYPES 逐条一致（19 password / 5 none / 1 local）
 *   T2 老 switch 已删除；handler 里不再有 `PANEL_OP_TYPES.has(msg.type)` 名单；唯一入口 gateway.dispatch(ws, msg)
 *   T3 拒绝回执的字段与日志文案保持原样（面板/测试锚着它们）
 *   T4 handler 内容对得上类型（防止迁移错位：connect 里是 connectRoom、musicImport 里是 scanMusicDir…）
 *   T5 路由块里只剩 1 个 break（addUser 循环里的那个），其余全是 return
 *
 * 端到端 E 段（真起服务，端口 3946，隔离 save）：
 *   E1 ping/pong、E2 musicStatus、E3 musicList 走路由表照常工作
 *   E4 ★验收点 ①★ 未登记类型 → 回 error + 服务端日志「[网关] 未知消息类型，已拒绝: xxx」
 *   E5 缺 type 的垃圾消息 → 回 error + 日志「[网关] 非法消息」
 *   E6 远端（本机局域网 IP 连自己）免口令操作 → 被拒（denied 回执与改造前一致）
 *   E7 设口令后：远端不带/带错 → 拒；带对 → 放行（mirror 旧鉴权行为）
 *   E8 debugEvent 仍可用（auth local + DM_DEBUG=1 门控，本机 ws 没被网关挡掉）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execSync } = require('child_process');
const WebSocket = require('ws');
const { PANEL_OP_TYPES } = require(path.join(__dirname, '..', 'lib', 'panel-auth.js'));

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');
const TMP = path.join(ROOT, 'save', 'tmp', '_test-p2-gateway');
const TEST_SAVE = path.join(TMP, 'save');
const PORT = 3946;

const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  \u2713 ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + n + '  [' + (d || '断言失败') + ']'); }
};
const sk = (n, why) => console.log('  - ' + n + '  (跳过: ' + why + ')');

async function main() {
  console.log('='.repeat(86));
  console.log('P2-1 路由表 + 网关：静态断言 + 端到端');
  console.log('='.repeat(86));

  // ==================== 静态 ====================
  const raw = fs.readFileSync(SERVER, 'utf8');
  const ROUTE_BLOCK_A = raw.indexOf('// ---------------- WS 消息路由表（P2-1）----------------');
  const ROUTE_BLOCK_B = raw.indexOf('const gateway = new WsGateway({');
  const block = ROUTE_BLOCK_A >= 0 && ROUTE_BLOCK_B > ROUTE_BLOCK_A ? raw.slice(ROUTE_BLOCK_A, ROUTE_BLOCK_B) : '';

  console.log('\n[T] 静态断言');
  {
    const parsed = [...block.matchAll(/^wsRoute\('([A-Za-z0-9_]+)', \{ auth: '([a-z]+)' \}, \(msg, ws\) => \{/gm)]
      .map(m => ({ type: m[1], auth: m[2] }));
    ok('T0 路由块里解析到 25 条 wsRoute', parsed.length === 25, 'n=' + parsed.length);
    const types = parsed.map(p => p.type);
    ok('T0b 类型无重复', new Set(types).size === types.length);
    const EXPECT = ['connect', 'disconnect', 'config', 'musicStatus', 'musicImport', 'musicList', 'musicSearch',
      'musicDeleteTrack', 'musicClearLibrary', 'musicEnqueue', 'musicSkip', 'musicPause', 'musicResume',
      'musicStop', 'musicRemove', 'musicClearQueue', 'musicVolume', 'musicOnlineStatus', 'musicOnlineSearch',
      'musicOnlineEnqueue', 'musicOnlineCleanCache', 'musicOnlineReload', 'debugEvent', 'test', 'ping'];
    const miss = EXPECT.filter(t => !types.includes(t));
    const extra = types.filter(t => !EXPECT.includes(t));
    ok('T0c 类型与原 25 个 case 完全一致', miss.length === 0 && extra.length === 0,
      (miss.length ? '缺:' + miss : '') + (extra.length ? '多:' + extra : '') || '25/25');

    const pw = parsed.filter(p => p.auth === 'password').map(p => p.type).sort();
    const none = parsed.filter(p => p.auth === 'none').map(p => p.type).sort();
    const local = parsed.filter(p => p.auth === 'local').map(p => p.type).sort();
    ok('T1 auth=password 恰好等于 PANEL_OP_TYPES（19 条）',
      pw.join() === Array.from(PANEL_OP_TYPES).sort().join() && pw.length === 19,
      'pw=' + pw.length + ' 名单=' + PANEL_OP_TYPES.size);
    ok('T1b 其余 5 条为 none（只读/无副作用）',
      none.join() === 'musicList,musicOnlineStatus,musicSearch,musicStatus,ping'.split(',').sort().join(),
      none.join(','));
    ok('T1c debugEvent 为 local（仅本机可注入，A 档收紧）', local.join() === 'debugEvent', local.join(','));

    const noSwitch = !/^\s*switch \(msg\.type\)/m.test(raw);
    ok('T2 老 switch (msg.type) 已删除', noSwitch);
    // 注意：注释里还留着旧代码的说明文字（含 `PANEL_OP_TYPES.has(msg.type)` 字样），
    // 所以这里要锚**可执行的 guard 语句**，不能用 raw.includes 全文
    ok('T2b handler 里不再有 PANEL_OP_TYPES.has(msg.type) 名单式鉴权',
      !/if\s*\(PANEL_OP_TYPES\.has\(msg\.type\)\s*&&/.test(raw)
      && !/PANEL_OP_TYPES\.has\(msg\.type\)\s*\)\s*\{\s*const local/.test(raw));
    const mh = raw.slice(raw.indexOf("  ws.on('message', (raw) => {"));
    const mhEnd = mh.indexOf("  });");
    const mhBody = mhEnd > 0 ? mh.slice(0, mhEnd) : mh.slice(0, 800);
    ok('T2c 唯一入口 gateway.dispatch(ws, msg)；handler 里没有 switch',
      mhBody.includes('gateway.dispatch(ws, msg);') && !mhBody.includes('switch (msg.type)'),
      mhBody.split('\n').filter(l => /dispatch|switch/.test(l)).join(' | '));
    ok('T2d 网关块存在且登记了 WS_ROUTES', raw.includes('for (const r of WS_ROUTES) gateway.route(r.type, r);'));

    ok('T3 拒绝回执字段原样（musicResult/action/ok/denied/reason）',
      raw.includes("type: 'musicResult', action: msg.type, ok: false, denied: true,")
      && raw.includes("reason: local ? '口令错误' : (hasPwd ? '远端操作需要正确口令' : '远端操作已禁用（面板口令未设置）'),"));
    ok('T3b 拒绝日志文案原样 [music] 拒绝面板操作:', raw.includes("log('[music] 拒绝面板操作:', msg.type, '| 来源'"));

    // T4 迁移错位检查：类型 → 应出现的特征片段
    const sig = {
      connect: 'connectRoom(String(msg.roomId', disconnect: 'disconnectRoom();', config: 'applyMusicDir(wantMusicDir',
      musicStatus: 'musicStatusPayload()', musicImport: "scanMusicDir('手动重扫')", musicList: 'musicService.list()',
      musicSearch: 'musicSearchResult', musicDeleteTrack: 'removeTrack(', musicClearLibrary: 'clearLibrary()',
      musicEnqueue: 'musicService.enqueue(', musicSkip: 'musicService.skip()', musicPause: 'musicService.pause()',
      musicResume: 'musicService.resume()', musicStop: 'musicService.stop()', musicRemove: 'removeAt(',
      musicClearQueue: 'clearQueue()', musicVolume: 'setVolume(msg.volume)', musicOnlineStatus: 'onlineStatusPayload()',
      musicOnlineSearch: "'onlineSearch'", musicOnlineEnqueue: "'onlineEnqueue'", musicOnlineCleanCache: 'cleanCache()',
      musicOnlineReload: 'lxHost.reload()', debugEvent: 'debugEventAck', test: '这是测试语音', ping: "type: 'pong'",
    };
    const parts = block.split(/\n(?=wsRoute\(')/);
    const wrong = [];
    for (const p of parts) {
      const m = /^wsRoute\('([A-Za-z0-9_]+)'/.exec(p);
      if (!m) continue;
      const t = m[1];
      if (sig[t] && !p.includes(sig[t])) wrong.push(t + ' 缺 ' + sig[t]);
    }
    ok('T4 每个 handler 的内容与类型对得上（迁移没错位）', wrong.length === 0, wrong.join(' ; ') || '25/25');

    const breaksInBlock = (block.match(/\bbreak;/g) || []).length;
    ok('T5 路由块只剩 1 个 break（循环内），其余 break 已改 return', breaksInBlock === 1, 'break=' + breaksInBlock);
    ok('T5b 旧 case 标签不再残留', !/^\s{6}case '[A-Za-z0-9_]+':/m.test(raw));
  }

  // ==================== 端到端 ====================
  console.log('\n[E] 端到端（真服务）');
  let srv = null, ws = null, wsRemote = null;
  let out = '';
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(TEST_SAVE, { recursive: true });
    fs.writeFileSync(path.join(TEST_SAVE, 'config.json'), JSON.stringify({
      engine: 'sapi', musicEnabled: false, volume: 0, readDanmaku: false, readEnter: false,
    }, null, 2));

    srv = spawn(process.execPath, [SERVER], {
      cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, { DM_DEBUG: '1', DM_SAVE_DIR: TEST_SAVE, PORT: String(PORT) }),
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
      const waitMsg = (w, pred, timeout) => new Promise((resolve, reject) => {
        const to = setTimeout(() => { try { w.off('message', on); } catch (e) { } reject(new Error('等消息超时')); }, timeout || 8000);
        const on = d => {
          let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
          if (pred(m)) { clearTimeout(to); w.off('message', on); resolve(m); }
        };
        w.on('message', on);
      });
      const connectWs = async (url) => {
        const w = new WebSocket(url);
        await new Promise((res, rej) => {
          w.on('open', res); w.on('error', rej);
          setTimeout(() => rej(new Error('ws 连接超时')), 8000);
        });
        return w;
      };

      ws = await connectWs(`ws://127.0.0.1:${port}/?role=panel`);
      ok('E0b 本机 panel 连上', ws.readyState === WebSocket.OPEN);

      // E1 ping/pong
      let p = waitMsg(ws, m => m.type === 'pong');
      ws.send(JSON.stringify({ type: 'ping' }));
      ok('E1 ping → pong 走路由表正常', (await p).type === 'pong');

      // E2 musicStatus（none 鉴权）
      p = waitMsg(ws, m => m.type === 'musicStatus');
      ws.send(JSON.stringify({ type: 'musicStatus' }));
      const st = await p;
      ok('E2 musicStatus 返回 status 载荷', !!st.status && typeof st.status === 'object');

      // E3 musicList
      p = waitMsg(ws, m => m.type === 'musicList');
      ws.send(JSON.stringify({ type: 'musicList' }));
      const ml = await p;
      ok('E3 musicList 返回 tracks 数组', Array.isArray(ml.tracks) && ml.total === ml.tracks.length);

      // E4 ★验收点①★ 未登记类型：error 回执 + 服务端日志
      p = waitMsg(ws, m => m.type === 'error');
      ws.send(JSON.stringify({ type: 'totallyUnknownType', foo: 1 }));
      const errMsg = await p;
      ok('E4 未登记类型收到 error 回执（带原因）',
        errMsg.ok === false && /未知消息类型/.test(String(errMsg.msg || '')) && /totallyUnknownType/.test(String(errMsg.msg || '')),
        errMsg.msg);
      await sleep(150);
      ok('E4b ★验收点①★ 服务端日志记录了拒绝（带类型名）',
        out.includes('[网关] 未知消息类型，已拒绝: totallyUnknownType'), '日志已出现');

      // E5 缺 type 的垃圾消息
      p = waitMsg(ws, m => m.type === 'error');
      ws.send(JSON.stringify({ foo: 1 }));
      const inv = await p;
      ok('E5 缺 type → error 回执 + 日志「非法消息」',
        inv.ok === false && out.includes('[网关] 非法消息（缺少 type），已拒绝'), inv.msg);

      // E8 debugEvent 仍可用（local 路由 + DM_DEBUG 门控）
      p = waitMsg(ws, m => m.type === 'debugEventAck');
      ws.send(JSON.stringify({ type: 'debugEvent', ev: { type: 'danmaku', text: '网关测试', uid: 9001, uname: '测试', isAdmin: false, hasMedal: false, sendtime: 1 } }));
      const ack = await p;
      ok('E8 debugEvent 没被网关挡住（debugEventAck 回来）', ack.ok === true && ack.ev === 'danmaku');

      // ---- 远端连接（用本机局域网 IP 连自己 → 服务端看到的是局域网地址，不算本机）----
      const lanIp = (() => {
        const ifs = os.networkInterfaces();
        for (const k of Object.keys(ifs)) {
          for (const a of ifs[k] || []) {
            if (a && a.family === 'IPv4' && !a.internal) return a.address;
          }
        }
        return null;
      })();
      if (!lanIp) {
        sk('E6/E7 远端鉴权', '没有局域网网卡');
      } else {
        try {
          wsRemote = await connectWs(`ws://${lanIp}:${port}/?role=panel`);
        } catch (e) {
          wsRemote = null;
          sk('E6/E7 远端鉴权', '本机连自己的局域网 IP 失败: ' + e.message);
        }
      }

      if (wsRemote) {
        // E6 远端 + 没设口令 → disconnect 被拒（回执字段与改造前一致）
        p = waitMsg(wsRemote, m => m.type === 'musicResult' && m.action === 'disconnect');
        wsRemote.send(JSON.stringify({ type: 'disconnect' }));
        const denied = await p;
        ok('E6 远端无口令 disconnect 被拒（denied=true, ok=false）',
          denied.ok === false && denied.denied === true, JSON.stringify(denied));
        ok('E6b 拒绝原因 = 远端操作已禁用（面板口令未设置）',
          String(denied.reason || '') === '远端操作已禁用（面板口令未设置）', denied.reason);
        await sleep(150);
        ok('E6c 服务端日志有 [music] 拒绝面板操作: disconnect',
          out.includes('[music] 拒绝面板操作: disconnect'), '已记录');
        ok('E6d 被拒的 disconnect 没有真的执行（没有「disconnectRoom 已全停」日志）',
          !out.includes('disconnectRoom 已全停'));

        // E7 设口令：本机 panel 发 config 改口令（password 路由，本机免口令）
        p = waitMsg(ws, m => m.type === 'cfg');
        ws.send(JSON.stringify({ type: 'config', cfg: { musicOpPassword: 'p2testpwd' } }));
        await p;
        await sleep(100);

        // 远端不带口令 → musicPause 被拒，原因 = 远端操作需要正确口令
        p = waitMsg(wsRemote, m => m.type === 'musicResult' && m.action === 'musicPause');
        wsRemote.send(JSON.stringify({ type: 'musicPause' }));
        const d2 = await p;
        ok('E7 设口令后远端不带口令 → 被拒（原因=需要正确口令）',
          d2.ok === false && d2.denied === true && String(d2.reason || '') === '远端操作需要正确口令', d2.reason);

        // 远端带错口令 → 拒
        p = waitMsg(wsRemote, m => m.type === 'musicResult' && m.action === 'musicPause');
        wsRemote.send(JSON.stringify({ type: 'musicPause', pwd: 'wrong' }));
        ok('E7b 远端口令错 → 仍被拒', (await p).denied === true);

        // 远端带对口令 → 放行到 handler（musicPause 回 musicResult action=pause，不再 denied）
        p = waitMsg(wsRemote, m => m.type === 'musicResult' && m.action === 'pause');
        wsRemote.send(JSON.stringify({ type: 'musicPause', pwd: 'p2testpwd' }));
        const allowed = await p;
        ok('E7c 远端口令正确 → 放行到 handler（无 denied 字段）',
          allowed.denied !== true && typeof allowed.ok === 'boolean', JSON.stringify(allowed));

        // 本机免口令：不带 pwd 的 password 路由照常放行（musicPause）
        p = waitMsg(ws, m => m.type === 'musicResult' && m.action === 'pause');
        ws.send(JSON.stringify({ type: 'musicPause' }));
        ok('E7d 本机不带口令仍放行（password 路由本机免口令）', (await p).denied !== true);
      }
    }
  } catch (e) {
    ok('E 段执行异常', false, e.message);
  } finally {
    try { if (ws) ws.close(); } catch (e) { }
    try { if (wsRemote) wsRemote.close(); } catch (e) { }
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
