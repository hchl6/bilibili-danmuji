/**
 * 弹幕点歌端到端测试（点歌机 P2）
 * =================================================
 * 和前一个纯逻辑测试的区别：
 *   test-music-command.js 测「指令怎么解析」，不需要服务；
 *   这个测「真实跑起来之后，一条弹幕能不能一路走通」——
 *   配置下发 → 事件进 handleEvent → 指令分支 → 队列变化 → 状态广播给面板。
 *
 * 弹幕只能从 B站 WS 进来，客户端伪造不了，所以走 server.js 的 DM_DEBUG 门控钩子
 * （{type:'debugEvent', ev:{…}}，生产环境不生效）。
 *
 * ★静音★：配置里 volume=0 / musicVolume=0，全程不出声，不会突然在音箱里念起来。
 */
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const TMPROOT = path.join(ROOT, 'save', 'tmp', '_test-cmd-e2e');
// ★配置隔离（v4.4）★ 通过 DM_SAVE_DIR 让被测服务把 config.json / port.txt / 歌库
// 全部写进临时目录。之前直接写项目 save/，测试为了不突然出声把 volume 设成 0，
// 结果静音配置落进了用户真实 config.json —— 少爷打开面板一点声音都没有，还以为是功能坏了。
const TEST_SAVE = path.join(TMPROOT, 'save');
const PORT_FILE = path.join(TEST_SAVE, 'port.txt');
const CFG_PATH = path.join(TEST_SAVE, 'config.json');
const LIB_PATH = path.join(TEST_SAVE, 'music-library.json');
const MUSIC_DIR = path.join(TMPROOT, 'music');

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(46)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(46)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 45 秒正弦 WAV：★必须比整个测试跑得久★
// 一开始只造 0.8 秒，结果第一首瞬间播完自动跳下一首 → 切歌时队列已空，
// 「切歌后当前曲变了」直接假失败。测试音频宁可长，别让自动推进抢戏。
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

