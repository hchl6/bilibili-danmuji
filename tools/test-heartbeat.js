/**
 * WS 心跳保活 · 僵尸连接回收测试（v6.3 P0-1）
 * =================================================
 * 为什么要有这个测试：
 *   所有"还有没有人"的判定都建立在 `ws.readyState === OPEN` 上，而 readyState
 *   只在服务端**感知到断开**时才会变。浏览器崩溃 / 拔网线 / 系统休眠时 TCP 不发 FIN，
 *   连接会永远"活着" → 僵尸 panel → otherLive 恒 true → 叉掉真面板也永不停、服务永不退出。
 *   心跳是唯一能兜住这种情况的机制。
 *
 * ★怎么造僵尸★ Node 的 ws 客户端收到 ping 会在协议层自动回 pong，
 *   所以"断开网络"是造不出来的 —— 必须 `ws._socket.pause()` 暂停底层读取，
 *   让它收不到 ping，自然就不会回 pong。这才是真实的"客户端失联"状态。
 *
 * ★测两个方向★
 *   ① 正常连接**不许**被误杀（误杀 = 把正在看的页面踢掉，比僵尸更糟）
 *   ② 僵尸连接**必须**被回收，且回收后要走完整的断开流程（触发全停）
 *
 * ★隔离★ DM_HEARTBEAT_MS 缩短到 800ms（默认 30 秒），独立端口 + DM_SAVE_DIR。
 */
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(ROOT, 'save', 'tmp', '_test-heartbeat');
const TEST_SAVE = path.join(TMP, 'save');
const PORT_FILE = path.join(TEST_SAVE, 'port.txt');
const TEST_PORT = 3918;
const HB_MS = 800;   // 心跳周期（生产 30000）

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(50)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(50)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  console.log('='.repeat(84));
  console.log('WS 心跳保活 · 僵尸连接回收测试（v6.3 P0-1）');
  console.log('='.repeat(84));

  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TEST_SAVE, { recursive: true });
  fs.writeFileSync(path.join(TEST_SAVE, 'config.json'), JSON.stringify({
    engine: 'sapi', musicEnabled: false, volume: 0, readDanmaku: false, readEnter: false,
  }, null, 2));

  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, {
      DM_DEBUG: '1', DM_SAVE_DIR: TEST_SAVE, PORT: String(TEST_PORT),
      DM_HEARTBEAT_MS: String(HB_MS),
    }),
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
  check(!!port, 'P0 测试服务已启动（心跳周期 ' + HB_MS + 'ms）', port ? '端口 ' + port : '没拿到端口');
  if (!port) {
    console.log(out.slice(-1200));
    try { execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) {}
    return;
  }
  await sleep(800);

  const open = async (role) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?role=${role}`);
    await new Promise((res, rej) => {
      ws.on('open', res); ws.on('error', rej);
      setTimeout(() => rej(new Error(role + ' open 超时')), 10000);
    });
    return ws;
  };
  // 造僵尸：暂停底层 socket → 收不到 ping → 不回 pong
  const makeZombie = async (role) => {
    const ws = await open(role);
    ws._socket.pause();
    return ws;
  };
  // ★为什么必须 resume 才能断言★ 僵尸客户端 socket 是 pause 状态，
  //   服务端 terminate 发来的 close 帧它**根本读不到** —— 它自己永远不知道被踢了
  //   （这正是"失联"的定义）。所以"客户端 readyState"不能作判据，
  //   必须先恢复读取，让它把积压的关闭事件收完，再看连接是不是真的没了。
  const reviveThenCheckClosed = async (ws, ms) => {
    try { ws._socket.resume(); } catch (e) { /* 已关的会抛，忽略 */ }
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (ws.readyState !== WebSocket.OPEN) return true;
      await sleep(100);
    }
    return ws.readyState !== WebSocket.OPEN;
  };

  try {
    // ============ H1 正常连接不许被误杀 ============
    // 这一条防的是"改过头"：心跳写错最容易的后果就是把好连接也踢了。
    console.log('\n[H1] 正常连接连续多轮心跳后仍然存活（防误杀）');
    const livePanel = await open('panel');
    const liveZombie = await makeZombie('display');
    await sleep(HB_MS * 4);   // 跨 4 个心跳周期
    check(livePanel.readyState === WebSocket.OPEN,
      'H1 正常 panel 连接经过 4 轮心跳仍存活', 'readyState=' + livePanel.readyState);

    // ============ H2 僵尸连接必须被回收 ============
    console.log('\n[H2] 不回 pong 的连接必须被回收');
    // 注意顺序：先看日志（服务端视角，最可靠），再看连接（需要 resume 才看得到）
    check(out.includes('[心跳] 客户端无响应，回收僵尸连接 [display]'),
      'H2 服务端日志记录了回收动作（含身份，便于排查）');
    const zombieReallyClosed = await reviveThenCheckClosed(liveZombie, 3000);
    check(zombieReallyClosed,
      'H3 僵尸 display 连接确实已断开（恢复读取后收到关闭）',
      'readyState=' + liveZombie.readyState + '（1=OPEN 3=CLOSED）');

    // ============ H4 僵尸回收要走完整断开流程 ============
    // 僵尸 panel 被回收 = 真的没人了 → 必须触发 stopAll，而不是静默踢掉连接就算完。
    // 否则"浏览器崩溃那次"仍然会留下音乐在放、服务不退 —— 心跳等于白加。
    console.log('\n[H4] 僵尸 panel 被回收后要走完整全停流程');
    await livePanel.close();
    await sleep(600);
    const zombiePanel = await makeZombie('panel');
    check(zombiePanel.readyState === WebSocket.OPEN, 'H4 （前置）僵尸 panel 已连上');
    const since = out.length;
    let reaped = false;
    const t0 = Date.now();
    while (Date.now() - t0 < HB_MS * 8) {
      if (out.slice(since).includes('回收僵尸连接 [panel]')) { reaped = true; break; }
      await sleep(120);
    }
    check(reaped, 'H5 僵尸 panel 被服务端回收（服务端视角）');
    const panelClosed = await reviveThenCheckClosed(zombiePanel, 3000);
    check(panelClosed, 'H6 僵尸 panel 连接确实已断开',
      'readyState=' + zombiePanel.readyState);
    await sleep(1200);
    check(out.slice(since).includes('已全停'),
      'H7 回收后触发全停（音乐/朗读/B站连接一起断，不是静默踢连接）',
      out.slice(since).includes('已全停') ? 'stopAll 已执行' : '未见全停日志');
  } finally {
    try { execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) {}
    await sleep(600);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('\n' + '='.repeat(84));
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
  if (FAIL) console.log('失败项: ' + fails.join('、'));
  console.log('='.repeat(84));
  process.exit(FAIL ? 1 : 0);
}

main().catch(e => {
  ng('测试异常中断', e.message);
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
  process.exit(1);
});
