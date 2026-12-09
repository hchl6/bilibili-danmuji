/**
 * C1 回归测试：队列永不卡死（v5.6 C1）
 * =================================================
 * 修的两个点，分开验，都是确定性验证，不赌竞态窗口：
 *
 *   Part A（单元 · 打桩）：playNext() 遇到 _send 失败必须**全量回滚**
 *     —— 这是 C1 的核心。旧代码丢掉 _send 返回值，失败时歌已被 queue.next() 取出、
 *        playing 被置 true，于是 enqueue 的起播条件 `!playing && !current` 永不成立
 *        → 之后再点任何歌都只入队、永不起播，面板却还显示「正在播放」。
 *     打桩比等真实进程死亡靠谱：进程死亡的窗口只有几十毫秒，抓不稳。
 *
 *   Part B（端到端 · 真杀进程）：队列有积压时强杀 music_player.py，
 *     自动重启后必须**主动续播**队列里剩下的歌。
 *     旧代码 exit 清了 current + 5 秒后重启 start()，但**没有任何人再调 playNext**
 *     → 剩下的歌永远躺着，只有观众再点一首才连带触发，表现成「点歌时好时坏」。
 *
 * ★安全★ 杀进程只杀「起测试服务之后新增」的 music_player.py，绝不碰
 *   少爷正在跑的弹幕姬播放进程（所以起服前先拍基线快照）。
 * ★静音★ volume=0 / musicVolume=0，全程不出声。
 */
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const TMPROOT = path.join(ROOT, 'save', 'tmp', '_test-crash-c1');
const TEST_SAVE = path.join(TMPROOT, 'save');
const PORT_FILE = path.join(TEST_SAVE, 'port.txt');
const MUSIC_DIR = path.join(TMPROOT, 'music');

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(46)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(46)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 45 秒正弦 WAV：必须比整个测试跑得久，否则第一首瞬间播完自动推进会抢戏
function makeWav(file, secs, freq) {
  const RATE = 44100, CH = 2, BITS = 16;
  const frames = Math.floor(RATE * secs);
  const dataLen = frames * CH * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataLen, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(CH, 22); buf.writeUInt32LE(RATE, 24);
  buf.writeUInt32LE(RATE * CH * BITS / 8, 28); buf.writeUInt16LE(CH * BITS / 8, 32);
  buf.writeUInt16LE(BITS, 34); buf.write('data', 36); buf.writeUInt32LE(dataLen, 40);
  let off = 44;
  for (let i = 0; i < frames; i++) {
    const v = Math.round(Math.sin(2 * Math.PI * freq * i / RATE) * 6000);
    buf.writeInt16LE(v, off); off += 2;
    buf.writeInt16LE(v, off); off += 2;
  }
  fs.writeFileSync(file, buf);
}

/** 只列 music_player.py 的 PID（按命令行精确区分，绝不把 TTS 的 player.py 算进来） */
function listMusicPids() {
  try {
    const out = execSync(
      'powershell -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'python.exe\'\\" | Where-Object { $_.CommandLine -like \'*music_player.py*\' } | Select-Object -ExpandProperty ProcessId"',
      { encoding: 'utf8', timeout: 25000 }
    ).trim();
    return out ? out.split(/\s+/).filter(Boolean) : [];
  } catch (e) {
    return [];
  }
}

// ============================ Part A：单元打桩 ============================
function partA() {
  console.log('\n[A] 单元 · _send 失败必须全量回滚（确定性打桩）');
  const { MusicService } = require(path.join(ROOT, 'lib', 'music-service'));

  const store = path.join(TEST_SAVE, 'lib-unit.json');
  const logs = [];
  const svc = new MusicService({
    root: ROOT,
    storePath: store,
    log: (...a) => logs.push(a.join(' ')),
    getCfg: () => ({ musicUserMax: 99, musicUserCooldown: 0, musicTrackCooldown: 0, musicAllowSameSong: true }),
    findPython: () => 'python',
  });
  const fakeTrack = { id: 'unit:1', path: path.join(MUSIC_DIR, 'x.wav'), title: '打桩曲', artist: 'T' };
  svc.queue.items.push({ track: fakeTrack, by: 'u1', uname: '甲', at: Date.now() });

  // --- 失败路径 ---
  svc._send = () => false;
  const r = svc.playNext();

  check(r === null, 'A1 _send 失败时 playNext 返回 null', String(r));
  check(svc.playing === false, 'A2 playing 回滚为 false', 'playing=' + svc.playing);
  check(svc.queue.current === null, 'A3 queue.current 已清空', String(svc.queue.current));
  check(svc.queue.items.length === 1 && svc.queue.items[0].track.id === 'unit:1',
    'A4 曲目放回队首（进程恢复后还能接着播）',
    'len=' + svc.queue.items.length + ' id=' + (svc.queue.items[0] && svc.queue.items[0].track.id));
  check(svc.queue.lastPlay.has('unit:1') === false,
    'A5 单曲冷却时间戳已撤（没播就不该占冷却）',
    'lastPlay 有该 id=' + svc.queue.lastPlay.has('unit:1'));
  check(logs.some(l => l.includes('PLAY 写入失败')), 'A6 失败日志已记录',
    (logs.filter(l => l.includes('PLAY')).slice(-1)[0] || '无 PLAY 日志').slice(0, 60));

  // --- 关键回归：失败之后再也不许卡死 ---
  // 这才是 C1 真正要防的状态：如果 playing 卡在 true，之后点多少首歌都起不来
  svc._send = () => true;   // 进程"恢复"
  const r2 = svc.playNext();
  check(r2 !== null, 'A7 进程恢复后再点歌能正常起播（不永久卡死）', r2 ? r2.track.title : '仍然返回 null');
  check(svc.playing === true, 'A8 playing 已置 true', 'playing=' + svc.playing);
  check(svc.queue.current && svc.queue.current.track.id === 'unit:1',
    'A9 current 指向刚起播那首', svc.queue.current ? svc.queue.current.track.id : 'null');

  try { svc.dispose && svc.dispose(); } catch (e) {}
  try { fs.unlinkSync(store); } catch (e) {}
}