(async () => {
  console.log('='.repeat(80));
  console.log('弹幕点歌端到端测试（点歌机 P2）');
  console.log('='.repeat(80));

  // 备份用户真实配置与歌库
  const cfgBackup = fs.existsSync(CFG_PATH) ? fs.readFileSync(CFG_PATH) : null;
  const libBackup = fs.existsSync(LIB_PATH) ? fs.readFileSync(LIB_PATH) : null;

  // 造临时歌库
  fs.rmSync(TMPROOT, { recursive: true, force: true });
  fs.mkdirSync(MUSIC_DIR, { recursive: true });
  const TITLES = ['测试曲一', '测试曲二', '测试曲三'];
  makeWav(path.join(MUSIC_DIR, '测试歌手 - 测试曲一.wav'), 45, 440);
  makeWav(path.join(MUSIC_DIR, '测试歌手 - 测试曲二.wav'), 45, 520);
  makeWav(path.join(MUSIC_DIR, '测试歌手 - 测试曲三.wav'), 45, 600);

  try { if (fs.existsSync(PORT_FILE)) fs.unlinkSync(PORT_FILE); } catch (e) {}

  // DM_DEBUG=1：debugEvent 钩子要求
  // DM_SAVE_DIR：把配置/端口/歌库写进临时目录，绝不碰用户真实 save/
  // DM_MUSIC_DIR：★v5.1 必须给★ 服务器现在锁定「程序目录/music」为歌库目录，
  //   不给这个变量它就会去扫少爷真实的 music/（几 GB、还会把路径写进临时歌库索引）。
  //   指到 TMPROOT/music，跟下面造的 3 首测试 WAV 同一个目录，启动时自动扫进去。
  try { fs.mkdirSync(TEST_SAVE, { recursive: true }); } catch (e) {}
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { DM_DEBUG: '1', DM_SAVE_DIR: TEST_SAVE, DM_MUSIC_DIR: MUSIC_DIR }),
  });
  // 起服前给 Python 进程拍快照：面板服务常驻的 player.py / music_player.py 不算本次残留
  // （v5.0 踩过：全局扫一遍会把他自己服务起的进程当成本测试漏杀 → J2 假失败）
  const pyBaseline = new Set(listPyPids());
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
  console.log('\n[A] 启动');
  check(!!port, 'A1 服务已启动', port ? '端口 ' + port : '没拿到端口');
  if (!port) {
    console.log('服务输出：\n', srvOut.slice(-1500));
    try { execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) {}
    process.exit(1);
  }
  await sleep(2600);   // 等 player / music 进程就绪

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
  // 服务端日志断言：从 since 开始往后找
  const logHas = async (since, sub, timeout = 6000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (srvOut.slice(since).includes(sub)) return true;
      await sleep(80);
    }
    return false;
  };

  send({ type: 'musicStatus' });
  const st0 = await waitPred(m => m.type === 'musicStatus', 8000);
  check(st0 && st0.status && st0.status.procAlive === true, 'A2 音乐播放进程存活',
    st0 ? `procAlive=${st0.status.procAlive}` : '无响应');
  // ★隔离断言★ 服务必须确认跑在临时目录里，否则静音配置会写进用户真实 save/config.json
  check(srvOut.includes('DM_SAVE_DIR 生效'), 'A3 测试隔离生效（写临时目录，不动真实配置）',
    srvOut.includes('DM_SAVE_DIR 生效') ? TEST_SAVE : '⚠ 没走临时目录！');
  // ★v5.1：歌库目录也要隔离★ 不然会去扫少爷真实的 music/（几 GB，还慢）
  check(srvOut.includes('DM_MUSIC_DIR 生效'), 'A3b 歌库目录隔离生效（不扫真实 music/）',
    srvOut.includes('DM_MUSIC_DIR 生效') ? MUSIC_DIR : '⚠ 没走隔离歌库目录！');
  // ★v5.1：启动自动扫描★ 上面造的 3 首 WAV 应该在启动时就被自动入库，不用手动点导入
  check(srvOut.includes('启动扫描歌库: 新增 3'), 'A3c 启动自动扫描锁定目录（新增 3 首）',
    (srvOut.match(/\[music\] 启动扫描歌库[^\n]*/) || ['未找到该日志'])[0]);

  // ============ B 配置下发 ============
  console.log('\n[B] 配置下发（开启点歌 + 全程静音）');
  inbox.length = 0;  // 连接时服务端会主动推一条初始 cfg，不清会取到旧值（假阴性）
  send({
    type: 'config',
    cfg: {
      musicEnabled: true, musicTtsOk: true, musicTtsFail: true,
      musicVolume: 0, volume: 0,          // ★静音★ 别在少爷音箱里突然念起来
      musicUserCooldown: 0, musicUserMax: 2, musicQueueMax: 10, musicTrackCooldown: 0,
      dedupWindowMs: 0,                   // 关掉防刷屏，免得重复文本被吞
    },
  });
  const cfgBack = await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicEnabled === true, 8000);
  check(!!cfgBack, 'B1 musicEnabled 已开启', cfgBack ? `userMax=${cfgBack.cfg.musicUserMax}` : '未收到回显');

  // ============ C 歌库 ============
  console.log('\n[C] 歌库导入');
  send({ type: 'musicClearLibrary' });
  await waitPred(m => m.type === 'musicStatus' && m.status && m.status.libraryCount === 0, 10000);
  inbox.length = 0;
  // v5.1：不再传 dir —— 服务端只认锁定的 music 目录（DM_MUSIC_DIR 指到 TMPROOT/music）。
  // 上面刚清空索引，所以这次重扫应该重新入库 3 首（added=3）。
  send({ type: 'musicImport' });
  const imp = await waitPred(m => m.type === 'musicResult' && m.action === 'import', 20000);
  check(imp && imp.added === 3, 'C1 导入 3 首测试曲', imp ? `added=${imp.added}` : '无响应');
  const stC = await waitPred(m => m.type === 'musicStatus' && m.status && m.status.libraryCount === 3, 6000);
  check(!!stC, 'C2 歌库计数同步到面板', stC ? `libraryCount=${stC.status.libraryCount}` : '未同步');

  // ---------- 注入一条弹幕 ----------
  async function danmaku(text, o = {}) {
    inbox.length = 0;
    const since = srvOut.length;
    send({
      type: 'debugEvent',
      ev: {
        type: 'danmaku', text,
        uid: o.uid === undefined ? 9001 : o.uid,
        uname: o.uname || '观众甲',
        isAdmin: !!o.isAdmin,
        hasMedal: false,
        sendtime: Date.now(),
      },
    });
    const ack = await waitPred(m => m.type === 'debugEventAck', 6000);
    return { since, ack };
  }

  // ============ D 点歌主链路 ============
  console.log('\n[D] 点歌主链路（弹幕 → 队列 → 面板状态）');
  const d = await danmaku('点歌 测试曲一');
  check(d.ack && d.ack.ok, 'D1 假弹幕已注入', d.ack ? d.ack.ev : '无 ack');
  const dLog = await logHas(d.since, '[music] 弹幕点歌:');
  check(dLog, 'D2 服务端日志确认点歌命中');
  const dSt = await waitPred(m => m.type === 'musicStatus' && m.status && m.status.current
    && /测试曲一/.test(m.status.current.title), 6000);
  check(!!dSt, 'D3 面板状态：正在放 测试曲一', dSt ? dSt.status.current.title : '未收到状态');
  const dEv = await waitPred(m => m.type === 'event' && m.ev && m.ev.type === 'danmaku', 4000);
  check(!!dEv, 'D4 事件已广播（事件日志能看见这条点歌）');
  // 「已进朗读管道」的确定性证据：pushSpeech 的调试日志。比等 speakEnd 靠谱得多
  // （speakEnd 要等 TTS 合成 + 播放完，还会被别的语音串进来，分不清是谁的）
  check(await logHas(d.since, '[pushSpeech] music'), 'D5 反馈已送进朗读管道');

  // ============ E 队列规则 ============
  console.log('\n[E] 队列规则');
  const e1 = await danmaku('点歌 测试曲二');   // 同一人：正在播那首算 1 个名额，userMax=2 → 还能排 1 首
  const e1St = await waitPred(m => m.type === 'musicStatus' && m.status && m.status.size === 1, 6000);
  check(!!e1St, 'E1 同一人可再排 1 首（userMax=2）', e1St ? `size=${e1St.status.size}` : '未入队');

  const e2 = await danmaku('点歌 测试曲三');   // 第三个 → 应被拒（正在播 1 + 排队 1 = 2）
  const e2Rej = await logHas(e2.since, '[music] 弹幕点歌被拒:');
  check(e2Rej, 'E2 超过 musicUserMax 被拒');
  const e2St = await waitPred(m => m.type === 'musicStatus', 4000);
  check(!e2St || !e2St.status || e2St.status.size <= 1, 'E3 被拒后队列没有继续涨',
    e2St ? `size=${e2St.status.size}` : '无状态推送');

  const e4 = await danmaku('点歌 完全不存在的歌啊啊');
  const e4Miss = await logHas(e4.since, '[music] 弹幕点歌未命中');
  check(e4Miss, 'E4 搜不到给出未命中（不静默）');

  // ============ F 权限分级 ============
  console.log('\n[F] 权限分级');
  const curBefore = svcCurrent(inbox) || '测试曲一';
  const f1 = await danmaku('切歌', { uid: 9101, uname: '普通观众' });
  await sleep(700);
  // 注意断言要带「→」：拒绝日志「弹幕切歌被拒」也含「弹幕切歌」四个字，
  // 不带箭头的话这个断言永远失败（踩过）
  const f1NoLog = !srvOut.slice(f1.since).includes('[music] 弹幕切歌 →');
  check(f1NoLog, 'F1 观众切歌被拒（无执行日志）');
  check(await logHas(f1.since, '[pushSpeech] music'), 'F2 拒绝原因已生成语音反馈');

  const f3 = await danmaku('切歌', { uid: 9102, uname: '房管', isAdmin: true });
  const f3Log = await logHas(f3.since, '[music] 弹幕切歌');
  check(f3Log, 'F3 房管切歌生效（有执行日志）');
  const f3St = await waitPred(m => m.type === 'musicStatus' && m.status && m.status.current
    && /测试曲二/.test(m.status.current.title), 6000);
  check(!!f3St, 'F4 切歌后当前曲变成 测试曲二', f3St ? f3St.status.current.title : '未切换');

  // ★队列空时切歌不能停歌★（v5.0）：此刻队列已空，再切一次只应提示，当前曲目不能丢
  const f4b = await danmaku('切歌', { uid: 9102, uname: '房管', isAdmin: true });
  check(await logHas(f4b.since, '队列暂时没有歌曲'), 'F4b 队列空时切歌给出提示');
  await sleep(900);
  // ★关键断言★：danmaku() 开头会清空 inbox，所以「f4b 之后没有任何 current 为空的状态」
  // 才是正确结果 —— 新 skip() 队列空时直接 return null，压根不 emitStatus；
  // 旧 bug 会走 playNext() 把 current 清空并广播 current=null（面板歌曲卡就空白了）。
  const f4bNullSt = inbox.filter(m => m.type === 'musicStatus' && m.status && !m.status.current);
  check(f4bNullSt.length === 0, 'F4c 队列空时切歌没有广播 current=null（面板不会空白）',
    f4bNullSt.length ? '出现了 current 为空的状态推送' : '无空状态推送');
  // 注意：这里只判「正在放的 测试曲二」有没有被打断。
  // 上一步 f3 切歌时打断旧曲（测试曲一）的 STOPPED 事件会晚到约 1 秒，
  // 落在本窗口里属于正常噪声，不能算失败（v5.0 踩过）。
  const f4bHit = srvOut.slice(f4b.since).match(/\[music\] (?:被打断|播完)[^\r\n]*/);
  const f4bHurtCur = !!f4bHit && /测试曲二/.test(f4bHit[0]);
  check(!f4bHurtCur, 'F4d 队列空时切歌没有打断正在放的 测试曲二', f4bHit ? f4bHit[0] : '无');

  const f5 = await danmaku('清空队列', { uid: 9103, uname: '普通观众' });
  await sleep(700);
  check(!srvOut.slice(f5.since).includes('[music] 弹幕清空队列'), 'F5 观众清空被拒');

  // ============ G 取消自己的点歌 ============
  console.log('\n[G] 取消点歌');
  await danmaku('点歌 测试曲三', { uid: 9201, uname: '乙' });   // 起播或入队
  const g1 = await danmaku('取消点歌', { uid: 9201, uname: '乙' });
  const g1Log = await logHas(g1.since, '[music] 取消点歌');
  const g1Miss = srvOut.slice(g1.since).includes('你没有排队的歌');
  check(g1Log || g1Miss, 'G1 取消点歌走到执行分支', g1Log ? '有取消日志' : '提示「你没有排队的歌」');

  // ============ H 不许误伤普通弹幕 ============
  console.log('\n[H] 普通弹幕不被误吃');
  const h1 = await danmaku('点亮了主播', { uid: 9301, uname: '观众丙' });
  const h1Speak = await logHas(h1.since, '[danmaku] 通过过滤，进入朗读');
  const h1NoMusic = !srvOut.slice(h1.since).includes('[music] 弹幕点歌');
  check(h1NoMusic && h1Speak, 'H1 「点亮了主播」照常朗读、不当指令');

  const h2 = await danmaku('点歌台', { uid: 9302, uname: '观众丁' });
  await sleep(700);
  check(!srvOut.slice(h2.since).includes('弹幕点歌未命中'), 'H2 「点歌台」没被当成点歌');

  // ============ I 开关 ============
  console.log('\n[I] 开关生效');
  inbox.length = 0;
  send({ type: 'config', cfg: { musicEnabled: false } });
  await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicEnabled === false, 8000);
  const i1 = await danmaku('点歌 测试曲一', { uid: 9401, uname: '观众戊' });
  await sleep(800);
  const i1NoMusic = !srvOut.slice(i1.since).includes('[music] 弹幕点歌');
  const i1Speak = srvOut.slice(i1.since).includes('[danmaku] 通过过滤，进入朗读');
  check(i1NoMusic && i1Speak, 'I1 关掉点歌后指令失效、弹幕照常朗读');

  // v5.0 提示音拆两开关：先关「成功类」，失败类留开
  inbox.length = 0;
  send({ type: 'config', cfg: { musicEnabled: true, musicTtsOk: false, musicTtsFail: true } });
  await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicTtsOk === false, 8000);
  // ★先等前面那条语音彻底播完★：I1 里那条「点歌 测试曲一」被当普通弹幕朗读了，
  // 它的合成/播放尾巴会串进下面的观察窗口（上一版就栽在这，抓到别人的 speakEnd 假失败）
  await sleep(4500);
  inbox.length = 0;
  const i2 = await danmaku('点歌 测试曲一', { uid: 9402, uname: '观众己' });
  const i2Enq = await logHas(i2.since, '[music] 弹幕点歌:');            // 队列操作照做
  const i2Spoke = await logHas(i2.since, '[pushSpeech] music', 3000);   // 成功类提示音被跳过
  check(i2Enq, 'I2 关掉成功提示音后仍能点歌入队');
  check(!i2Spoke, 'I3 成功类关掉 → 不送朗读管道', i2Spoke ? '竟然进了 pushSpeech' : '已跳过');

  // 失败类没关 → 失败提示照样念（两个开关互不影响）
  const i4 = await danmaku('点歌 完全不存在的歌啊啊', { uid: 9403, uname: '观众庚' });
  check(await logHas(i4.since, '[music] 弹幕点歌未命中'), 'I4 失败仍照常记录日志');
  check(await logHas(i4.since, '[pushSpeech] music', 4000), 'I5 失败类还开着 → 失败原因照样念');

  // 反过来：成功类打开、失败类关掉
  inbox.length = 0;
  send({ type: 'config', cfg: { musicTtsOk: true, musicTtsFail: false } });
  await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicTtsFail === false, 8000);
  const i6 = await danmaku('点歌 完全不存在的歌啊啊', { uid: 9404, uname: '观众辛' });
  check(!await logHas(i6.since, '[pushSpeech] music', 3500), 'I6 关掉失败提示 → 失败原因不再念');

  // ============ K 暂停 / 继续 ============
  console.log('\n[K] 暂停与继续');
  inbox.length = 0;
  send({ type: 'config', cfg: { musicTtsOk: true, musicTtsFail: true } });
  await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicTtsFail === true, 8000);

  const k1 = await danmaku('暂停音乐', { uid: 9501, uname: '房管', isAdmin: true });
  const k1Ok = await logHas(k1.since, '[music] 弹幕暂停');
  check(k1Ok, 'K1 弹幕「暂停音乐」识别并执行', k1Ok ? '' : '现场：\n' + srvOut.slice(k1.since, k1.since + 600));
  const k1St = await waitPred(m => m.type === 'musicStatus' && m.status && m.status.paused === true, 6000);
  check(!!k1St, 'K2 状态广播 paused=true', k1St ? `paused=${k1St.status.paused}` : '未收到暂停状态');

  const k3 = await danmaku('播放音乐', { uid: 9501, uname: '房管', isAdmin: true });
  check(await logHas(k3.since, '[music] 弹幕继续播放'), 'K3 弹幕「播放音乐」识别并执行');
  const k3St = await waitPred(m => m.type === 'musicStatus' && m.status && m.status.paused === false, 6000);
  check(!!k3St, 'K4 恢复后 paused=false', k3St ? `paused=${k3St.status.paused}` : '未恢复');

  // ============ K2 首字漏筛 bug 回归（v4.3 曾因「停」「取」两个字让指令静默失效）============
  console.log('\n[K2] 首字漏筛回归');
  // v5.0 口令收口后「停止点歌」已不是清空口令，这里改用主口令「清空队列」
  const k5 = await danmaku('清空队列', { uid: 9502, uname: '房管2', isAdmin: true });
  const k5Log = await logHas(k5.since, '[music] 弹幕清空队列');
  const k5Read = srvOut.slice(k5.since).includes('[danmaku] 通过过滤，进入朗读');
  check(k5Log && !k5Read, 'K5 「清空队列」被当指令（不再当普通弹幕念）', k5Log ? '有清空日志' : '没识别成指令');

  // ★v5.0 反向断言：删掉的旧清空别名不能再被吃掉★
  // 旧名字被当指令的症状很隐蔽：观众打「清除队列」，弹幕不朗读，但日志里也没清空记录
  const k6 = await danmaku('清除队列', { uid: 9503, uname: '房管3', isAdmin: true });
  const k6AsCmd = srvOut.slice(k6.since).includes('[music] 弹幕清空队列');
  const k6Read = srvOut.slice(k6.since).includes('[danmaku] 通过过滤，进入朗读');
  check(!k6AsCmd && k6Read, 'K6 旧别名「清除队列」不再是指令（当普通弹幕朗读）',
    `当指令=${k6AsCmd} 被朗读=${k6Read}`);

  const k7a = await danmaku('点歌 测试曲三', { uid: 9504, uname: '乙2', isAdmin: true });
  const k7 = await danmaku('取消点歌', { uid: 9504, uname: '乙2', isAdmin: true });
  check(await logHas(k7.since, '[music] 取消点歌'), 'K7 「取消点歌」被识别（「取」字不再漏筛）');

  // ============ L 权限矩阵 ============
  console.log('\n[L] 权限矩阵（默认只勾房管）');
  inbox.length = 0;
  send({ type: 'musicStop' });           // 清干净，保证下面点歌有序
  await sleep(800);
  await danmaku('点歌 测试曲一', { uid: 9600, uname: '起播者', isAdmin: true });
  await danmaku('点歌 测试曲二', { uid: 9601, uname: '甲', isAdmin: true });
  await danmaku('点歌 测试曲三', { uid: 9602, uname: '乙', isAdmin: true });

  const l1 = await danmaku('清空队列', { uid: 9610, uname: '普通观众', isAdmin: false });
  await sleep(600);
  check(!srvOut.slice(l1.since).includes('[music] 弹幕清空队列'), 'L1 普通观众清空被拒（默认只勾房管）');
  check(await logHas(l1.since, '[music] 弹幕清空被拒'), 'L2 拒绝有服务端日志可查');

  // 面板把「清空队列」的非粉丝也勾上 → 观众立刻能清
  inbox.length = 0;
  send({ type: 'config', cfg: { musicPermClear: { admin: true, fan: false, guest: true } } });
  await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicPermClear && m.cfg.musicPermClear.guest === true, 8000);
  const l3 = await danmaku('清空队列', { uid: 9611, uname: '普通观众2', isAdmin: false });
  check(await logHas(l3.since, '[music] 弹幕清空队列'), 'L3 勾上非粉丝后观众可以清空');
  const l3St = await waitPred(m => m.type === 'musicStatus' && m.status && m.status.size === 0, 6000);
  check(!!l3St, 'L4 清空后队列为空', l3St ? `size=${l3St.status.size}` : '未收到状态');

  const l5 = await danmaku('切歌', { uid: 9612, uname: '普通观众3', isAdmin: false });
  check(await logHas(l5.since, '[music] 弹幕切歌被拒'), 'L5 切歌仍只认房管（该项未勾非粉丝）');

  const l6 = await danmaku('暂停音乐', { uid: 9613, uname: '普通观众4', isAdmin: false });
  check(await logHas(l6.since, '[music] 弹幕暂停被拒'), 'L6 暂停仍只认房管');

  // ============ M 管理员点歌豁免 ============
  console.log('\n[M] 管理员点歌豁免');
  inbox.length = 0;
  send({ type: 'musicStop' });
  await sleep(800);
  send({ type: 'config', cfg: { musicUserCooldown: 120, musicUserMax: 1 } });
  await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicUserCooldown === 120, 8000);

  await danmaku('点歌 测试曲一', { uid: 9701, uname: '普通观众', isAdmin: false });
  const m2 = await danmaku('点歌 测试曲二', { uid: 9701, uname: '普通观众', isAdmin: false });
  check(await logHas(m2.since, '[music] 弹幕点歌被拒'), 'M1 普通观众第二首被冷却/上限拦');

  await danmaku('点歌 测试曲二', { uid: 9702, uname: '房管', isAdmin: true });
  const m4 = await danmaku('点歌 测试曲三', { uid: 9702, uname: '房管', isAdmin: true });
  const m4Log = await logHas(m4.since, '管理员豁免');
  check(m4Log, 'M2 房管豁免冷却+每人上限（日志标记管理员豁免）',
    m4Log ? '已豁免' : srvOut.slice(m4.since, m4.since + 400));

  // ============ N 音量口令 ============
  console.log('\n[N] 音量口令（每次 ±10%）');
  inbox.length = 0;
  send({ type: 'musicStop' });     // ★先停播★ 音量变化不会突然出声（这是少爷的音箱）
  await sleep(900);
  send({ type: 'config', cfg: { musicVolume: 40, musicPermVolume: { admin: true, fan: false, guest: false } } });
  const n1 = await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicVolume === 40, 8000);
  check(!!n1, 'N1 基线音量设为 40', n1 ? `vol=${n1.cfg.musicVolume}` : '未收到回显');

  // ★v5.0 口令收口★ 加减只剩「音乐大声点」「音乐小声点」（裸的 大声点/小声点 已删）
  const n2 = await danmaku('音乐大声点', { uid: 9801, uname: '房管A', isAdmin: true });
  // ★断言必须带「40% → 50%」★ 光判 '[music] 弹幕调音量' 会被 '[music] 弹幕调音量被拒' 匹配上（假阳性）
  check(await logHas(n2.since, '[music] 弹幕调音量 40% → 50%'), 'N2 房管「音乐大声点」执行了 40→50');
  const n3 = await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicVolume === 50, 8000);
  check(!!n3, 'N3 音量 40 → 50 并广播到面板', n3 ? `vol=${n3.cfg.musicVolume}` : '未收到 50 的回显');

  await danmaku('音乐小声点', { uid: 9802, uname: '房管B', isAdmin: true });
  const n4 = await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicVolume === 40, 8000);
  check(!!n4, 'N4 「音乐小声点」50 → 40', n4 ? `vol=${n4.cfg.musicVolume}` : '未收到 40 的回显');

  // 权限：普通观众默认被拒，且音量不动
  const n5 = await danmaku('音乐大声点', { uid: 9803, uname: '普通观众', isAdmin: false });
  check(await logHas(n5.since, '[music] 弹幕调音量被拒'), 'N5 普通观众调音量被拒（默认只勾房管）');
  check(!srvOut.slice(n5.since).includes('弹幕调音量 40% → 50%'), 'N6 被拒时音量没变');

  // 面板把「调音量」的非粉丝勾上 → 观众立刻能用
  inbox.length = 0;
  send({ type: 'config', cfg: { musicPermVolume: { admin: true, fan: false, guest: true } } });
  await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicPermVolume && m.cfg.musicPermVolume.guest === true, 8000);
  await danmaku('音乐大声点', { uid: 9804, uname: '普通观众2', isAdmin: false });
  const n7 = await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicVolume === 50, 8000);
  check(!!n7, 'N7 勾上非粉丝后观众可以调音量', n7 ? `vol=${n7.cfg.musicVolume}` : '未收到 50');

  // ---- 绝对值口令（v5.0）：音量60 → 直接设到 60 ----
  const n8 = await danmaku('音量60', { uid: 9805, uname: '普通观众3', isAdmin: false });
  const n8St = await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicVolume === 60, 8000);
  check(!!n8St, 'N8 「音量60」直接设到 60', n8St ? `vol=${n8St.cfg.musicVolume}` : '未收到 60');
  // 断言必须带完整结果片段：'弹幕调音量' 会被 '弹幕调音量被拒' 子串假匹配（踩过）
  check(await logHas(n8.since, '弹幕调音量 50% → 60%'), 'N9 绝对值口令日志带 50% → 60%');

  // ---- ★面板改音乐音量必须真的下发到播放器★（v5.0 修 oldMusicVolume 顺序 bug）----
  // 旧 bug：oldMusicVolume 在 Object.assign 之后取 → 新旧永远相等 → 只写 config.json，
  // 播放器毫不知情（症状：滑块动了、音乐音量纹丝不动，少爷实测报的就是这个）。
  const n10Since = srvOut.length;
  send({ type: 'config', cfg: { musicVolume: 35 } });
  await waitPred(m => m.type === 'cfg' && m.cfg && m.cfg.musicVolume === 35, 8000);
  check(await logHas(n10Since, '主音量 -> 35%'), 'N10 面板改音量已下发到播放器（主音量 -> 35%）');

  // ============ O 闪避与语速（v5.0）============
  // 少爷的需求：音乐播放中播报语音时，音乐压到"微微能听见"（4%），语音语速稍微加快。
  // ★为什么这里只测语速、不测闪避★：
  //   本测试全程 volume=0（怕在少爷音箱里突然念起来），而 server.js 对 vol<=0 是
  //   「跳过播放」——压根不走 playWavFile，也就不会发 DUCK。想在这里测闪避，
  //   就得把音量开到能听见，那测试会真的出声，不能接受。
  //   闪避的硬证据放在 test-music-service.js 的 F2b：真实播放器回显 `[music] DUCK -> 4%`。
  console.log('\n[O] 闪避与语速加快');
  // 先把音乐停掉，验证"没放音乐时不加速"
  inbox.length = 0;
  const o0 = await danmaku('清空队列', { uid: 9601, uname: '房管', isAdmin: true });
  await logHas(o0.since, '[music] 弹幕清空队列', 6000);
  await sleep(1200);
  // 下发配置（顺带重置服务端语速日志节流，保证下面窗口能抓到新日志）
  inbox.length = 0;
  send({ type: 'config', cfg: { musicEnabled: true } });
  await waitPred(m => m.type === 'cfg' && m.cfg, 8000);
  const o1 = await danmaku('点亮了主播', { uid: 9602, uname: '观众壬' });
  await sleep(1800);
  check(!srvOut.slice(o1.since).includes('语速加快'),
    'O1 音乐没在放 → 语速不加（证明不是无条件全局加速）',
    srvOut.slice(o1.since).includes('语速加快') ? '竟然加速了' : '符合预期');

  // 放一首 → 音乐开始播 → 之后的语音必须加速
  inbox.length = 0;
  await danmaku('点歌 测试曲一', { uid: 9603, uname: '房管', isAdmin: true });
  const o2Playing = await waitPred(m => m.type === 'musicStatus' && m.status && m.status.playing === true, 12000);
  check(!!o2Playing, 'O2 音乐已在播放（前置条件）', o2Playing ? `current=${o2Playing.status.current && o2Playing.status.current.title}` : '未开播');
  // 再点一首 → 触发提示音语音 → 合成时取语速 → 应打「语速加快 +15：0 → 15」
  // ★断言别写死 30→45★：30 是少爷存档里的语速，代码默认是 0。
  // 这里改为校验「加了 15」这个算术关系，不管基准是多少都对。
  const o3 = await danmaku('点歌 测试曲二', { uid: 9604, uname: '房管', isAdmin: true });
  // ★超时放宽到 20 秒★：这条提示音要排在 O1 那条普通弹幕的合成之后（同一个合成队列），
  // Edge TTS 一次网络抖动就能把 8 秒窗口撑爆 → 偶发假失败（实测栽过一次：单独重跑 64/64 全绿）。
  // 这里等的是"最终会不会出现"，不是"多快出现"，所以放宽不影响断言强度。
  await logHas(o3.since, '语速加快 +15：', 20000);
  const o3Line = (srvOut.slice(o3.since).match(/语速加快 \+15：(\d+) → (\d+)/) || []);
  check(o3Line.length === 3 && Number(o3Line[2]) === Number(o3Line[1]) + 15,
    'O3 音乐播放中 → 提示音语速加快 +15',
    o3Line.length === 3 ? `${o3Line[1]} → ${o3Line[2]}` : '(未见日志)');

  // ============ J 收尾 ============
  console.log('\n[J] 退出与残留');
  send({ type: 'musicStop' });
  await sleep(500);
  try { ws.close(); } catch (e) {}
  const exitInfo = await new Promise(res => {
    if (srv.exitCode !== null || srv.signalCode !== null) return res({ done: true, code: srv.exitCode, sig: srv.signalCode });
    let done = false;
    srv.once('exit', (code, sig) => { if (!done) { done = true; res({ done: true, code, sig }); } });
    try { srv.kill(); } catch (e) {}
    setTimeout(() => { if (!done) { done = true; res({ done: false }); } }, 10000);
  });
  check(exitInfo.done, 'J1 server 已退出', exitInfo.done ? `code=${exitInfo.code} signal=${exitInfo.sig}` : '10 秒未退出');
  await sleep(2500);

  // ★只认本次测试新增的 Python 进程★：面板服务常驻的 player.py / music_player.py 不算残留
  const leftPids = listPyPids().filter(p => !pyBaseline.has(p));
  check(leftPids.length === 0, 'J2 无残留 Python 进程（仅统计本次新增）', leftPids.length ? leftPids.join(',') : '无');

  // ============ 汇总 ============
  console.log('\n' + '='.repeat(80));
  console.log(`结果：${PASS} 通过 / ${FAIL} 失败 / 共 ${PASS + FAIL}`);
  if (fails.length) { console.log('\n失败项：'); fails.forEach(f => console.log('  ✗', f)); }
  else console.log('全部通过');
  console.log('='.repeat(80));

  // 恢复现场
  try {
    if (cfgBackup) fs.writeFileSync(CFG_PATH, cfgBackup);
    if (libBackup) fs.writeFileSync(LIB_PATH, libBackup);
    else if (fs.existsSync(LIB_PATH)) fs.unlinkSync(LIB_PATH);
  } catch (e) {}
  fs.rmSync(TMPROOT, { recursive: true, force: true });
  process.exit(FAIL ? 1 : 0);
})().catch(e => {
  console.error('测试异常：', e);
  try { execSync('powershell -NoProfile -Command "Get-Process python -ErrorAction SilentlyContinue | Stop-Process -Force"', { stdio: 'ignore' }); } catch (err) {}
  process.exit(2);
});

// 从最近一条 musicStatus 里读当前曲名（测试内部用）
function svcCurrent(inbox) {
  for (let i = inbox.length - 1; i >= 0; i--) {
    const m = inbox[i];
    if (m.type === 'musicStatus' && m.status && m.status.current) return m.status.current.title;
  }
  return '';
}

// 列出当前所有「播放器类」Python 进程 pid（player.py 弹幕朗读 + music_player.py 点歌）
// 给 J2 做基线：面板服务常驻的那几个不算本次测试的残留（v5.0 假失败根因）
function listPyPids() {
  try {
    const out = execSync(
      'powershell -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'python.exe\'\\" | Where-Object { $_.CommandLine -like \'*music_player.py*\' -or $_.CommandLine -like \'*player.py\' } | Select-Object -ExpandProperty ProcessId"',
      { encoding: 'utf8', timeout: 25000 }
    ).trim();
    return out ? out.split(/\s+/).filter(Boolean) : [];
  } catch (e) {
    return [];
  }
}
