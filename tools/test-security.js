/**
 * 安全加固端到端测试（v5.6 · A 组安全 6 项）
 * =================================================
 * 真起服务（DM_SAVE_DIR 隔离临时目录），测：
 *   A1  畸形 URL（GET /%）→ 400，服务不崩
 *   A3  WS Origin 白名单：evil.com 拒绝 / 无 Origin 放行 / localhost 放行 / 端口不匹配拒绝
 *   A2  远端（局域网 IP 连接）发 connect/disconnect/test：无口令 denied，带对口令放行
 *   A4  /api/diagnose 远端 403、带口令 200；DM_DEBUG 下 /api/debug/getcookie 远端 403、本机 200
 *   A6  /api/open-overlay、/api/upload-font 远端 403（denied 在 spawn/写盘之前，不会误触发）
 *   A7  /api/qrcode、/api/qrcode/poll 只允许本机（远端 403，且闸在 key 参数校验之前）
 *
 * ★隔离★ DM_SAVE_DIR 指向 save/tmp/_test-security，绝不碰真实 save/。
 * ★远端模拟★ 用本机局域网 IPv4 连接，remoteAddress 非回环 → 走"远端要口令"分支。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const TMPROOT = path.join(ROOT, 'save', 'tmp', '_test-security');
const TEST_SAVE = path.join(TMPROOT, 'save');
const PORT_FILE = path.join(TEST_SAVE, 'port.txt');
const CFG_PATH = path.join(TEST_SAVE, 'config.json');

const PASSWORD = '测试口令abc123';

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(48)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(48)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 本机局域网 IPv4（非回环），用它连接时服务端 remoteAddress 不是 127.0.0.1 → 判"远端" */
function lanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const ni of (nets[name] || [])) {
      if (ni.family === 'IPv4' && !ni.internal) return ni.address;
    }
  }
  return null;
}

function httpGet(url, headers) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers: headers || {} }, res => {
      let body = '';
      res.on('data', c => body += c);
      // headers 一起带出来（A9 要验 Cache-Control；老断言只用 status/body，不受影响）
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    }).on('error', reject);
  });
}
function httpPost(url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST' }, res => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end('{}');
  });
}

function wsConnect(url, origin) {
  return new Promise(resolve => {
    const ws = new WebSocket(url, { headers: origin ? { Origin: origin } : {} });
    let settled = false;
    // ★判定要点★：ws 客户端的 'open' 在握手完成时就触发，而服务端 originAllowed 拒绝后会异步
    // close —— 所以"open"不能代表放行，得看连接**保持**住了没。等 1.2 秒没收到 close 才算真放行。
    const done = r => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => done({ ws, open: true, kept: true }), 1200);
    ws.on('open', () => { /* 不直接判定，交给 close 或超时 */ });
    ws.on('close', code => { done({ ws, open: false, kept: false, code }); });
    ws.on('error', () => { done({ ws, open: false, kept: false, code: 'error' }); });
  });
}

/** 发一条消息，等 2 秒，返回这段时间内有没有收到 denied 响应 */
function expectDeny(ws, msg, expect) {
  return new Promise(resolve => {
    let denied = false;
    const h = raw => { try { const m = JSON.parse(raw.toString()); if (m.denied) denied = true; } catch (e) { /* 忽略 */ } };
    ws.on('message', h);
    try { ws.send(JSON.stringify(msg)); } catch (e) { /* 忽略 */ }
    setTimeout(() => { ws.off('message', h); resolve(denied === expect); }, 2000);
  });
}

