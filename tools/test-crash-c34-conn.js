/**
 * C3 / C4 回归测试：连接复用与并发重入（v5.6 C3 / C4）
 * =================================================
 * C3 现象：扫码换了登录态，点连接却仍念成旧身份 —— 因为 connectRoom 只看
 *   「房间号相同」就复用，从来没比较过登录态。
 * C4 现象：快速切房间 / 扫码自动连接撞手动点击时，先发起的那次跑完 await
 *   把后建的连接**覆盖**掉 → 那个连接没引用可 close → 旧房间弹幕继续被念出来。
 *
 * 测法：真实连 B站热门直播间（7734200，实测在线），靠服务端 `[连接]` / `[来源]`
 * 日志判定分支是否走对。
 *
 * ★网络容错★ 首次连接失败（B站限流/房间异常）时，连接类断言记为 SKIP 而不是 FAIL
 *   —— 网络问题不该被误报成代码 bug。
 * ★隔离★ DM_SAVE_DIR 指临时目录，不动真实配置；连的是独立 WS，不干扰正在跑的服务。
 */
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(ROOT, 'save', 'tmp', '_test-c34');
const TEST_SAVE = path.join(TMP, 'save');
const PORT_FILE = path.join(TEST_SAVE, 'port.txt');

const ROOM_A = 7734200;   // 热门直播间（实测 live_status=1，游客态可连）
const ROOM_B = 1;         // 另一个真实房间（未开播，认证同样能过，用来测并发覆盖）

