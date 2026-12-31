/**
 * 叉掉面板 = 全停 · 连接身份（role）端到端测试（v6.3）
 * =================================================
 * 现象（少爷 2026-12-12 实测）：音乐播放中直接叉掉浏览器，音乐还在放，必须手点暂停。
 *
 * 根因（日志取证，不是猜）：
 *   `[2026/12/12 03:18:02] 浏览器断开（仍有其它标签页连着，保持运行）` 连续出现 4 次，
 *   而 netstat 查到 3000 端口上挂着 `obs-browser-page` —— **OBS 的浏览器源**也连了 ws。
 *   服务端把「OBS 小窗」和「面板」当成同一类连接，于是 otherLive 恒为 true，
 *   叉掉面板永远走不到 stopAll → 音乐不停、B站连接不断、服务也不退。
 *
 * 修法：连接带身份（URL 参数 role=panel|display），只有 panel 才算"还有人盯着"。
 *
 * ★这个测试必须真的开两条 ws★ 因为被测的正是"两个连接并存时怎么判定"，
 *   单测函数（比如只测 role 解析）测不到判定逻辑，而判定逻辑才是 bug 所在。
 * ★隔离★ DM_SAVE_DIR 指临时目录、PORT 另开一个，不动少爷正在跑的 3000 服务。
 */
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(ROOT, 'save', 'tmp', '_test-disconnect-role');
const TEST_SAVE = path.join(TMP, 'save');
const PORT_FILE = path.join(TEST_SAVE, 'port.txt');
const TEST_PORT = 3917;   // 避开默认 3000（少爷的服务可能正在跑）