// ============================ Part B：端到端真杀进程 ============================
async function partB() {
  console.log('\n[B] 端到端 · 杀进程后自动续播队列积压');

  if (fs.existsSync(PORT_FILE)) { try { fs.unlinkSync(PORT_FILE); } catch (e) {} }
  // ★★基线必须在 spawn 之前拍★★
  // 踩过的坑：原来写在 spawn(server.js) 之后一行，看起来"紧挨着"很安全，其实 spawn
  // 是异步的 —— 而 listMusicPids() 走 PowerShell 要 1~2 秒，慢到 server.js 已经把
  // 自己的 music_player.py 拉起来了，于是「基线」把**测试自己起的进程**也拍了进去。
  // 之后 now - baseline 永远是空集 → B5 找不到进程 → 后续杀/续播断言连带全挂，
  // 表现成「时好时坏」（取决于 PowerShell 那次返回有多快）。
  const pyBaseline = new Set(listMusicPids());
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { DM_DEBUG: '1', DM_SAVE_DIR: TEST_SAVE, DM_MUSIC_DIR: MUSIC_DIR }),
  });
  let srvOut = '';
  srv.stdout.on('data', c => { srvOut += c.toString(); });
  srv.stderr.on('data', c => { srvOut += c.toString(); });

  let port = 0;
  for (let i = 0; i < 120; i++) {
    await sleep(200);
    if (fs.existsSync(PORT_FILE)) {
      const t = fs.readFileSync(PORT_FILE, 'utf8').trim();
      if (/^\d+$/.test(t)) { port = parseInt(t, 10); break; }
    }
  }
  check(!!port, 'B1 服务已启动', port ? '端口 ' + port : '没拿到端口');
  if (!port) {
    console.log('服务输出：\n', srvOut.slice(-1200));
    try { execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) {}
    return;
  }
  await sleep(2600);

  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const inbox = [];
  await new Promise((res, rej) => {
    ws.on('open', res);
    ws.on('error', rej);
    setTimeout(() => rej(new Error('ws 连接超时')), 10000);
  });
  ws.on('message', raw => { try { inbox.push(JSON.parse(raw.toString())); } catch (e) {} });
  const send = obj => ws.send(JSON.stringify(obj));
  const waitPred = async (pred, timeout = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return inbox.splice(i, 1)[0];
      await sleep(60);
    }
    return null;
  };
  const logHas = async (since, sub, timeout = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (srvOut.slice(since).includes(sub)) return true;
      await sleep(100);
    }
    return false;
  };

  check(srvOut.includes('DM_SAVE_DIR 生效'), 'B1b 测试隔离生效（不动真实配置）');
  inbox.length = 0;
  send({ type: 'musicStatus' });
  const st0 = await waitPred(m => m.type === 'musicStatus', 8000);
  check(!!(st0 && st0.status && st0.status.procAlive === true), 'B2 播放进程存活',
    st0 ? 'procAlive=' + st0.status.procAlive : '无响应');

  // 静音 + 放宽配额（要能排起 2 首积压）
  send({
    type: 'config',
    cfg: {
      musicEnabled: true, musicTtsOk: false, musicTtsFail: false,
      musicVolume: 0, volume: 0,
      musicUserCooldown: 0, musicUserMax: 9, musicQueueMax: 20, musicTrackCooldown: 0,
      dedupWindowMs: 0,
    },
  });
  await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicEnabled === true, 8000);
  await waitPred(m => m.type === 'musicStatus' && m.status && m.status.libraryCount === 3, 12000);

  async function danmaku(text, uid) {
    inbox.length = 0;
    const since = srvOut.length;
    send({
      type: 'debugEvent',
      ev: { type: 'danmaku', text, uid, uname: '观众' + uid, isAdmin: false, hasMedal: false, sendtime: Date.now() },
    });
    await waitPred(m => m.type === 'debugEventAck', 6000);
    return since;
  }

  // 点 3 首：第 1 首起播，后两首进队列积压
  await danmaku('点歌 测试曲一', 8001);
  const stA = await waitPred(m => m.type === 'musicStatus' && m.status && m.status.current
    && /测试曲一/.test(m.status.current.title), 10000);
  check(!!stA, 'B3 第 1 首已起播', stA ? stA.status.current.title : '未起播');

  await danmaku('点歌 测试曲二', 8002);
  await danmaku('点歌 测试曲三', 8003);
  const stQ = await waitPred(m => m.type === 'musicStatus' && m.status && m.status.size === 2, 10000);
  check(!!stQ, 'B4 后两首已积压在队列', stQ ? 'size=' + stQ.status.size : '未积压');

  // ---- 强杀播放进程（只杀本次新增的）----
  const now = listMusicPids();
  const mine = now.filter(p => !pyBaseline.has(p));
  check(mine.length >= 1, 'B5 找到本次测试的播放进程', 'PID=' + mine.join(',') + ' 基线=' + [...pyBaseline].join(','));
  const sinceKill = srvOut.length;
  for (const pid of mine) {
    try { execSync(`taskkill /PID ${pid} /F`, { stdio: 'ignore' }); } catch (e) {}
  }
  const exitLogged = await logHas(sinceKill, '播放进程退出 code=', 15000);
  check(exitLogged, 'B6 服务端已感知进程退出并排定重启',
    (srvOut.slice(sinceKill).match(/\[music\] 播放进程退出[^\n]*/) || ['未找到退出日志'])[0].slice(0, 70));

  // 退出瞬间必须立刻回到"没在播"（旧代码 current 残留会让面板一直骗人）
  const stDead = await waitPred(m => m.type === 'musicStatus' && m.status && m.status.current === null, 8000);
  check(!!stDead, 'B7 进程死亡瞬间 current 已清空（面板不再骗人）',
    stDead ? 'current=null procAlive=' + stDead.status.procAlive : '仍显示在播');

  // ---- 等 5 秒重启 + 800ms 驱动 → 必须主动续播 ----
  const resumeLogged = await logHas(sinceKill, '继续播放队列里剩余的', 25000);
  check(resumeLogged, 'B8 ★重启后主动续播队列积压（C1 核心修复）',
    (srvOut.slice(sinceKill).match(/\[music\] 进程就绪，继续播放队列里剩余的[^\n]*/) || ['未找到续播日志'])[0].slice(0, 60));

  const stResume = await waitPred(m => m.type === 'musicStatus' && m.status && m.status.current
    && /测试曲二/.test(m.status.current.title), 20000);
  check(!!stResume, 'B9 续播的是队列里的下一首（测试曲二）',
    stResume ? stResume.status.current.title : '没有续播下一首');
  check(await logHas(sinceKill, '音乐播放进程已就绪', 10000), 'B10 播放进程已重启就绪');

  // ---- 清理 ----
  try { ws.close(); } catch (e) {}
  try { execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) {}
  await sleep(1200);
  const leftover = listMusicPids().filter(p => !pyBaseline.has(p));
  check(leftover.length === 0, 'B11 无残留播放进程（后台不偷跑）',
    leftover.length ? '残留 PID=' + leftover.join(',') : '已全部退出');
  return srv;
}

(async () => {
  console.log('='.repeat(80));
  console.log('C1 回归测试 · 队列永不卡死（v5.6）');
  console.log('='.repeat(80));

  fs.rmSync(TMPROOT, { recursive: true, force: true });
  fs.mkdirSync(MUSIC_DIR, { recursive: true });
  fs.mkdirSync(TEST_SAVE, { recursive: true });
  makeWav(path.join(MUSIC_DIR, '测试歌手 - 测试曲一.wav'), 45, 440);
  makeWav(path.join(MUSIC_DIR, '测试歌手 - 测试曲二.wav'), 45, 520);
  makeWav(path.join(MUSIC_DIR, '测试歌手 - 测试曲三.wav'), 45, 600);

  let srvRef = null;
  try {
    partA();
    srvRef = await partB();
  } catch (e) {
    ng('测试异常中断', e.message);
    if (srvRef) { try { execSync(`taskkill /PID ${srvRef.pid} /T /F`, { stdio: 'ignore' }); } catch (err) {} }
  } finally {
    try { fs.rmSync(TMPROOT, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('\n' + '='.repeat(80));
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
  if (FAIL) console.log('失败项: ' + fails.join('、'));
  console.log('='.repeat(80));
  process.exit(FAIL ? 1 : 0);
})();