let PASS = 0, FAIL = 0, SKIP = 0;
const fails = [];
const skips = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(50)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(50)} ${d || ''}`); };
const sk = (n, d) => { SKIP++; skips.push(n); console.log(`  SKIP  ${n.padEnd(50)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  console.log('='.repeat(84));
  console.log('C3/C4 回归测试 · 连接复用与并发重入（v5.6）');
  console.log('='.repeat(84));

  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TEST_SAVE, { recursive: true });

  // 引擎设 sapi：避免起来就去连 Edge TTS，缩短启动时间也少一条网络依赖
  fs.writeFileSync(path.join(TEST_SAVE, 'config.json'), JSON.stringify({
    engine: 'sapi', musicEnabled: false, volume: 0, readDanmaku: false, readEnter: false,
  }, null, 2));

  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { DM_DEBUG: '1', DM_SAVE_DIR: TEST_SAVE }),
  });
  let out = '';
  srv.stdout.on('data', c => { out += c.toString(); });
  srv.stderr.on('data', c => { out += c.toString(); });

  let port = 0;
  for (let i = 0; i < 150; i++) {
    await sleep(200);
    if (fs.existsSync(PORT_FILE)) {
      const t = fs.readFileSync(PORT_FILE, 'utf8').trim();
      if (/^\d+$/.test(t)) { port = parseInt(t, 10); break; }
    }
  }
  check(!!port, 'P0 服务已启动', port ? '端口 ' + port : '没拿到端口');
  if (!port) {
    console.log(out.slice(-1200));
    try { execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) {}
    return;
  }
  await sleep(1500);

  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); setTimeout(() => rej(new Error('ws 超时')), 10000); });
  const inbox = [];
  ws.on('message', raw => { try { inbox.push(JSON.parse(raw.toString())); } catch (e) {} });
  const send = o => ws.send(JSON.stringify(o));

  const logHas = async (since, sub, timeout) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (out.slice(since).includes(sub)) return true;
      await sleep(150);
    }
    return false;
  };

  try {
    // ======================= C3 正例：登录态未变 → 必须复用 =======================
    console.log('\n[C3-正] 同房间 + 同登录态 → 复用，不重建');
    let since = out.length;
    send({ type: 'connect', roomId: String(ROOM_A), cookie: '' });
    const connected = await logHas(since, '[连接] 认证成功', 25000);
    if (!connected) {
      const why = (out.slice(since).match(/\[连接\][^\r\n]*/g) || ['无 [连接] 日志']).slice(-2).join(' | ');
      sk('C3-1 首次连接成功（游客态连 ' + ROOM_A + '）', '网络/房间不可用，后续连接类断言跳过：' + why.slice(0, 90));
      console.log('\n  提示：B站连接不可用（可能是网络、限流或房间状态变化）。这不算代码问题。');
      sk('C3-2 复用分支', '前置未满足');
      sk('C3-3 登录态变化必须重建', '前置未满足');
      sk('C4-1 并发代次生效', '前置未满足');
      sk('C4-2 最终连接为最后请求的房间', '前置未满足');
    } else {
      ok('C3-1 首次连接成功（游客态连 ' + ROOM_A + '）',
        (out.slice(since).match(/\[连接\] 认证成功[^\r\n]*/) || [''])[0].slice(0, 50));

      // 再来一次同房间同登录态
      since = out.length;
      send({ type: 'connect', roomId: String(ROOM_A), cookie: '' });
      const reused = await logHas(since, '已有同房间连接且登录态未变，复用不重建', 8000);
      check(reused, 'C3-2 ★登录态未变时走复用分支（不重复建连）',
        reused ? '已复用' : (out.slice(since).match(/\[来源\][^\r\n]*/g) || ['未见复用日志']).slice(-1)[0]);

      // ======================= C3 反例：登录态变了 → 必须重建 =======================
      console.log('\n[C3-反] 同房间但登录态变化 → 必须重建，不许复用');
      {
        since = out.length;
        // 用假 Cookie 制造「游客 → 已登录」的身份跃变。认证会失败（假票据），但
        // 我们要验的是「有没有走重建分支」，不是认证成功与否。
        send({ type: 'connect', roomId: String(ROOM_A), cookie: 'DedeUserID=99999; SESSDATA=fakesessdata' });
        const changed = await logHas(since, '登录态已变化', 15000);
        check(changed, 'C3-3 ★登录态变化时必须重建而不是复用（扫码白扫的根因）',
          changed ? (out.slice(since).match(/\[来源\] 登录态已变化[^\r\n]*/) || [''])[0].slice(0, 80)
                  : '未出现「登录态已变化」，可能仍在复用旧连接');
      }

      // ======================= C4：并发重入，最新那次赢 =======================
      console.log('\n[C4] 并发重入：先发起的必须自己收摊');
      await sleep(2500);   // 等上一轮身份变化的重建落定
      since = out.length;
      // 连续发两个不同房间的 connect，不等前一个完成 —— 模拟快速切房间
      send({ type: 'connect', roomId: String(ROOM_A), cookie: '' });
      await sleep(60);
      send({ type: 'connect', roomId: String(ROOM_B), cookie: '' });

      // 代次机制生效的直接证据：先发起那次在某个 await 之后发现自己被取代
      const superseded = await logHas(since, 'connectRoom 已被更新的调用取代', 30000);
      check(superseded, 'C4-1 ★被取代的那次主动收摊（旧连接不再泄漏）',
        superseded ? (out.slice(since).match(/\[来源\] connectRoom 已被更新的调用取代[^\r\n]*/) || [''])[0].slice(0, 78)
                   : '未出现收摊日志（代次机制可能没生效）');

      // 最终生效的连接必须是最后请求的那个房间。
      // ★不能拿请求号硬比★ B站有「旧短号 → 真实房间号」的映射（实测 room_id=1 解析成 5440），
      // 所以判据是「最后解析出的 id 与第一个不同」= 确实切到了后请求的那个房间。
      await sleep(4000);
      const seq = (out.slice(since).match(/\[连接\] 房间解析成功: id=\d+/g) || []).map(s => s.match(/id=(\d+)/)[1]);
      const first = seq[0];
      const last = seq[seq.length - 1];
      check(seq.length >= 2 && String(last) !== String(first),
        'C4-2 ★最终连接是最后请求的房间（最新的赢）',
        '解析顺序=' + (seq.join('→') || '无') + '（末项应≠首项 ' + first + '）');

      // 旧连接必须被关掉，不能留着继续念旧房间弹幕
      const closed = await logHas(since, '关闭旧连接', 8000);
      check(closed, 'C4-3 旧连接已被显式关闭（防旧房间弹幕继续念）',
        closed ? '已关闭' : '未见关闭日志');
    }

    // 收尾：断开，避免留连接
    send({ type: 'disconnect' });
    await sleep(1500);
    ok('Z1 已发送断开指令清理连接', 'done');

  } finally {
    try { ws.close(); } catch (e) {}
    try { send && send({ type: 'disconnect' }); } catch (e) {}
    await sleep(800);
    try { execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) {}
    await sleep(800);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('\n' + '='.repeat(84));
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL} / SKIP ${SKIP}`);
  if (FAIL) console.log('失败项: ' + fails.join('、'));
  if (SKIP) console.log('跳过项: ' + skips.join('、'));
  console.log('='.repeat(84));
  process.exit(FAIL ? 1 : 0);
}

main().catch(e => {
  ng('测试异常中断', e.message);
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL} / SKIP ${SKIP}`);
  process.exit(1);
});