(async () => {
  console.log('='.repeat(80));
  console.log('安全加固端到端测试（A 组 v5.6）');
  console.log('='.repeat(80));

  // 准备隔离目录 + 口令配置
  fs.rmSync(TMPROOT, { recursive: true, force: true });
  fs.mkdirSync(TEST_SAVE, { recursive: true });
  fs.writeFileSync(CFG_PATH, JSON.stringify({
    musicOpEnabled: true, musicOpPassword: PASSWORD, volume: 0,
  }));

  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      DM_SAVE_DIR: TEST_SAVE, DM_DEBUG: '1', PYTHONUTF8: '1',
    }),
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  let port = null;
  for (let i = 0; i < 60 && !port; i++) {
    await sleep(250);
    if (fs.existsSync(PORT_FILE)) {
      const t = fs.readFileSync(PORT_FILE, 'utf8').trim();
      if (t) port = parseInt(t, 10);
    }
    if (srv.exitCode !== null) break;
  }
  if (!port) { console.log('服务没起来'); process.exit(2); }
  const LAN = lanIp();

  try {
    // ★先注入口令★ musicOpPassword 不落盘（SENSITIVE_FIELDS 连 loadConfig 都跳过），
    // 运行时是面板通过 config 消息下发的。这里从本机 ws 发一次 config 把口令写进 state.cfg，
    // 后面的"远端带口令放行"才有对象可比。
    const boot = await wsConnect(`ws://127.0.0.1:${port}`, null);
    if (boot.kept) {
      await new Promise(res => {
        boot.ws.on('message', () => res());
        boot.ws.send(JSON.stringify({ type: 'config', cfg: { musicOpPassword: PASSWORD } }));
        setTimeout(res, 1500);
      });
      boot.ws.close();
    }

    console.log('\n[A1] 畸形 URL 边界');
    const bad = await httpGet(`http://127.0.0.1:${port}/%`);
    check(bad.status === 400, 'A1a GET /% → 400 不崩', 'HTTP ' + bad.status);
    const alive = await httpGet(`http://127.0.0.1:${port}/`);
    check(alive.status === 200, 'A1b 服务仍然活着（随后正常请求 200）', 'HTTP ' + alive.status);

    console.log('\n[A3] WS Origin 白名单');
    const e1 = await wsConnect(`ws://127.0.0.1:${port}`, 'http://evil.com');
    check(!e1.kept, 'A3a 恶意 Origin(evil.com) 被拒', 'kept=' + e1.kept);
    const e2 = await wsConnect(`ws://127.0.0.1:${port}`, null);
    check(e2.kept, 'A3b 无 Origin（非浏览器客户端）放行', 'kept=' + e2.kept);
    if (e2.ws) e2.ws.close();
    const e3 = await wsConnect(`ws://127.0.0.1:${port}`, `http://localhost:${port}`);
    check(e3.kept, 'A3c localhost:端口 Origin 放行', 'kept=' + e3.kept);
    if (e3.ws) e3.ws.close();
    const e4 = await wsConnect(`ws://127.0.0.1:${port}`, 'http://evil.com:9999');
    check(!e4.kept, 'A3d 端口不匹配的 Origin 被拒', 'kept=' + e4.kept);

    console.log('\n[A2] 远端 connect/disconnect/test 要口令（用本机 LAN IP 模拟远端）');
    if (!LAN) {
      ng('A2 需要局域网 IP', '找不到非回环 IPv4');
    } else {
      const r = await wsConnect(`ws://${LAN}:${port}`, null);
      check(r.kept, 'A2a 远端连接能建立并保持（Origin 不拦远端）', 'kept=' + r.kept);
      if (r.kept) {
        check(await expectDeny(r.ws, { type: 'disconnect' }, true), 'A2b 远端 disconnect 无口令 → denied');
        check(await expectDeny(r.ws, { type: 'test' }, true), 'A2c 远端 test 无口令 → denied');
        // ★P0-2 端到端★ 上面 lib 层的 G1/G6 只是"保护集里有没有它"，
        // 测不到 server.js 那道统一闸门有没有真的生效。这条走真 WS、真远端 IP，
        // 才算把"远端能不能替主播刷B站搜索"这件事钉死。
        check(await expectDeny(r.ws, { type: 'musicOnlineSearch', kw: '测试' }, true),
          'A2e 远端 musicOnlineSearch 无口令 → denied（不替主播刷B站搜索）');
        // ★A 档收尾★ debugEvent 收紧为 auth:'local'：即便主播开 DM_DEBUG 排障，局域网设备也不能注入假弹幕
        check(await expectDeny(r.ws, { type: 'debugEvent', ev: { type: 'danmaku', text: '远端注入', uid: 999999, uname: 'x', sendtime: 1 } }, true),
          'A2f 远端 debugEvent（DM_DEBUG 开）→ denied（仅本机可注入）');
        check(await expectDeny(r.ws, { type: 'disconnect', pwd: PASSWORD }, false), 'A2d 远端 disconnect 带对口令 → 放行');
        r.ws.close();
      }
    }

    console.log('\n[A4] diagnose / debug-getcookie 鉴权');
    if (LAN) {
      const d1 = await httpGet(`http://${LAN}:${port}/api/diagnose`);
      check(d1.status === 403, 'A4a 远端 diagnose 无口令 → 403', 'HTTP ' + d1.status);
      // ★必须 encodeURIComponent★ 这里是中文口令，直接塞进 header 会被 Node 的 http
      // 拒绝（Invalid character in header content）——前端也是同样原因必须编码。
      // 这条同时验证了「中文口令走 header 方案可用」，是真机场景的命门。
      const d2 = await httpGet(`http://${LAN}:${port}/api/diagnose`,
        { 'X-Panel-Key': encodeURIComponent(PASSWORD) });
      check(d2.status === 200 && d2.body.includes('诊断'), 'A4b 远端 diagnose 带口令头 X-Panel-Key（中文）→ 200', 'HTTP ' + d2.status);
      // 编码后的错误口令照样得拒 —— 免得"一律编码"变成了万能钥匙
      const d2w = await httpGet(`http://${LAN}:${port}/api/diagnose`,
        { 'X-Panel-Key': encodeURIComponent(PASSWORD + 'x') });
      check(d2w.status === 403, 'A4f 远端口令头内容不对 → 403', 'HTTP ' + d2w.status);
      // ★P2-3 核心断言★ 口令只放 URL（旧写法）现在必须失效。
      // 没有这条的话，"改 header"很容易被写成"header 和 query 都认"——那是等于没改，
      // 口令照样留在浏览器历史/Referer 里。这条红了才说明 URL 通道真被堵死。
      const d2q = await httpGet(`http://${LAN}:${port}/api/diagnose?pwd=` + encodeURIComponent(PASSWORD));
      check(d2q.status === 403, 'A4e 远端只带 ?pwd= 已不放行（口令不再走 URL）', 'HTTP ' + d2q.status);
      const g1 = await httpGet(`http://${LAN}:${port}/api/debug/getcookie`);
      check(g1.status === 403, 'A4c DM_DEBUG 下远端 getcookie → 403（Cookie 不外流）', 'HTTP ' + g1.status);
    }
    const g2 = await httpGet(`http://127.0.0.1:${port}/api/debug/getcookie`);
    check(g2.status === 200, 'A4d 本机 getcookie 仍可用（排障场景不受影响）', 'HTTP ' + g2.status);

    console.log('\n[A6] open-overlay / upload-font 鉴权');
    if (LAN) {
      const o1 = await httpGet(`http://${LAN}:${port}/api/open-overlay`);
      check(o1.status === 403, 'A6a 远端 open-overlay → 403（denied 在 spawn 前，不会弹窗）', 'HTTP ' + o1.status);
      const u1 = await httpPost(`http://${LAN}:${port}/api/upload-font`);
      check(u1.status === 403, 'A6b 远端 upload-font → 403（denied 在写盘前）', 'HTTP ' + u1.status);
    }

    console.log('\n[A7] 扫码登录接口本机限制（安全 P0-1）');
    // 这两个入口原来完全裸奔：局域网任何人 /api/qrcode 拿 key → 轮询 poll → 主播误扫即丢 Cookie。
    // 断言重点不是"远端 403"这么简单，而是**闸的位置**：
    //   · 远端不带 key 也必须 403（说明本机闸在 key 参数校验**之前**，
    //     改错成"先查 key"就会返 400 —— 那条假绿的口子正好从这里漏）
    //   · 本机不带 key 必须 400（说明本机没被误拦，闸没一刀切）
    const q1 = await httpGet(`http://127.0.0.1:${port}/api/qrcode`);
    check(q1.status !== 403, 'A7a 本机 /api/qrcode 不被误拦（非 403）', 'HTTP ' + q1.status);
    if (q1.status === 200) {
      let hasKey = false;
      try { hasKey = !!JSON.parse(q1.body).key; } catch (e) { /* 解析失败即无 key */ }
      check(hasKey, 'A7b 本机返回带 key 的二维码', 'body=' + String(q1.body).slice(0, 60));
    } else {
      console.log(`  SKIP  A7b 本机 /api/qrcode 未返 200（网络不通？HTTP ${q1.status}），跳过 key 断言`);
    }
    if (LAN) {
      const q2 = await httpGet(`http://${LAN}:${port}/api/qrcode`);
      check(q2.status === 403, 'A7c 远端 /api/qrcode → 403（不能替别人生成二维码）', 'HTTP ' + q2.status);
      // ★这条是闸位置的判据★：不带 key 也要 403。若返 400 说明本机闸被挪到了 key 校验后面。
      const q3 = await httpGet(`http://${LAN}:${port}/api/qrcode/poll`);
      check(q3.status === 403, 'A7d 远端 /api/qrcode/poll 无 key 也 403（闸在参数校验前）', 'HTTP ' + q3.status);
    }
    const q4 = await httpGet(`http://127.0.0.1:${port}/api/qrcode/poll`);
    check(q4.status === 400, 'A7e 本机 /api/qrcode/poll 无 key → 400（本机放行到参数校验）', 'HTTP ' + q4.status);

    // ★假 key 分支（补「扫码登录全链路」的空白）★
    // 目的不是测 B站会返什么码，而是钉死两件事：
    //   ① 随便塞个无效 key 打不挂服务（恶意探测 / 手滑都算）
    //   ② 任何失败路径的响应里都**绝不能带登录凭据**（SESSDATA 等）——
    //      这条才是安全意义上的关键：万一哪天把 `status === 0` 判断写错，这里会立刻变红。
    const fakeKey = 'f'.repeat(32);
    const p1 = await httpGet(`http://127.0.0.1:${port}/api/qrcode/poll?key=` + fakeKey);
    if (p1.status === 500) {
      console.log('  SKIP  A7f~A7h 假 key 轮询返 500（网络不通？），跳过业务断言');
    } else {
      check(p1.status === 200, 'A7f 本机带假 key 轮询 → 200 业务返回（不崩）', 'HTTP ' + p1.status);
      let pj = null;
      try { pj = JSON.parse(p1.body); } catch (e) { /* 解析失败即判据不满足 */ }
      check(!!pj && pj.code !== 0, 'A7g 假 key 不会被判为登录成功（code≠0）', 'body=' + String(p1.body).slice(0, 80));
      check(!/SESSDATA|DedeUserID|bili_jct/i.test(String(p1.body)),
        'A7h 假 key 响应里没有任何登录凭据', String(p1.body).slice(0, 80));
    }
    const alive3 = await httpGet(`http://127.0.0.1:${port}/`);
    check(alive3.status === 200, 'A7i 假 key 轮询之后服务仍活着', 'HTTP ' + alive3.status);

    console.log('\n[A8] /api/selfcheck 鉴权（安全 P0-3）');
    // 体检报告含 Python 路径 / 音频设备名 / 语音列表 / 端口 → 环境情报，不能对局域网裸奔。
    // ★耗时也要断言★：完整体检要 spawn PowerShell + 跑一次真实 TTS 合成，3~10 秒才返回。
    // 如果 403 是"跑完整个体检再告诉你不行"，远端就还能白嫖一次完整检测（刷 PowerShell 的 DoS 面）。
    // 所以判据是"403 且够快"= 闸真的在体检之前。
    if (LAN) {
      const t0 = Date.now();
      const s1 = await httpGet(`http://${LAN}:${port}/api/selfcheck`);
      const dt = Date.now() - t0;
      check(s1.status === 403, 'A8a 远端 /api/selfcheck → 403（环境信息不外泄）', 'HTTP ' + s1.status);
      check(dt < 3000, 'A8b 远端 403 立刻返回（闸在体检之前，不白跑 PowerShell）', dt + 'ms');
    }
    const s2 = await httpGet(`http://127.0.0.1:${port}/api/selfcheck`);
    // ★判据用"非 403"而不是"必须 200"★ 体检项里含一次真实的晓晓合成，
    // 断网 / 设备变动都可能让它内部某项报错，但那是业务结果，与"本机有没有被误拦"无关。
    check(s2.status !== 403, 'A8c 本机 /api/selfcheck 不被误拦（非 403）', 'HTTP ' + s2.status);

    console.log('\n[A9] 静态页面缓存策略（根治"必须强刷"）');
    // index.html 内嵌全部 JS，被浏览器缓存住的话用户升级后看到的还是旧页面 ——
    // 而且浏览器连服务端都不问，换目录/重解压新版本都没用，只能靠人手动 Ctrl+F5。
    const h1 = await httpGet(`http://127.0.0.1:${port}/`);
    check(/no-cache/.test(String(h1.headers['cache-control'] || '')),
      'A9a /index.html → Cache-Control: no-cache', h1.headers['cache-control'] || '(无)');
    const h2 = await httpGet(`http://127.0.0.1:${port}/danmaku.html`);
    check(/no-cache/.test(String(h2.headers['cache-control'] || '')),
      'A9b /danmaku.html → no-cache（OBS 源改样式立即生效）', h2.headers['cache-control'] || '(无)');
    // ★反向断言★ 别一刀切把所有静态都设 no-cache：图标/字体这类不变的大文件
    // 每次回源是纯浪费。这条防"顺手把条件改成对所有扩展名生效"。
    const h3 = await httpGet(`http://127.0.0.1:${port}/favicon.ico`);
    check(!/no-cache/.test(String(h3.headers['cache-control'] || '')),
      'A9c /favicon.ico 不带 no-cache（非 HTML 照旧可缓存，没一刀切）', h3.headers['cache-control'] || '(无)');
  } finally {
    try { srv.kill(); } catch (e) { /* 忽略 */ }
    await sleep(1500);
    fs.rmSync(TMPROOT, { recursive: true, force: true });
  }

  console.log('\n' + '='.repeat(80));
  console.log(`结果：${PASS} 通过 / ${FAIL} 失败 / 共 ${PASS + FAIL}`);
  if (FAIL) console.log('失败项：' + fails.join('、'));
  else console.log('全部通过');
  console.log('='.repeat(80));
  process.exit(FAIL ? 1 : 0);
})().catch(e => {
  console.error('测试本身崩了:', (e && e.stack) || e);
  process.exit(2);
});
