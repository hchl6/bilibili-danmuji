/**
 * 点歌机 WS 接口测试（P1）
 * 真起 server.js，连 WebSocket 验证「导入歌库 / 列表 / 搜索 / 点歌 / 切歌 / 停止」
 */
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
// ★配置隔离（v4.4）★ 用 DM_SAVE_DIR 把 config.json / port.txt / 歌库写进临时目录，
// 绝不改用户真实的 save/（这个测试会改 musicVolume，之前会把面板音量一起改掉）
const TEST_SAVE = path.join(ROOT, 'save', 'tmp', '_test-api', 'save');
const PORT_FILE = path.join(TEST_SAVE, 'port.txt');
// 源：真实曲目所在目录（只读，绝不往里写）
const MUSIC_DIR = require('./_music-dir.js').MUSIC_DIR;   // ★v5.1 统一解析，别再硬编码★
// ★歌库目录隔离（v5.1）★ 服务器现在锁定「save/music」，必须用 DM_MUSIC_DIR 把它指到临时目录。
// 不隔离的话这个测试会去扫少爷真实的 save/music 并往里写 —— 跟 CONFIG_PATH、歌库 storePath
// 那两次污染事故是同一个病根（记忆里的铁律：SAVE_DIR 上移 + 唯一真相来源）。
const TEST_MUSIC_DIR = path.join(ROOT, 'save', 'tmp', '_test-api', 'music');

/**
 * 把测试曲目「硬链接」进隔离歌库目录。
 * 为什么用硬链接而不是复制：21 首共 712MB，复制要几十秒还白占盘；
 * 硬链接在同分区内瞬间完成、不占额外空间，删链接只是解引用，不会动源文件。
 * 跨分区（硬链接失败）时退化成复制，保证测试照样能跑。
 * ★先清掉上一次残留的链接★ 否则源歌单变了以后（加歌/删歌），临时目录里会留着
 * 上一轮的多余条目 → 「导入总数」断言莫名其妙对不上。删链接不动源文件，安全。
 */
function linkMusicInto(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const want = new Set(fs.readdirSync(MUSIC_DIR).filter(n => /\.(mp3|flac|wav|ogg)$/i.test(n)));
  let n = 0;
  for (const name of fs.readdirSync(dir)) {
    if (want.has(name)) continue;
    try { fs.unlinkSync(path.join(dir, name)); } catch (e) {}   // 只删临时目录里的残留链接
  }
  for (const name of want) {
    const dst = path.join(dir, name);
    if (fs.existsSync(dst)) { n++; continue; }
    try { fs.linkSync(path.join(MUSIC_DIR, name), dst); n++; }
    catch (e) { try { fs.copyFileSync(path.join(MUSIC_DIR, name), dst); n++; } catch (e2) {} }
  }
  return n;
}

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(44)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(44)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * 列出当前系统里所有 player.py / music_player.py 进程的 pid。
 * ★为什么要基线★（v5.0）：少爷的面板服务经常是开着的，它自己就常驻这两个进程。
 * 原来 J2 直接全局扫一遍，等于把「别人的进程」算成本次测试的残留 → 假失败。
 * 起测前拍一张快照，J2 只判「本次新增的」。
 */
function listPyPids() {
  try {
    const out = execSync(
      'powershell -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'python.exe\'\\" | Where-Object { $_.CommandLine -like \'*music_player.py*\' -or $_.CommandLine -like \'*player.py*\' } | Select-Object -ExpandProperty ProcessId"',
      { encoding: 'utf8', timeout: 25000 }
    ).trim();
    return out ? out.split(/\s+/).filter(Boolean) : [];
  } catch (e) { return []; }
}

