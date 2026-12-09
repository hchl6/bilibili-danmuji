// B 组防崩溃回归测试 B1：子进程 stdin 的 EPIPE 不再崩主进程（v5.6）。
// 手法：起真实播放进程 → 让它退出 → 立刻往 stdin 灌命令（复现"崩了还来一条 PURGE"）。
// 双向对照：
//   对照组：把 stdin 的 error 监听摘掉 → 必须真的冒出 uncaughtException（证明探针能测到）
//   修复组：保留监听 → 必须一条 uncaughtException 都没有
const path = require('path');
const { MusicService } = require('../lib/music-service.js');

const ROOT = path.join(__dirname, '..');
const TEST_STORE = path.join(ROOT, 'save', 'tmp', '_probe-b1-root', 'save', 'music-library.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));

let uncaught = [];
process.on('uncaughtException', e => {
  uncaught.push(e);
  console.log('    ! 捕获 uncaughtException:', e.code || e.name, e.message);
});

const cfg = { musicEnabled: true, musicVolume: 80, musicDuckLevel: 4 };

function makeSvc() {
  return new MusicService({
    root: ROOT,
    storePath: TEST_STORE,
    log: () => {},
    pyEnv: () => Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
    findPython: () => path.join(ROOT, 'runtime', 'python', 'python.exe'),
    getCfg: () => cfg,
    onStatus: () => {},
  });
}

async function startAndKill(svc, stripListener) {
  svc.start();
  // 等播放进程真起来
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    if (svc.alive && svc.proc) break;
  }
  if (!svc.proc) return { ok: false, why: '播放进程没起来' };

  const hasListener = svc.proc.stdin.listenerCount('error') > 0;
  if (stripListener) svc.proc.stdin.removeAllListeners('error');

  const pid = svc.proc.pid;
  // 让它「正常退出」而不是被外部杀掉：__QUIT__ 是播放器自己的退出指令。
  // 这样进程退出 → 管道断开，但 Exit 事件的回调还没跑完（this.proc 还在、writable 可能仍为 true），
  // 正是"崩了还来一条 PURGE"那个真实时序。用 SIGKILL 反而太干脆，writable 立刻变 false，_send 直接 return。
  try { svc.proc.stdin.write('__QUIT__\n'); } catch (e) { /* 忽略 */ }
  // 关键窗口：进程已死、exit 事件还没走完，this.proc 仍在 → write 会撞破管道
  for (let i = 0; i < 40; i++) {
    svc._send('PURGE');
    await sleep(8);
  }
  await sleep(600);
  return { ok: true, hasListener };
}

async function main() {
  let pass = 0, fail = 0;
  const ok = (n, c, d) => { if (c) { pass++; console.log('  PASS  ' + n + (d ? '   ' + d : '')); } else { fail++; console.log('  FAIL  ' + n + (d ? '   ' + d : '')); } };

  // ---------- 静态：spawn 后必须已经有 error 监听 ----------
  const svc1 = makeSvc();
  const r0 = await startAndKill(svc1, false);
  ok('B1-0 播放进程 stdin 已挂 error 监听', r0.ok && r0.hasListener, r0.why || 'listenerCount>0');
  svc1.dispose();
  await sleep(300);

  // ---------- 修复组：保留监听，EPIPE 必须被吞 ----------
  uncaught = [];
  const svc2 = makeSvc();
  const r1 = await startAndKill(svc2, false);
  await sleep(800);
  ok('B1-1 强杀后灌命令：没有 uncaughtException', uncaught.length === 0, '捕获 ' + uncaught.length + ' 次');
  svc2.dispose();

  // ---------- 对照组：摘掉监听，必须真的崩 ----------
  // ★为什么要循环★ "进程已死但 Node 还没感知"这个窗口只有几十毫秒，单轮不一定踩得到
  // （实测时中时不中）。踩到一次就足以证明：不挂 listener 时 EPIPE 真的会崩。
  uncaught = [];
  const MAX_ROUNDS = 3;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const svc = makeSvc();
    const r = await startAndKill(svc, true);
    await sleep(500);
    svc.dispose();
    await sleep(300);
    if (!r.ok) { console.log('    （第 ' + round + ' 轮播放进程没起来，跳过）'); continue; }
    if (uncaught.length > 0) { console.log('    （第 ' + round + ' 轮踩到了 EPIPE 窗口）'); break; }
  }
  ok('B1-2 对照：摘掉监听后能冒出 uncaughtException（证明这道兜底确实必要）', uncaught.length > 0, '捕获 ' + uncaught.length + ' 次 / 试了 ' + MAX_ROUNDS + ' 轮');

  await sleep(400);

  await sleep(400);
  console.log('\n结果: PASS ' + pass + ' / FAIL ' + fail);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('探针自身异常:', e); process.exit(2); });
