/**
 * 音乐服务层测试（点歌机 P1）
 * 覆盖：歌库、连播推进、切歌、停止、闪避、进程存活
 */
const fs = require('fs');
const path = require('path');
const { MusicService } = require('../lib/music-service.js');
const { MusicLibrary } = require('../lib/music-library.js');

const ROOT = path.join(__dirname, '..');
const MUSIC_DIR = require('./_music-dir.js').MUSIC_DIR;   // ★v5.1 统一解析，别再硬编码★
const TMPDIR = path.join(ROOT, 'save', 'tmp', '_test-music');
// ★歌库隔离（v4.5）★ 原来直接拿用户真实 save/music-library.json 当测试库：
// 先备份→删掉→跑→再写回。但「写回」不在 finally 里，中途抛错就等于把少爷的歌单删了。
// 现在用一个临时 root，storePath 自动落到 save/tmp/_test-music-root/save/music-library.json。
const TEST_ROOT = path.join(ROOT, 'save', 'tmp', '_test-music-root');
const TEST_STORE = path.join(TEST_ROOT, 'save', 'music-library.json');

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(46)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(46)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 生成 3 秒正弦波 WAV（用于快速验证连播推进，不用等整首歌）
function makeWav(file, secs, freq) {
  const RATE = 48000, CH = 2, BITS = 16;
  const frames = Math.floor(RATE * secs);
  const dataLen = frames * CH * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(CH, 22);
  buf.writeUInt32LE(RATE, 24);
  buf.writeUInt32LE(RATE * CH * BITS / 8, 28);
  buf.writeUInt16LE(CH * BITS / 8, 32);
  buf.writeUInt16LE(BITS, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  let off = 44;
  for (let i = 0; i < frames; i++) {
    const v = Math.round(Math.sin(2 * Math.PI * freq * i / RATE) * 8000);
    buf.writeInt16LE(v, off); off += 2;
    buf.writeInt16LE(v, off); off += 2;
  }
  fs.writeFileSync(file, buf);
}

/**
 * 列出当前系统里所有 music_player.py 进程的 pid。
 * ★为什么要基线★：面板服务（server.js）自己也会常驻一个 music_player.py，
 * 全局扫一遍会把「别人的进程」算成本次测试的残留 → H2 假失败（v5.0 实测踩过，
 * 残留 pid 的父进程是那个跑着的 node 服务，不是测试漏杀）。
 * 所以测试开始前先拍一张 pid 快照，H2 只判「新增的」。
 */
function listPlayerPids() {
  const { execSync } = require('child_process');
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

(async () => {
  console.log('='.repeat(80));
  console.log('音乐服务层测试');
  console.log('='.repeat(80));

  // 备份原歌库（测试会覆盖）
  let backup = null;
  if (fs.existsSync(TEST_STORE)) backup = fs.readFileSync(TEST_STORE);
  try { if (fs.existsSync(TEST_STORE)) fs.unlinkSync(TEST_STORE); } catch (e) {}

  fs.mkdirSync(TMPDIR, { recursive: true });
  fs.mkdirSync(path.dirname(TEST_STORE), { recursive: true });
  makeWav(path.join(TMPDIR, 'A - 测试曲一.wav'), 3, 440);
  makeWav(path.join(TMPDIR, 'B - 测试曲二.wav'), 3, 523);
  makeWav(path.join(TMPDIR, 'C - 测试曲三.wav'), 3, 659);

  let cfg = { musicUserCooldown: 0, musicUserMax: 99, musicQueueMax: 20, musicTrackCooldown: 0, musicDuckLevel: 15 };
  const statusLog = [];
  // ★v5.0★ 收全部日志（含播放器 stderr 转发的 [music-player] 行），
  // 用来断言"闪避等级真的是 4%"——只看 duck() 返回 true 是不够的，
  // 那只能证明发了一条命令，证明不了发的是几。
  const logs = [];

  const svc = new MusicService({
    root: ROOT,
    storePath: TEST_STORE,       // 歌库落临时目录，root 保持真实（music_player.py 在那儿）
    log: (m, ...a) => {
      logs.push(m + ' ' + a.join(' '));
      if (/\[music\]/.test(m)) console.log('    ·', m, ...a);
    },
    pyEnv: () => Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
    findPython: () => path.join(ROOT, 'runtime', 'python', 'python.exe'),
    getCfg: () => cfg,
    onStatus: s => statusLog.push(s),
  });

  // ============ A 歌库（真实 21 首）============
  console.log('\n[A] 歌库导入（真实音乐）');
  if (!fs.existsSync(MUSIC_DIR)) {
    ng('A1 音乐目录存在', MUSIC_DIR);
  } else {
    const n = fs.readdirSync(MUSIC_DIR).filter(f => /\.(mp3|flac|wav|ogg)$/i.test(f)).length;
    const r = svc.importFolder(MUSIC_DIR);
    check(r.ok && r.added === n, 'A1 导入真实曲目', `added=${r.added}/${n}`);
    check(svc.list().length === n, 'A2 list 数量一致', `${svc.list().length}`);
    check(fs.existsSync(TEST_STORE), 'A3 歌库已落盘');
    const s1 = svc.search('光年', 5);
    check(s1.length > 0, 'A4 search 命中', s1[0] ? s1[0].title : '');
    const s2 = svc.search('周杰伦', 5);
    check(s2.length === 0, 'A5 search 无结果');
  }

  // ============ B 播放进程 ============
  console.log('\n[B] 播放进程');
  const pidBaseline = new Set(listPlayerPids());   // 起播前拍快照，供 H2 判定「本次新增」
  svc.start();
  await sleep(2200);
  check(svc.status().procAlive, 'B1 进程存活');

  // ============ C 连播推进 ============
  console.log('\n[C] 连播推进（3 首 3 秒）');
  // 换成测试曲目目录的歌库
  svc.lib.clear();
  svc.importFolder(TMPDIR);
  const tracks = svc.list();
  check(tracks.length === 3, 'C1 测试曲目导入', `${tracks.length} 首`);

  const e1 = svc.enqueue(tracks[0].id, { uid: 1, uname: '甲' });
  check(e1.ok, 'C2 点第一首');
  await sleep(900);
  check(svc.status().playing === true, 'C3 已开始播放');
  const cur = svc.status().current;
  check(cur && cur.title.includes('测试曲一'), 'C4 当前曲目正确', cur ? cur.title : 'null');

  svc.enqueue(tracks[1].id, { uid: 2, uname: '乙' });
  svc.enqueue(tracks[2].id, { uid: 3, uname: '丙' });
  check(svc.status().size === 2, 'C5 队列长度 2', `${svc.status().size}`);

  // 等连播：3 秒 + 缓冲，3 首约 10 秒
  await sleep(11000);
  const st = svc.status();
  check(st.size === 0, 'C6 队列全部播完', `size=${st.size}`);
  check(st.playing === false, 'C7 播完后 playing=false');

  const doneCount = statusLog.filter(s => s.current).length;
  check(statusLog.length > 3, 'C8 状态回调有推送', `${statusLog.length} 次`);

  // ============ D 切歌 ============
  console.log('\n[D] 切歌');
  statusLog.length = 0;
  const t2 = svc.list();
  svc.enqueue(t2[0].id, { uid: 10, uname: 'x' });
  svc.enqueue(t2[1].id, { uid: 11, uname: 'y' });
  await sleep(900);
  const before = svc.status().current;
  svc.skip();
  await sleep(900);
  const after = svc.status().current;
  check(before && after && before.title !== after.title, 'D1 切歌后当前曲目变化',
    `${before ? before.title : '-'} → ${after ? after.title : '-'}`);
  check(svc.status().size === 0, 'D2 切歌不重复消费队列', `size=${svc.status().size}`);

  // ★队列空时切歌不能把正在放的歌停掉★（v5.0 修的实测 bug：面板歌曲卡空白 + 之后暂停报"没有在放的歌"）
  const dSkipNull = svc.skip();
  await sleep(300);
  const d3 = svc.status();
  check(dSkipNull === null, 'D3 队列空时 skip 返回 null', `ret=${dSkipNull ? dSkipNull.track.title : 'null'}`);
  check(d3.playing === true && d3.current && d3.current.title === after.title,
    'D4 队列空时切歌不停当前曲（playing 保持、current 不丢）',
    `playing=${d3.playing} current=${d3.current ? d3.current.title : '空'}`);

  // ============ E 停止 ============
  console.log('\n[E] 停止');
  svc.enqueue(t2[0].id, { uid: 20, uname: 'z' });
  await sleep(600);
  const nCleared = svc.stop();
  await sleep(600);
  const e2 = svc.status();
  check(e2.playing === false && e2.current === null, 'E1 停止后空闲', `playing=${e2.playing} current=${e2.current}`);

  // ============ F 闪避 ============
  console.log('\n[F] 闪避');
  check(svc.duck() === false, 'F1 没播音乐时 duck 不发令');
  svc.enqueue(t2[0].id, { uid: 30, uname: 'w' });
  await sleep(700);
  check(svc.duck() === true, 'F2 播放中 duck 发令成功');
  // ★v5.0★ 断言实际下发的等级是 4%（"微微能听见"），不是旧的 15%。
  // 播放器的 _set_duck 会 stderr 回显 `[music] DUCK -> 4%`，服务转发成 [music-player] 行。
  await sleep(400);
  check(logs.some(l => l.includes('DUCK -> 4%')), 'F2b 闪避等级实际下发 4%（不是旧默认 15%）',
    logs.filter(l => l.includes('DUCK')).slice(-1)[0] || '(无 DUCK 日志)');
  check(svc.unduck(true) === true, 'F3 unduck 发令成功');
  await sleep(400);
  check(logs.some(l => l.includes('UNDUCK -> 恢复')), 'F3b unduck 真的传到播放器');

  // ★v5.0 回归锁：闪避中歌"自然播完"了，也必须能恢复★
  // 复现路径（真实且常见）：放着歌 → 弹幕触发闪避 → 这首歌正好播完、队列空了
  // → playing 变 false → 语音念完，server 调 musicUnduck()。
  // ★旧代码的 bug 就在 _onDone 里★：它第 178 行先 `this.playing = false`，
  // 第 184 行队列空时才调 `this.unduck(true)`；而旧 unduck 第一行是
  // `if (!this.playing) return false` —— 执行到那里时 playing 已经是 false，
  // 于是直接 return，UNDUCK 永远发不出去，播放器卡在 4% 到下一次走完完整闪避循环。
  // 所以这里的断言是「歌播完后日志里必须出现 UNDUCK」，旧代码必然红。
  const fLogsBefore = logs.length;
  svc.enqueue(t2[0].id, { uid: 31, uname: 'w2' });
  await sleep(700);
  const fDucked = svc.duck();
  let fWaited = 0;
  while (svc.status().playing && fWaited < 9000) { await sleep(300); fWaited += 300; }
  await sleep(500);
  const fAfterEnd = svc.status();
  const fNewLogs = logs.slice(fLogsBefore);
  check(fDucked === true && fAfterEnd.playing === false,
    'F4 前置：闪避后歌自然播完、playing 变 false', `ducked=${fDucked} playing=${fAfterEnd.playing}`);
  check(fNewLogs.some(l => l.includes('UNDUCK -> 恢复')),
    'F5 歌播完时自动恢复（旧代码因 playing 已为 false 而丢掉这条 UNDUCK）',
    fNewLogs.filter(l => /UNDUCK|DUCK/.test(l)).join(' | ') || '(无相关日志)');
  // 幂等：已经恢复过了，再调一次不应该重复下发（免得给播放器发无意义的 UNDUCK）
  check(svc.unduck(true) === false, 'F6 恢复后重复 unduck 不再下发（幂等）');
  await sleep(300);

  // ============ G 点歌规则透传 ============
  console.log('\n[G] 规则透传（改 cfg 是否生效）');
  cfg = Object.assign({}, cfg, { musicBlockTitles: ['测试曲一'] });
  const t3 = svc.list().find(t => t.title.includes('测试曲一'));
  const g1 = svc.enqueue(t3.id, { uid: 40, uname: 'v' });
  check(!g1.ok && /拉黑/.test(g1.reason), 'G1 cfg 黑名单生效', g1.reason);
  cfg = Object.assign({}, cfg, { musicBlockTitles: [] });

  const g2 = svc.enqueue('不存在的id', { uid: 41, uname: 'u' });
  check(!g2.ok && /没有这首/.test(g2.reason), 'G2 不存在的曲目被拒', g2.reason);

  // ============ I 播放进程崩溃后能自动恢复（v5.1）============
  // 旧 bug：proc 崩了只清 playing/proc，`queue.current` 留在原地 →
  //   enqueue 的起播条件 `!this.playing && !this.queue.current` 后半句永远为假
  //   → 崩溃之后新点的歌**只入队、永不起播**。
  // 症状特别能骗人：面板显示「正在播放：xxx」（那是残留的 current）、实际没声，
  // 观众那边还收到「点歌成功，第 N 位」→ 两边都以为是对方的问题。
  console.log('\n[I] 崩溃恢复（current 残留时仍能起播）');
  svc.stop();
  await sleep(500);
  check(svc.queue.current === null && svc.playing === false, 'I1 停止后 current 已清（基线）',
    `current=${svc.queue.current && svc.queue.current.track.title} playing=${svc.playing}`);

  // 人工还原"崩溃现场"：playing=false、进程没了，但 current 还留着 —— 旧代码崩溃后正是这个状态。
  // （不去真的 kill 子进程：那样只能测到 exit 回调，测不到"残留状态下的起播"这个真根因）
  const tA = svc.list()[0];
  svc.queue.current = { track: tA, uid: 1, uname: '残留', startedAt: Date.now() };
  svc.playing = false;
  svc.paused = true;                  // 顺带验证崩溃/起播会把 paused 一起清掉
  const tB = svc.list()[1];
  const i2 = svc.enqueue(tB.id, { uid: 2, uname: '观众B', bypass: true });
  check(i2.ok && svc.playing === true, 'I2 残留 current 时新点歌仍会起播（旧条件必红）',
    `playing=${svc.playing}`);
  check(!!svc.queue.current && svc.queue.current.track.id === tB.id, 'I3 current 已换成新曲目（残留被顶掉）',
    svc.queue.current ? svc.queue.current.track.title : 'null');
  check(svc.paused === false, 'I4 起播后 paused 已清（状态不会卡在"暂停"）');

  svc.stop();
  await sleep(400);

  // ============ H 退出 ============
  console.log('\n[H] 释放');
  svc.dispose();
  await sleep(2500);
  check(svc.proc === null, 'H1 进程引用已清空');
  // ★只认本次测试新增的播放进程★：面板服务常驻的那个 music_player.py 不算残留
  // （见 listPlayerPids 注释 —— v5.0 就是被它害得假失败）
  const leftPids = listPlayerPids().filter(p => !pidBaseline.has(p));
  check(leftPids.length === 0, 'H2 无残留播放进程（仅统计本次新增）', leftPids.length ? leftPids.join(',') : '无');

  // ============ 汇总 ============
  console.log('\n' + '='.repeat(80));
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
  if (fails.length) { console.log('\n失败项:'); fails.forEach(f => console.log('  ✗', f)); }
  else console.log('全部通过');
  console.log('='.repeat(80));

  // 清理并恢复原歌库
  try { fs.unlinkSync(TEST_STORE); } catch (e) {}
  if (backup) { try { fs.writeFileSync(TEST_STORE, backup); } catch (e) {} }
  try {
    for (const f of fs.readdirSync(TMPDIR)) fs.unlinkSync(path.join(TMPDIR, f));
    fs.rmdirSync(TMPDIR);
  } catch (e) {}
  try { fs.rmSync(TEST_ROOT, { recursive: true, force: true }); } catch (e) {}

  process.exit(FAIL ? 1 : 0);
})();