let PASS = 0, FAIL = 0, SKIP = 0;
const fails = [], skips = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(52)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(52)} ${d || ''}`); };
const sk = (n, d) => { SKIP++; skips.push(n); console.log(`  SKIP  ${n.padEnd(52)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  console.log('='.repeat(86));
  console.log('叉掉面板=全停 · 连接身份 role 端到端测试（v6.3）');
  console.log('='.repeat(86));

  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TEST_SAVE, { recursive: true });
  // 引擎 sapi + 不念弹幕 + 音量 0：只验证连接判定，不产生真实出声、不连 Edge TTS
  fs.writeFileSync(path.join(TEST_SAVE, 'config.json'), JSON.stringify({
    engine: 'sapi', musicEnabled: false, volume: 0, readDanmaku: false, readEnter: false,
  }, null, 2));

  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { DM_DEBUG: '1', DM_SAVE_DIR: TEST_SAVE, PORT: String(TEST_PORT) }),
  });
  let out = '';
  srv.stdout.on('data', c => { out += c.toString(); });
  srv.stderr.on('data', c => { out += c.toString(); });

  let exited = false;
  srv.on('exit', () => { exited = true; });

  let port = 0;
  for (let i = 0; i < 150; i++) {
    await sleep(200);
    if (fs.existsSync(PORT_FILE)) {
      const t = fs.readFileSync(PORT_FILE, 'utf8').trim();
      if (/^\d+$/.test(t)) { port = parseInt(t, 10); break; }
    }
  }
  check(!!port, 'P0 测试服务已启动（独立端口，不干扰真实服务）', port ? '端口 ' + port : '没拿到端口');
  if (!port) {
    console.log(out.slice(-1500));
    try { execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) {}
    return;
  }

  // 连接工厂：带 role 参数（这正是修复的核心 —— 身份在 upgrade 阶段就带上）
  const connect = async (role) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?role=${role}`);
    await new Promise((res, rej) => {
      ws.on('open', res);
      ws.on('error', rej);
      setTimeout(() => rej(new Error(role + ' ws 超时')), 10000);
    });
    return ws;
  };
  // ★v6.3 补：不带 role 参数、靠 UA 识别的连接（模拟 OBS 里驻留的**旧版** danmaku.html）
  // 为什么要单测这条：OBS 的页面 JS 在内存里，服务重启不会让它重新加载 HTML，
  //   所以它可能永远不带 role 参数 —— 只测"带参数的正常路径"等于没测真实场景。
  const connectNoParam = async (ua) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { 'User-Agent': ua } });
    await new Promise((res, rej) => {
      ws.on('open', res);
      ws.on('error', rej);
      setTimeout(() => rej(new Error('无参连接超时')), 10000);
    });
    return ws;
  };
  const logHas = async (since, sub, timeout) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (out.slice(since).includes(sub)) return true;
      await sleep(120);
    }
    return false;
  };
  const closeWs = ws => new Promise(res => { try { ws.on('close', res); ws.close(); } catch (e) { res(); } });

  try {
    await sleep(1200);

    // ============ R 身份登记 ============
    console.log('\n[R] 连接身份登记（role 从 URL 解析）');
    let since = out.length;
    const wsPanel0 = await connect('panel');
    const regPanel = await logHas(since, '浏览器新连接 [panel]', 4000);
    check(regPanel, 'R1 panel 连接被识别为主控页', regPanel ? '[panel]' : '日志没出现 [panel]');

    since = out.length;
    const wsDisp0 = await connect('display');
    const regDisp = await logHas(since, '浏览器新连接 [display]', 4000);
    check(regDisp, 'R2 display 连接被识别为展示页（OBS 小窗/OBS 源）', regDisp ? '[display]' : '日志没出现 [display]');

    // ★R3/R4：不带 role 参数时靠 UA 兜底★ —— 这是真实 OBS 场景，必须测
    // 2026-12-12 实测：CEF 发 ws 请求**不带 Referer**（日志 ref=-），Referer 那条兜底会落空；
    // 而 OBS 里的页面 JS 在内存里，服务重启不会让它重新加载 HTML，所以它可能永远不带 role 参数。
    // OBS 的 UA 带 `OBS/<版本>`，普通浏览器不带 —— 这是最后一层可用的判据。
    since = out.length;
    const wsObsUa = await connectNoParam(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) OBS/29.1.3');
    const asDisplay = await logHas(since, '浏览器新连接 [display] via ua', 4000);
    check(asDisplay, 'R3 不带参数 + OBS UA → 判为 display（旧版小窗兜底）',
      asDisplay ? 'via ua' : '未被识别成 display');

    since = out.length;
    const wsPlain = await connectNoParam('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0');
    const asPanel = await logHas(since, '浏览器新连接 [panel] via default', 4000);
    check(asPanel, 'R4 不带参数 + 普通 UA → 保守判为 panel（不许误判成没人）',
      asPanel ? 'via default' : '未回落 panel');

    // 关闭顺序：先 display，最后 panel（关最后一个 panel 才会触发全停）
    await closeWs(wsDisp0);
    await closeWs(wsObsUa);
    await closeWs(wsPanel0);
    await closeWs(wsPlain);
    // 上面关掉最后一个 panel → 会触发全停 + 7 秒退出倒计时，立刻重连 panel 取消它
    await sleep(400);
    let wsKeeper = await connect('panel');
    await sleep(400);

    // ============ M 多面板保护：两个面板并存，关掉一个必须"保持运行" ============
    // 为什么必须补这一条（P1-2 补）：P1-2 把 close 里的 otherLive 扫描换成了 connections.anyPanel() 查询。
    // 若这条分支写坏（比如恒走 stopAll），A/B/C 全都看不出来 —— A 测的是"只剩 display 时该全停"，正好相反。
    // "还有别的面板连着 → 保持运行"是老行为，改动它必须端到端守一次。
    console.log('\n[M] 两个面板并存 → 关掉一个必须保持运行（多标签页保护）');
    const wsPanel2 = await connect('panel');
    await sleep(400);
    since = out.length;
    await closeWs(wsKeeper);              // 关掉旧 keeper，还剩 wsPanel2 一个面板
    await sleep(1500);
    const keptLog = out.slice(since).includes('仍有其它面板标签页连着');
    check(keptLog, 'M1 还有面板连着 → 走「仍有其它面板」分支（保持运行）',
      keptLog ? '日志命中' : '没出现保持运行日志');
    const wronglyStopped = out.slice(since).includes('已全停');
    check(!wronglyStopped, 'M2 不该触发全停（B站连接/音乐不能断）',
      wronglyStopped ? '误触发了 stopAll' : '未触发');
    // 清场：关掉最后一个面板 → 触发全停 + 7 秒倒计时，立刻重连 keeper 把倒计时取消掉
    await closeWs(wsPanel2);
    await sleep(300);
    wsKeeper = await connect('panel');
    await sleep(400);

    // ============ A 核心：panel + display 并存时，关掉 panel 必须全停 ============
    // 这一条就是少爷的 bug：OBS 小窗连着呢，关掉面板音乐却不走。
    console.log('\n[A] panel + display 并存 → 关掉 panel 必须全停（本次 bug 的核心）');
    const wsDisp = await connect('display');
    await sleep(300);
    since = out.length;
    await closeWs(wsKeeper);
    const allStopped = await logHas(since, '已全停', 6000);
    check(allStopped, 'A1 ★display 连着时关掉面板 → 仍然全停（音乐/朗读/B站连接）',
      allStopped ? 'stopAll 已执行' : '只看到「保持运行」= 修复没生效');
    const keptRunning = out.slice(since).includes('仍有其它面板标签页连着');
    check(!keptRunning, 'A2 不再出现「仍有其它标签页连着，保持运行」',
      keptRunning ? '日志仍在走 old 分支' : '未出现，判定已按 role 区分');

    // display 连接在服务端 7 秒退出前应该还活着（没被误杀）
    await sleep(500);
    const dispAlive = wsDisp.readyState === WebSocket.OPEN;
    check(dispAlive, 'A3 display 连接本身没被误杀（只是服务要退出了）', 'readyState=' + wsDisp.readyState);

    // ============ B 只开 display 时关掉它，也算"没人了" → 全停 ============
    // 注意：A 段已触发退出倒计时，这里先重连一个 panel 把倒计时取消掉，再单独测 B。
    console.log('\n[B] 只有 display 时关掉它 → 也算没人了 → 全停');
    const wsRevive = await connect('panel');
    await sleep(400);
    since = out.length;
    await closeWs(wsRevive);
    await closeWs(wsDisp);
    const stopped2 = await logHas(since, '已全停', 6000);
    check(stopped2, 'B1 最后一个连接断开 → 仍然全停', stopped2 ? 'stopAll 已执行' : '未见全停日志');

    // ============ C 7 秒后服务真的退出 + 音乐进程被带走 ============
    console.log('\n[C] 面板关闭超 7 秒 → 服务退出，且不留下孤儿进程');
    // 等够 7 秒倒计时 + dispose 的 200ms 余量
    const t0 = Date.now();
    while (Date.now() - t0 < 12000 && !exited) await sleep(300);
    check(exited, 'C1 服务在 7 秒后自动退出（释放端口）', exited ? '已退出' : '仍在运行');

    // ★这条盯的是「退出不许偷跑后台」铁律★ 音乐播放器是独立进程，
    //   修之前这里只 kill 了 TTS 的 player，music_player.py 会变孤儿继续出声。
    // 判据用**播放器自己打的退出日志**（格式见 music_player.py 的 _log('退出')），
    // 而不是只看"进程没了" —— 被硬杀也是没了，但那是兜底失败、不是正常收尾。
    const musicQuit = /\[music-player\]\s*\[music\]\s*退出/.test(out);
    check(musicQuit, 'C2 音乐播放器收到退出指令并自行退出（无孤儿进程残留）',
      musicQuit ? '有 [music-player] [music] 退出 日志'
        : (out.includes('[music-player]') ? '播放器起来了但没打退出日志（可能被硬杀/未收到 QUIT）' : '播放器根本没起来'));

    // 兜一层进程级验证：万一日志因缓冲丢了，进程还在就仍然是残留。
    // 用 PowerShell CIM 按父进程号查（Node 退出后 Windows 不会给子进程重新挂父，父 PID 保留）。
    let leftover = -1;
    try {
      const ps = `@(Get-CimInstance Win32_Process -Filter "ParentProcessId=${srv.pid}").Count`;
      const r = execSync(`powershell -NoProfile -NonInteractive -Command "${ps}"`, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
      const n = parseInt(String(r).trim(), 10);
      if (!isNaN(n)) leftover = n;
    } catch (e) { /* PowerShell 不可用 → 跳过这层 */ }
    if (leftover < 0) {
      sk('C3 退出后无子进程残留（进程级复核）', 'PowerShell 不可用，仅靠 C2 日志判定');
    } else {
      check(leftover === 0, 'C3 退出后无子进程残留（进程级复核）', '残留 ' + leftover + ' 个');
    }
  } finally {
    try { execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) {}
    await sleep(600);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('\n' + '='.repeat(86));
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL} / SKIP ${SKIP}`);
  if (FAIL) console.log('失败项: ' + fails.join('、'));
  console.log('='.repeat(86));
  process.exit(FAIL ? 1 : 0);
}

main().catch(e => {
  ng('测试异常中断', e.message);
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL} / SKIP ${SKIP}`);
  process.exit(1);
});
