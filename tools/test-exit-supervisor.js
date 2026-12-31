'use strict';

/**
 * 测试：P0-2 子进程统一回收（ProcessSupervisor + 三出口合一）
 *
 * 为什么要有这个测试：
 *   这是本项目第 N 次碰到"退出后还有进程在出声"。前几次修完都说"好了"，
 *   但每次修的都是**某一个出口**，另一个出口照旧漏项。
 *   所以这里的重点不是"能退出"，而是**三个出口都退出、且都不留孤儿**。
 *
 * 分段：
 *   A 单元：直接用真子进程测 ProcessSupervisor 的时序与幂等（可控、快、准）
 *   B 端到端：真起 server.js，连面板 → 关掉 → 7 秒自动退出 → CIM 按父 PID 复核残留
 *   C 平台事实：Windows 下 child.kill 的信号语义（把结论钉死，防止自我欺骗）
 *
 * 运行：runtime\node\node.exe tools\test-exit-supervisor.js
 */

const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const WebSocket = require('ws');
const { ProcessSupervisor, childAlive } = require('../lib/process-supervisor');

const ROOT = path.join(__dirname, '..');
let pass = 0;
let fail = 0;

function check(ok, name, detail) {
  if (ok) { pass++; console.log('  \u2713 ' + name + (detail ? '  [' + detail + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + name + '  [' + (detail || '断言失败') + ']'); }
}
function sk(name, why) { console.log('  - ' + name + '  (跳过: ' + why + ')'); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 听话型子进程：收到任意一行输入就自己体面退出（模拟 music_player.py 收到 __QUIT__）
const SCRIPT_OBEDIENT = [
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", d => { if (String(d).trim()) { process.exit(0); } });',
  'console.log("OBEDIENT_READY");',
].join('');

// 顽固型子进程：完全不理 stdin，只能被 kill（模拟卡在音频设备回调里的播放器）
const SCRIPT_STUBBORN = [
  'process.stdin.resume();',
  'setInterval(() => {}, 1000);',
  'console.log("STUBBORN_READY");',
].join('');

function spawnNode(script) {
  return spawn(process.execPath, ['-e', script], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/** 进程级残留复核：按父 PID 数子进程（Node 退出后 Windows 不会给孤儿重新挂父，父 PID 保留） */
function countLeftover(pid) {
  try {
    const ps = `@(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}").Count`;
    const r = execSync(`powershell -NoProfile -NonInteractive -Command "${ps}"`,
      { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const n = parseInt(String(r).trim(), 10);
    return isNaN(n) ? -1 : n;
  } catch (e) { return -1; }
}

async function main() {
  console.log('='.repeat(86));
  console.log('P0-2 测试：子进程统一回收（ProcessSupervisor）');
  console.log('='.repeat(86));

  // ==================== A 单元 ====================
  console.log('\n[A] ProcessSupervisor 时序 / 幂等 / 惰性取子进程');

  // A1 空 spec 必须拒 —— 否则会伪装成"已托管"，退出时什么都不做还以为清干净了
  {
    let threw = false;
    try { new ProcessSupervisor({ log: () => { } }).adopt('empty', {}); } catch (e) { threw = true; }
    check(threw, 'A1 空 spec 登记被拒（不许伪装成已托管）', threw ? '抛错' : '竟然接受了');
  }

  // A2 登记可见
  {
    const s = new ProcessSupervisor({ log: () => { } });
    const c = spawnNode(SCRIPT_OBEDIENT);
    s.adopt('t', { politeExit: () => { }, getChild: () => c });
    check(s.items.has('t'), 'A2 登记后进入清单', 'items=' + s.items.size);
    try { c.kill(); } catch (e) { }
  }

  // A3 听话的：自己退，绝不动刀。grace 故意放宽到 1500ms ——
  //    这样"没动刀"就不能用"杀得早"来解释，只能是它自己走的。
  {
    const s = new ProcessSupervisor({ log: () => { }, graceMs: 1500, exitMs: 400 });
    const c = spawnNode(SCRIPT_OBEDIENT);
    await sleep(250);
    s.adopt('obedient', {
      politeExit: () => { try { c.stdin.write('__QUIT__\n'); } catch (e) { } },
      getChild: () => c,
    });
    const t0 = Date.now();
    await s.disposeAll();
    const dur = Date.now() - t0;
    check(s.stats.kills === 0 && !childAlive(c),
      'A3 听话的子进程自己退，不动刀', 'kills=' + s.stats.kills + ' alive=' + childAlive(c));
    check(dur < 1500, 'A4 提前退出不必等满 graceMs（先到者赢）', dur + 'ms < 1500ms');
  }

  // A5 顽固的：grace 后强杀，进程必须真死
  {
    const s = new ProcessSupervisor({ log: () => { }, graceMs: 100, exitMs: 500 });
    const c = spawnNode(SCRIPT_STUBBORN);
    await sleep(250);
    s.adopt('stubborn', {
      politeExit: () => { try { c.stdin.write('quit\n'); } catch (e) { } },
      getChild: () => c,
    });
    await s.disposeAll();
    check(s.stats.kills === 1 && !childAlive(c),
      'A5 顽固不退 → grace 后强杀，进程真死',
      'kills=' + s.stats.kills + ' exitCode=' + c.exitCode + ' sig=' + c.signalCode);
  }

  // A6 幂等：重复 disposeAll 不许重复发指令（并发触发是真实场景：7 秒倒计时 + Ctrl+C 同时到）
  {
    const s = new ProcessSupervisor({ log: () => { }, graceMs: 100, exitMs: 400 });
    const c = spawnNode(SCRIPT_OBEDIENT);
    await sleep(250);
    s.adopt('idem', {
      politeExit: () => { try { c.stdin.write('x\n'); } catch (e) { } },
      getChild: () => c,
    });
    await Promise.all([s.disposeAll(), s.disposeAll()]);
    await s.disposeAll();
    check(s.stats.disposeAllCalls === 1 && s.stats.politeCalls === 1,
      'A6 disposeAll 幂等（并发调用只回收一次）',
      'calls=' + s.stats.disposeAllCalls + ' polite=' + s.stats.politeCalls);
  }

  // A7 getChild 惰性：登记时变量还是 null，之后才指向真进程（模拟 player / music proc 重启）
  {
    let cur = null;
    const s = new ProcessSupervisor({ log: () => { }, graceMs: 100, exitMs: 500 });
    const c = spawnNode(SCRIPT_STUBBORN);
    await sleep(250);
    s.adopt('lazy', {
      politeExit: () => { try { c.stdin.write('x\n'); } catch (e) { } },
      getChild: () => cur,     // 登记时 cur 还是 null
    });
    cur = c;                   // 登记之后才替换 —— 如果 supervisor 是按值抓 child，这里就会漏
    await s.disposeAll();
    check(!childAlive(c), 'A7 getChild 惰性取 → 登记后替换的进程照样被回收',
      'alive=' + childAlive(c));
  }

  // A8 空清单立即返回，不白等 grace
  {
    const t0 = Date.now();
    await new ProcessSupervisor({ log: () => { }, graceMs: 500 }).disposeAll();
    const dur = Date.now() - t0;
    check(dur < 100, 'A8 空清单立即返回（不白等 grace）', dur + 'ms');
  }

  // A9 礼数抛异常不许中断回收
  {
    const s = new ProcessSupervisor({ log: () => { }, graceMs: 100, exitMs: 500 });
    const c = spawnNode(SCRIPT_STUBBORN);
    await sleep(250);
    s.adopt('boom', {
      politeExit: () => { throw new Error('故意炸'); },
      getChild: () => c,
    });
    await s.disposeAll();
    check(!childAlive(c), 'A9 礼数抛异常不中断回收（照样强杀）', 'alive=' + childAlive(c));
  }

  // A10 多进程资源（在线音源 lxHost 的形态）：alive / forceKill 自定义分支
  {
    const procs = [spawnNode(SCRIPT_STUBBORN), spawnNode(SCRIPT_STUBBORN)];
    await sleep(250);
    const s = new ProcessSupervisor({ log: () => { }, graceMs: 100, exitMs: 600 });
    const killAll = () => { for (const p of procs) { try { if (childAlive(p)) p.kill(); } catch (e) { } } };
    s.adopt('multi', {
      getChild: () => procs.find(p => childAlive(p)) || null,
      politeExit: killAll,
      forceKill: killAll,
      alive: () => procs.some(p => childAlive(p)),
    });
    await s.disposeAll();
    check(procs.every(p => !childAlive(p)),
      'A10 多进程资源（在线音源形态）全部回收',
      'alive=' + procs.filter(p => childAlive(p)).length + '/' + procs.length);
  }

  // ==================== B 端到端 ====================
  console.log('\n[B] 真起 server.js：关面板 → 7 秒自动退出 → 残留复核');
  const PORT = 3921;
  const TMP = path.join(os.tmpdir(), 'dm-exit-' + Date.now());
  fs.mkdirSync(TMP, { recursive: true });
  let srv = null;
  try {
    let out = '';
    let exited = false;
    let exitCode = null;
    srv = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: Object.assign({}, process.env, { PORT: String(PORT), DM_SAVE_DIR: TMP }),
      windowsHide: true,
    });
    srv.stdout.on('data', d => { out += String(d); });
    srv.stderr.on('data', d => { out += String(d); });
    srv.on('exit', c => { exited = true; exitCode = c; });

    // 等服务起来
    const tStart = Date.now();
    while (Date.now() - tStart < 25000 && !exited && !/已启动/.test(out)) await sleep(250);
    const up = /已启动/.test(out);
    check(up, 'B1 服务正常启动（前置条件）', up ? '已启动' : '启动日志没出现');
    if (!up) throw new Error('服务没起来，B 段无法继续');

    // 起一个 panel 连接，再关掉 —— 这就是"叉掉浏览器页面"
    const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/?role=panel');
    await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('WS 连接超时')), 8000);
      ws.on('open', () => { clearTimeout(to); resolve(); });
      ws.on('error', e => { clearTimeout(to); reject(e); });
    });
    await sleep(800);   // 让服务端把 player 等资源起完
    ws.close();

    // 等 7 秒倒计时 + 回收时序 + 余量
    const t0 = Date.now();
    while (Date.now() - t0 < 16000 && !exited) await sleep(300);

    check(exited, 'B2 面板关闭超 7 秒 → 服务自动退出', exited ? 'code=' + exitCode : '仍在运行');

    // 走的是统一出口：日志必须有 [退出] 前缀（老代码是各自手写的散装日志，没有这个前缀）
    const viaExitAll = /\[退出\]\s*面板关闭超 7 秒未重连/.test(out);
    check(viaExitAll, 'B3 退出走了统一出口 exitAll（日志有 [退出] 前缀）',
      viaExitAll ? '命中' : (out.split('\n').filter(l => /退出/.test(l)).slice(-3).join(' | ') || '没有退出相关日志'));

    // ★这条盯的是"回收时又给拉起来"★
    // 正确行为：player 被 kill 时 exit 回调打「（正在退出，不再重启）」
    // 错误行为：打「5秒后重启」→ 说明闸门没生效，进程退出前可能又拉起一个新播放器
    const restarted = /播放进程退出 code=[^,]*, 5秒后重启/.test(out);
    check(!restarted, 'B4 回收期间不会重新拉起播放器（exit 回调被闸门拦住）',
      restarted ? '出现「5秒后重启」→ 闸门失效' : '未出现重启意图');

    // 进程级复核
    const leftover = countLeftover(srv.pid);
    if (leftover < 0) sk('B5 退出后无子进程残留（CIM 复核）', 'PowerShell 不可用');
    else check(leftover === 0, 'B5 退出后无子进程残留（CIM 按父 PID 复核）', '残留 ' + leftover + ' 个');
  } catch (e) {
    check(false, 'B 段执行异常', e.message);
  } finally {
    if (srv && srv.pid) { try { execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) { } }
    await sleep(600);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { }
  }

  // ==================== C 平台事实 ====================
  // 这一段的断言"故意"写成反的：它固化的是**平台局限**，不是我们的功能。
  // 目的：以后有人（包括我自己）想"发个 SIGINT 测一下退出"，先看到这里 ——
  // Windows 上 child.kill('SIGINT') 走的是 TerminateProcess，子进程的 SIGINT 处理器根本不会执行。
  // 所以用外部信号去验退出清理 = 假装测过。真要验，得在控制台里真按 Ctrl+C，或直接用 A/B 段。
  console.log('\n[C] 平台事实：Windows 下 child.kill 的信号语义');
  {
    const probe = spawn(process.execPath,
      ['-e', 'process.on("SIGINT", () => console.log("GOT_SIGINT")); setInterval(()=>{},1000);'],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let pout = '';
    probe.stdout.on('data', d => { pout += String(d); });
    await sleep(500);
    try { probe.kill('SIGINT'); } catch (e) { }
    await sleep(700);
    const died = !childAlive(probe);
    check(died, 'C1 child.kill(SIGINT) 能让进程消失（表现为硬杀）', died ? '已消失' : '还活着');
    check(!/GOT_SIGINT/.test(pout),
      'C2 [平台局限] 子进程的 SIGINT 处理器没被执行 → 外部信号验证退出清理不可靠',
      /GOT_SIGINT/.test(pout) ? '竟然收到了信号（平台行为变了，可改用信号实测）' : '未收到信号（符合预期）');
    try { if (childAlive(probe)) probe.kill(); } catch (e) { }
  }

  console.log('\n' + '='.repeat(86));
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
  console.log('='.repeat(86));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => {
  console.error('测试自身异常:', e);
  process.exit(1);
});