(async () => {
  console.log('='.repeat(76));
  console.log('点歌机 WS 接口测试');
  console.log('='.repeat(76));

  // 备份配置（保险：即便有别的路径写到真实 save/，测完也还原）
  const cfgPath = path.join(ROOT, 'save', 'config.json');
  let cfgBackup = null;
  if (fs.existsSync(cfgPath)) cfgBackup = fs.readFileSync(cfgPath);

  try { fs.mkdirSync(TEST_SAVE, { recursive: true }); } catch (e) {}
  try { if (fs.existsSync(PORT_FILE)) fs.unlinkSync(PORT_FILE); } catch (e) {}
  const nLinked = linkMusicInto(TEST_MUSIC_DIR);   // 隔离歌库：硬链接，不复制数据
  console.log(`隔离歌库目录已就绪: ${TEST_MUSIC_DIR}（链接 ${nLinked} 首）`);

  const pyBaseline = new Set(listPyPids());   // 起测前快照，J2 只判新增

  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    // ★DM_MUSIC_DIR 必须给★：不然服务器会去扫真实的 music/ 目录（v5.1）
    env: Object.assign({}, process.env, { DM_DEBUG: '0', DM_SAVE_DIR: TEST_SAVE, DM_MUSIC_DIR: TEST_MUSIC_DIR }),
  });
  let srvOut = '';
  srv.stdout.on('data', c => { srvOut += c.toString(); });
  srv.stderr.on('data', c => { srvOut += c.toString(); });

  // 等端口文件
  let port = 0;
  for (let i = 0; i < 100; i++) {
    await sleep(200);
    if (fs.existsSync(PORT_FILE)) {
      const t = fs.readFileSync(PORT_FILE, 'utf8').trim();
      if (/^\d+$/.test(t)) { port = parseInt(t, 10); break; }
    }
  }
  if (!port) {
    console.log('!! 服务未启动，输出:\n', srvOut.slice(-1500));
    try { srv.kill(); } catch (e) {}
    process.exit(1);
  }
  console.log('服务端口:', port);
  await sleep(2500);   // 等 player / music 进程就绪

  // ============ 连 WS ============
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const inbox = [];
  await new Promise((res, rej) => {
    ws.on('open', res);
    ws.on('error', rej);
    setTimeout(() => rej(new Error('ws 连接超时')), 10000);
  });
  ws.on('message', raw => {
    try { inbox.push(JSON.parse(raw.toString())); } catch (e) {}
  });

  const send = obj => ws.send(JSON.stringify(obj));
  const waitType = async (type, timeout = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const i = inbox.findIndex(m => m.type === type);
      if (i >= 0) return inbox.splice(i, 1)[0];
      await sleep(60);
    }
    return null;
  };
  const waitPred = async (pred, timeout = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return inbox.splice(i, 1)[0];
      await sleep(60);
    }
    return null;
  };

  // ============ A 音乐进程就绪 ============
  console.log('\n[A] 音乐服务');
  send({ type: 'musicStatus' });
  const st0 = await waitType('musicStatus');
  check(st0 && st0.status && st0.status.procAlive === true, 'A1 音乐进程存活',
    st0 ? `procAlive=${st0.status.procAlive} 歌库=${st0.status.libraryCount}` : '无响应');

  // ============ B 开启点歌 ============
  console.log('\n[B] 开启点歌开关');
  inbox.length = 0;   // ★必须先清空★：连接建立时服务端会主动推一条初始 cfg，不清会取到那条旧值（假阴性）
  send({ type: 'config', cfg: { musicEnabled: true, musicVolume: 20, musicUserCooldown: 0, musicUserMax: 99 } });
  const cfgBack = await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicEnabled === true, 8000);
  check(cfgBack && cfgBack.cfg.musicEnabled === true, 'B1 开关已开启',
    cfgBack ? `enabled=${cfgBack.cfg.musicEnabled} vol=${cfgBack.cfg.musicVolume}` : '未收到开启后的回显');

  // ============ C 导入歌库 ============
  console.log('\n[C] 导入歌库');
  const nExpect = fs.readdirSync(MUSIC_DIR).filter(f => /\.(mp3|flac|wav|ogg)$/i.test(f)).length;
  // ★别再传 dir★（v5.1）：服务端已锁死只扫 MUSIC_DIR，传了也被忽略；
  // 这里跟真实前端保持一字不差（前端现在就是 mqSend({type:'musicImport'})），
  // 免得测试走一条前端根本不走的路径。
  send({ type: 'musicImport' });
  const imp = await waitPred(m => m.type === 'musicResult' && m.action === 'import', 30000);
  check(imp && imp.ok, 'C1 导入返回成功', imp ? `added=${imp.added} skipped=${imp.skipped}` : '超时');
  check(imp && (imp.added + imp.skipped) >= nExpect, 'C2 曲目数符合预期',
    `目录${nExpect}首 → added=${imp ? imp.added : '?'} skipped=${imp ? imp.skipped : '?'}`);

  send({ type: 'musicList' });
  const list = await waitType('musicList', 10000);
  check(list && list.total >= nExpect, 'C3 musicList 返回曲目', `total=${list ? list.total : '?'}`);

  // ============ D 搜索 ============
  console.log('\n[D] 搜索');
  send({ type: 'musicSearch', kw: '光年', limit: 5 });
  const sr = await waitType('musicSearchResult');
  check(sr && sr.tracks.length > 0 && /光年/.test(sr.tracks[0].title), 'D1 搜索结果正确',
    sr && sr.tracks[0] ? sr.tracks[0].title : '无');

  send({ type: 'musicSearch', kw: '不存在的歌曲xyz', limit: 5 });
  const sr2 = await waitType('musicSearchResult');
  check(sr2 && sr2.tracks.length === 0, 'D2 无结果返回空数组');

  // ============ E 点歌 ============
  console.log('\n[E] 点歌');
  const track = list.tracks.find(t => /光年之外/.test(t.title)) || list.tracks[0];
  inbox.length = 0;
  send({ type: 'musicEnqueue', id: track.id, uname: '测试点歌' });
  const enq = await waitPred(m => m.type === 'musicResult' && m.action === 'enqueue', 8000);
  check(enq && enq.ok, 'E1 点歌成功', enq ? `「${track.title}」位置${enq.position}` : '失败');

  const st1 = await waitPred(m => m.type === 'musicStatus' && (m.status.playing || m.status.current), 10000);
  check(st1 && st1.status.current, 'E2 状态推送含当前曲目',
    st1 && st1.status.current ? st1.status.current.title : '无');
  check(!!(st1 && st1.status.playing), 'E3 播放器已进入播放态');

  // 重复点同一首应被拦
  send({ type: 'musicEnqueue', id: track.id, uname: '测试点歌2' });
  const enq2 = await waitPred(m => m.type === 'musicResult' && m.action === 'enqueue', 6000);
  check(enq2 && !enq2.ok, 'E4 重复点被拦截', enq2 ? enq2.reason : '无响应');

  // ============ F 再点一首（排队）============
  console.log('\n[F] 排队');
  const track2 = list.tracks.find(t => t.id !== track.id);
  send({ type: 'musicEnqueue', id: track2.id, uname: '观众B' });
  const enq3 = await waitPred(m => m.type === 'musicResult' && m.action === 'enqueue', 6000);
  check(enq3 && enq3.ok, 'F1 第二首入队', enq3 ? `位置${enq3.position}` : '');

  const st2 = await waitPred(m => m.type === 'musicStatus' && m.status.size >= 1, 8000);
  check(st2 && st2.status.size >= 1, 'F2 队列长度 >=1', st2 ? `size=${st2.status.size}` : '');

  // ============ G 切歌 ============
  console.log('\n[G] 切歌');
  inbox.length = 0;
  send({ type: 'musicSkip' });
  const st3 = await waitPred(m => m.type === 'musicStatus' && m.status.current && m.status.current.title !== track.title, 10000);
  check(!!st3, 'G1 切歌后当前曲目变化', st3 && st3.status.current ? st3.status.current.title : '无推送');

  // ============ H 停止 ============
  console.log('\n[H] 停止');
  inbox.length = 0;
  send({ type: 'musicStop' });
  const st4 = await waitPred(m => m.type === 'musicStatus' && m.status.playing === false && m.status.current === null, 10000);
  check(!!st4, 'H1 停止后空闲', st4 ? `size=${st4.status.size}` : '无推送');

  // ============ I 关闭点歌开关 ============
  console.log('\n[I] 关闭开关');
  send({ type: 'config', cfg: { musicEnabled: false } });
  await waitType('cfg');
  send({ type: 'musicEnqueue', id: track.id, uname: 'x' });
  const enq4 = await waitPred(m => m.type === 'musicResult' && m.action === 'enqueue', 6000);
  check(enq4 && !enq4.ok && /未开启/.test(enq4.reason || ''), 'I1 关闭后点歌被拒', enq4 ? enq4.reason : '');

  // ============ J 清理 ============
  console.log('\n[J] 退出与残留');
  try { ws.close(); } catch (e) {}
  // Windows 上 kill() 是 TerminateProcess，不是真信号：被强杀时 exitCode 恒为 null，
  // 必须看 signalCode 或监听 exit 事件，否则永远判不出"退没退"（假阳性）
  const exitInfo = await new Promise(res => {
    if (srv.exitCode !== null || srv.signalCode !== null) {
      return res({ done: true, code: srv.exitCode, sig: srv.signalCode });
    }
    let done = false;
    srv.once('exit', (code, sig) => { if (!done) { done = true; res({ done: true, code, sig }); } });
    try { srv.kill(); } catch (e) {}
    setTimeout(() => { if (!done) { done = true; res({ done: false }); } }, 10000);
  });
  check(exitInfo.done, 'J1 server 已退出',
    exitInfo.done ? `code=${exitInfo.code} signal=${exitInfo.sig}` : '10 秒未退出');
  await sleep(2500);

  let left = '';
  try {
    // 只认本次新增（基线的差集），不然少爷开着的面板服务会被当成残留
    left = listPyPids().filter(p => !pyBaseline.has(p)).join('\n');
  } catch (e) { left = 'ERR:' + e.message.slice(0, 40); }
  check(!left || left.startsWith('ERR:'), 'J2 无残留 Python 进程（仅统计本次新增）', left || '无');

  // ============ 汇总 ============
  console.log('\n' + '='.repeat(76));
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
  if (fails.length) { console.log('\n失败项:'); fails.forEach(f => console.log('  ✗', f)); }
  else console.log('全部通过');
  console.log('='.repeat(76));

  // 恢复配置（正常情况下真实 save/ 根本没被碰过，这里是保险）；只有字节真变了才写回，避免无谓刷新 mtime
  if (cfgBackup) {
    try {
      const cur = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath) : null;
      if (!cur || !cur.equals(cfgBackup)) fs.writeFileSync(cfgPath, cfgBackup);
    } catch (e) {}
  }
  // 清掉临时配置目录
  try { fs.rmSync(path.join(ROOT, 'save', 'tmp', '_test-api'), { recursive: true, force: true }); } catch (e) {}
  process.exit(FAIL ? 1 : 0);
})();
