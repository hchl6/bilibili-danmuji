/**
 * 在线点歌端到端测试（v5.2 · 在线音源 + B 站源）
 * =================================================
 * 真起服务、真联网、真下载真播放。测的是「接线有没有接对」：
 *   A/B 配置开关 → 音源脚本子进程拉起
 *   C   两路并发搜索（常规源 + B 站，条数必须按 limit 封顶）
 *   D   常规源点歌（给 result）→ 下载 → 入队 → 播放器当前曲目
 *   G   ★B 站源点歌（result 带 bvid）→ 落盘 .m4a → PyAV 读到真实时长 → 真起播
 *   E   运维（清缓存 / 重扫音源）
 *   H   ★B 站兜底（删光音源脚本模拟洛雪全废）→ 只给关键词也能点出来并播放
 *   F   退出后 lx-worker 零残留
 *
 * ★隔离★ DM_SAVE_DIR 指向临时目录，音源脚本复制过去，歌库/缓存/配置全在临时目录，
 * 绝不碰少爷真实的 save/（这是踩过三次污染事故后的铁律）。
 * ★无残留★ 先拍 lx-worker 进程 pid 基线，只判本次新增（少爷的面板服务可能常驻同类进程）。
 * ★音量★ musicVolume=1（极小声，能验证真的在播又不会突然炸响），TTS volume=0 全程静音。
 * ★G/H 段要先停播再点歌★ 前一首都还在放（4 分钟），不停的话新点的只会排队，验证不到起播。
 * ★日志窗口要看 outMark★ logWait 查的是全部日志，前一段的 play 日志会造成假通过，
 *   所以 G/H 段一律用 logWaitSince(mark, ...) 只看标记之后新增的部分。
 */
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const TMPROOT = path.join(ROOT, 'save', 'tmp', '_test-online-e2e');
const TEST_SAVE = path.join(TMPROOT, 'save');
const PORT_FILE = path.join(TEST_SAVE, 'port.txt');
const CFG_PATH = path.join(TEST_SAVE, 'config.json');
const MUSIC_DIR = path.join(TMPROOT, 'music');
const CACHE_DIR = path.join(TEST_SAVE, 'music-cache');
const SRC_REAL = path.join(ROOT, 'save', 'music-sources');
const SRC_TEST = path.join(TEST_SAVE, 'music-sources');

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(48)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(48)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** lx 音源脚本的子进程 pid（按命令行精确匹配，不会误伤别的 node） */
function listLxWorkerPids() {
  try {
    const out = execSync(
      'powershell -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'node.exe\'\\" | Where-Object { $_.CommandLine -like \'*lx-worker.js*\' } | Select-Object -ExpandProperty ProcessId"',
      { encoding: 'utf8', timeout: 30000 }
    ).trim();
    return out ? out.split(/\s+/).filter(Boolean) : [];
  } catch (e) { return []; }
}

(async () => {
  console.log('='.repeat(80));
  console.log('在线点歌端到端测试（v5.2）');
  console.log('='.repeat(80));

  fs.rmSync(TMPROOT, { recursive: true, force: true });
  fs.mkdirSync(MUSIC_DIR, { recursive: true });
  fs.mkdirSync(SRC_TEST, { recursive: true });

  // 复制音源脚本到隔离目录（真实目录只读，绝不往里写）
  let copied = 0;
  for (const n of fs.readdirSync(SRC_REAL)) {
    if (!/\.js$/i.test(n)) continue;
    fs.copyFileSync(path.join(SRC_REAL, n), path.join(SRC_TEST, n));
    copied++;
  }
  check(copied >= 1, 'A0 音源脚本已复制到隔离目录', `${copied} 个`);

  fs.writeFileSync(CFG_PATH, JSON.stringify({
    volume: 0,               // TTS 静音，测试不出声
    musicEnabled: true,
    musicVolume: 1,          // 极小声：能验证真的在播，又不至于炸响
    musicTtsOk: false,
    musicTtsFail: false,
    musicOnlineEnabled: true,   // ★被测开关★
    musicOnlineQuality: '320k',
    musicOnlineMaxTries: 3,
    musicUserCooldown: 0,
    musicQueueMax: 10,
  }, null, 2));

  const baseline = new Set(listLxWorkerPids());
  console.log('（起测前已存在的 lx-worker 进程: ' + (baseline.size ? Array.from(baseline).join(',') : '无') + '）');

  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { DM_DEBUG: '1', DM_SAVE_DIR: TEST_SAVE, DM_MUSIC_DIR: MUSIC_DIR }),
  });
  let srvOut = '';
  srv.stdout.on('data', c => { srvOut += c.toString(); });
  srv.stderr.on('data', c => { srvOut += c.toString(); });

  const killAll = () => {
    try { execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) { /* 忽略 */ }
  };

  let port = 0;
  for (let i = 0; i < 150; i++) {
    await sleep(200);
    if (fs.existsSync(PORT_FILE)) {
      const t = fs.readFileSync(PORT_FILE, 'utf8').trim();
      if (/^\d+$/.test(t)) { port = parseInt(t, 10); break; }
    }
  }
  console.log('\n[A] 启动');
  check(!!port, 'A1 服务已启动', port ? '端口 ' + port : '没拿到端口');
  if (!port) {
    console.log('服务输出：\n', srvOut.slice(-2000));
    killAll();
    process.exit(1);
  }
  check(srvOut.includes('DM_SAVE_DIR 生效'), 'A2 配置隔离生效（不动真实 save/）');

  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const inbox = [];
  await new Promise((res, rej) => {
    ws.on('open', res);
    ws.on('error', rej);
    setTimeout(() => rej(new Error('ws 连接超时')), 10000);
  });
  ws.on('message', raw => { try { inbox.push(JSON.parse(raw.toString())); } catch (e) { /* 忽略 */ } });
  const send = obj => ws.send(JSON.stringify(obj));
  const waitPred = async (pred, timeout = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return inbox.splice(i, 1)[0];
      await sleep(60);
    }
    return null;
  };
  // ★收件箱要先排空再问★ musicStatus 是服务端主动广播的，入队前那几条（current=null）
  // 会一直躺在 inbox 里，waitPred 抓到最旧那条就会以为"当前没在播"。这个坑很隐蔽：
  // 明明 D6 的"这首正在放"证明 current 有值，D5 却说不存在。
  const drain = type => {
    for (let i = inbox.length - 1; i >= 0; i--) if (inbox[i].type === type) inbox.splice(i, 1);
  };
  const logWait = async (sub, timeout = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (srvOut.includes(sub)) return true;
      await sleep(150);
    }
    return false;
  };
  // logWait 查的是全部日志 —— G 段之前 D 段已经播过一首 mp3，起播日志早就有了，
  // 直接 logWait('play: backend=') 会立刻返回 true 造成假通过。必须只查标记之后新增的。
  const logWaitSince = async (mark, sub, timeout = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (srvOut.slice(mark).includes(sub)) return true;
      await sleep(150);
    }
    return false;
  };

  // ============ B 音源就绪（v5.4：洛雪暂存，只剩 B 站）============
  console.log('\n[B] 音源就绪');
  const booted = await logWait('洛雪方案已暂存', 30000);
  check(booted, 'B1 洛雪方案暂存日志已打出', booted ? '' : srvOut.split('\n').filter(l => l.includes('[online]')).slice(-5).join(' | '));
  // B2「权限隔离」是洛雪宿主启动时打的日志，v5.4 暂存后不会再出现 —— 这条断言随脚本一起退休
  check(await logWait('B 站源就绪', 15000), 'B2 B 站源就绪日志已打出');
  send({ type: 'musicOnlineStatus' });
  const os1 = await waitPred(m => m.type === 'musicOnlineStatus', 8000);
  check(os1 && os1.status && os1.status.enabled === true, 'B3 在线音源状态=已开启');
  // ★v5.4 语义反转★ 原来断言"至少 1 个音源脚本就绪"，现在洛雪暂存了，
  // 正确的期望是 **sources 为空**（不启动那 3 个子进程），且 B 站源可用。
  check(os1 && Array.isArray(os1.status.sources) && os1.status.sources.length === 0,
    'B4 洛雪暂存 → 音源脚本列表为空（不再拉起子进程）',
    os1 && os1.status.sources ? os1.status.sources.map(s => s.id + ':' + s.status).join(',') || '(空)' : '');
  check(!!(os1 && os1.status && os1.status.bili && os1.status.bili.ok),
    'B5 B 站源可用（唯一在线源）', os1 && os1.status.bili ? JSON.stringify(os1.status.bili) : '');

  // ============ C 在线搜索 ============
  console.log('\n[C] 在线搜索');
  send({ type: 'musicOnlineSearch', kw: '晴天 周杰伦', limit: 8 });
  const sres = await waitPred(m => m.type === 'musicResult' && m.action === 'onlineSearch', 30000);
  check(!!sres && sres.ok, 'C1 搜索有结果', sres ? `${sres.results.length} 条` : '超时');
  const list = (sres && sres.results) || [];
  check(list.length > 0, 'C2 结果非空');
  // ★v5.4★ B 站结果的 `singer` 字段装的是 **UP 主名**（如「zyl2012_音乐无限」），
  // 不是「周杰伦」—— 只有酷我/酷狗那类源才给真歌手名。所以这里只校验歌名，
  // 校验歌手名会必然失败（洛雪在的时候是靠常规源那条命中的）。
  check(list.length > 0 && /晴天/.test(list[0].name),
    'C3 首条标题里是「晴天」', list.length ? `${list[0].name} / ${list[0].singer}` : '');
  // 取链所需字段：常规源靠 songmid/hash，B 站靠 bvid（2026-11-20 接入后新增）
  const lackField = list.filter(x => !x.source || !x.name
    || (x.source === 'bili' ? !x.bvid : !(x.songmid || x.hash)));
  check(lackField.length === 0, 'C4 每条都带齐取链所需字段',
    lackField.length ? '缺字段 ' + lackField.length + ' 条：' + JSON.stringify(lackField[0]).slice(0, 60) : '');
  // ★条数必须封顶★ 两路并发搜，B 站默认返 27 条，不截断会撑爆面板列表
  check(list.length <= 8, 'C4b 结果条数不超过请求的 limit', `limit=8 实得 ${list.length} 条`);
  const biliN = list.filter(x => x.source === 'bili').length;
  check(list.every(x => x.source !== 'bili' || x.bvid), 'C4c B 站结果都带 bvid', `B 站 ${biliN} 条`);

  // ============ D 在线点歌 ============
  console.log('\n[D] 在线点歌');
  if (!list.length) {
    ng('D 段依赖 C2，跳过');
  } else {
    const pick = list[0];
    send({
      type: 'musicOnlineEnqueue', uname: '测试点歌',
      result: {
        source: pick.source, songmid: pick.songmid, hash: pick.hash,
        // ★v5.4★ B 站结果必须带 bvid（洛雪在时首条是酷我的，走 songmid，这个字段漏了也蒙对）
        bvid: pick.bvid, cid: pick.cid,
        name: pick.name, singer: pick.singer, album: pick.album,
        duration: pick.duration, qualities: pick.qualities,
      },
    });
    const enq = await waitPred(m => m.type === 'musicResult' && m.action === 'onlineEnqueue', 90000);
    check(!!enq && enq.ok, 'D1 点歌成功入队', enq ? `${enq.track ? enq.track.title : ''} 用时 ${enq.totalMs}ms` : '超时');
    check(!!enq && enq.cached === false, 'D2 首次是联网下载的（cached=false）');
    check(await logWait('下载完成', 20000), 'D3 服务端日志里有下载完成记录');
    check(await logWait('入队成功', 5000), 'D4 服务端日志里有入队成功记录');

    drain('musicStatus');   // 扔掉入队前的旧广播，否则会读到 current=null 的老状态
    send({ type: 'musicStatus' });
    const st = await waitPred(m => m.type === 'musicStatus', 8000);
    const playing = st && st.status && st.status.current;    check(!!playing && /晴天/.test(playing.track ? playing.track.title : (playing.title || '')),
      'D5 播放器当前曲目就是点的那首', playing ? JSON.stringify(playing.track ? playing.track.title : playing.title) : '当前无曲目');

    // 第二次点同一首 → 必须命中缓存
    send({
      type: 'musicOnlineEnqueue', uname: '测试点歌2',
      result: { source: pick.source, songmid: pick.songmid, hash: pick.hash, name: pick.name, singer: pick.singer },
    });
    const enq2 = await waitPred(m => m.type === 'musicResult' && m.action === 'onlineEnqueue', 30000);
    check(!!enq2 && (enq2.cached === true || enq2.ok === false),
      'D6 再点同一首命中缓存（或按队列规则被拒，都不该重新下载）',
      enq2 ? `cached=${enq2.cached} ok=${enq2.ok} ${enq2.reason || ''}` : '超时');
  }

  // ============ G B 站源点歌（AAC 边播边解全链路） ============
  // ★为什么单列一段★ D 段测的是"只给关键词"那条路，而且点中的是常规源（酷我/酷狗）。
  // 面板上点【B 站那一条】走的是完全不同的分支：
  //   result 带 bvid → onlineMusic.resolveOne → BiliMusic.getUrl → 下载 m4s(ftyp 头)
  //   → sniffExt 认成 .m4a → musicService.enqueueByTrack → music_player.py 的 PyAV 解码
  // 这条链路以前一次都没端到端跑通过，是整个在线点歌最大的测试盲区。
  console.log('\n[G] B 站源点歌（AAC 全链路）');
  // ★v5.4★ 洛雪暂存后搜索结果全是 B 站条目，`list[0]` 很可能就是 biliPick 本身 ——
  // 那样 D 段刚把这手下完，G 段再点必中缓存（cached=true、缓存目录无新文件），G2/G3 必假失败。
  // 所以刻意挑一首**跟 D 段不是同一个视频**的，才能验到真实的"联网下载 + 落 m4a"。
  const dSegBvid = (list[0] && list[0].bvid) || '';
  const biliPick = list.find(x => x.source === 'bili' && x.bvid && x.bvid !== dSegBvid);
  if (!biliPick) {
    ng('G0 搜索结果里有 B 站条目（G 段前置）', '一条都没有，B 站源没开或没搜到');
  } else {
    ok('G0 搜索结果里有 B 站条目', `${biliPick.name.slice(0, 24)} [${biliPick.duration}s]`);

    // 先停掉 D 段那首并清空队列：不停的话 B 站这首只会在队列里排队，
    // 根本验证不到"它到底能不能播出声"
    send({ type: 'musicStop' });
    await sleep(1200);
    send({ type: 'musicClearQueue' });
    await sleep(500);
    drain('musicStatus');

    const beforeFiles = new Set(fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR) : []);
    const outMark = srvOut.length;   // 只看这之后新增的日志

    send({
      type: 'musicOnlineEnqueue', uname: '测试点歌B站',
      result: {
        source: 'bili', bvid: biliPick.bvid,
        name: biliPick.name, singer: biliPick.singer, duration: biliPick.duration,
      },
    });
    const enqB = await waitPred(m => m.type === 'musicResult' && m.action === 'onlineEnqueue', 120000);
    check(!!enqB && enqB.ok, 'G1 B 站点歌成功入队',
      enqB ? `${enqB.track ? enqB.track.title : ''} 用时 ${enqB.totalMs}ms from=${enqB.from || '?'}` : '超时');
    check(!!enqB && enqB.cached === false, 'G2 首次是联网下载（cached=false）');

    // ★落盘必须是 .m4a★ 证明 B 站给的 AAC 容器被 ftyp 嗅探认出来了。
    // 如果被硬编码成 .mp3，_open_stream 就进不了 PyAV 分支，必报 unsupported format。
    const afterFiles = fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR) : [];
    const newFiles = afterFiles.filter(n => !beforeFiles.has(n));
    const m4a = newFiles.filter(n => /\.m4a$/i.test(n));
    check(m4a.length >= 1, 'G3 落盘是 .m4a（AAC 容器嗅探正确）',
      newFiles.length ? newFiles.join(',') : '缓存目录没出现新文件');
    if (m4a.length) {
      const sz = fs.statSync(path.join(CACHE_DIR, m4a[0])).size;
      check(sz > 300 * 1024, 'G4 AAC 文件大小合理（>300KB）', (sz / 1024 / 1024).toFixed(2) + 'MB');
    }

    // 播放器真的起播 → 抓 music_player.py 经 stderr 转发的起播日志
    // 形如：[music-player] [music] play: backend=WASAPI rate=48000 ch=2 时长=269.5s xxx.m4a
    const started = await logWaitSince(outMark, 'play: backend=', 25000);
    check(started, 'G5 播放器真的起播（不是只入队哑火）',
      started ? '' : (srvOut.slice(outMark).match(/\[music-player\][^\n]*/g) || []).slice(-2).join(' | ').slice(0, 90));
    // 时长是铁证：读成 0.0s 说明 _duration 没走 PyAV 分支；读到了说明 AAC 真解开了
    const mDur = srvOut.slice(outMark).match(/时长=([\d.]+)s/);
    const dur = mDur ? parseFloat(mDur[1]) : 0;
    check(dur > 60, 'G6 PyAV 读到真实时长（不是 0.0s）',
      dur ? `${dur.toFixed(1)}s（搜索结果标 ${biliPick.duration}s）` : '读不到时长');

    await sleep(2500);
    const decErr = srvOut.slice(outMark).match(/(unsupported file format|DecodeError|ERR [^\n]{0,50})/i);
    check(!decErr, 'G7 解码 AAC 无报错', decErr ? decErr[0].slice(0, 70) : '已播 2.5 秒无解码错误');

    drain('musicStatus');
    send({ type: 'musicStatus' });
    const stB = await waitPred(m => m.type === 'musicStatus', 8000);
    const curB = stB && stB.status && stB.status.current;
    const curTitle = curB ? String(curB.track ? curB.track.title : (curB.title || '')) : '';
    check(!!curTitle && (curTitle === biliPick.name || curTitle.includes(biliPick.name.slice(0, 6))),
      'G8 播放器当前曲目就是 B 站那首', curTitle.slice(0, 38) || '当前无曲目');
  }

  // ============ E 运维操作 ============
  console.log('\n[E] 运维操作');
  send({ type: 'musicOnlineCleanCache' });
  const cl = await waitPred(m => m.type === 'musicResult' && m.action === 'onlineCleanCache', 15000);
  check(!!cl && cl.ok, 'E1 清缓存可用', cl ? `删 ${cl.removed} 留 ${cl.kept}` : '超时');

  send({ type: 'musicOnlineReload' });
  const rl = await waitPred(m => m.type === 'musicResult' && m.action === 'onlineReload', 30000);
  // v5.4：洛雪暂存后重扫必然是 0 个新增，只要接口不报错即可
  check(!!rl && rl.ok, 'E2 重扫接口可用（洛雪暂存，新增 0 个属正常）', rl ? `新增 ${(rl.added || []).length} 个` : '超时');

  // ============ H B 站点歌（唯一在线源） ============
  // ★v5.4 语义变了★ 洛雪暂存后 B 站不再是"兜底"，而是**唯一**在线源 ——
  // 它挂了等于在线点歌全挂，所以这段比以前更重要，必须验通。
  // 做法：清空隔离目录里的音源脚本（虽然已经不启动，顺手确认没有残留依赖）→ reload → 只给关键词点歌
  console.log('\n[H] B 站点歌（唯一在线源）');
  // 先拍 lx-worker 快照：H 段删脚本会让 worker 退出，F 段「运行中存在子进程」要用这个快照，
  // 否则 F1 会因为"刚被我们删掉"而假失败
  const duringPids = listLxWorkerPids().filter(p => !baseline.has(p));
  let scriptN = 0;
  try { scriptN = fs.readdirSync(SRC_TEST).filter(n => /\.js$/i.test(n)).length; } catch (e) { /* 忽略 */ }
  for (const n of fs.readdirSync(SRC_TEST)) {
    try { fs.unlinkSync(path.join(SRC_TEST, n)); } catch (e) { /* 忽略 */ }
  }
  check(scriptN >= 1, 'H1 已清空隔离目录里的音源脚本（确认暂存后不依赖脚本）', `删了 ${scriptN} 个`);
  const markH = srvOut.length;
  send({ type: 'musicOnlineReload' });
  await waitPred(m => m.type === 'musicResult' && m.action === 'onlineReload', 30000);
  await sleep(1500);

  // 换一首没缓存过的，别让 G 段的缓存把"重新取链"掩盖掉
  // ★必须先停掉 G 段那首★ 它还在放（4.5 分钟），不停的话 H 点的这首只会排队，
  // 验证不到"兜底拿到的歌真能播"（第一版漏了这步，H5 假失败）
  send({ type: 'musicStop' });
  await sleep(1200);
  send({ type: 'musicClearQueue' });
  await sleep(500);
  drain('musicStatus');

  send({ type: 'musicOnlineEnqueue', kw: '孤勇者 陈奕迅', uname: '兜底测试' });
  const enqH = await waitPred(m => m.type === 'musicResult' && m.action === 'onlineEnqueue', 120000);
  check(!!enqH && enqH.ok, 'H2 只给关键词也能用 B 站点歌成功（唯一在线源）',
    enqH ? `${enqH.track ? enqH.track.title : ''} ${enqH.totalMs}ms` : '超时');
  // v5.4：洛雪暂存后日志打的是「面板点歌走 B 站源」，不再是「回退 B 站源」
  check(await logWaitSince(markH, 'B 站源', 8000), 'H3 日志确认走了 B 站源',
    (srvOut.slice(markH).match(/\[online\][^\n]*B 站源[^\n]*/g) || ['(未见 B 站源日志行)'])[0].slice(0, 90));

  // 兜底拿到的也必须是能播的 AAC，不是"入队成功但播不出来"
  const afterH = fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR) : [];
  check(afterH.some(n => /\.m4a$/i.test(n)), 'H4 B 站点歌落盘的也是 AAC 容器');
  const startedH = await logWaitSince(markH, 'play: backend=', 25000);
  check(startedH, 'H5 B 站那首也真的起播了');

  // ============ I 配置广播脱敏 + 鉴权（安全 P0） ============
  // ★两个漏洞一起验★
  //   P1 旧代码三处直接发 state.cfg 全文 → 面板口令 / B站 cookie / Azure Key
  //      明文推给每一个连上来的设备（含局域网其它机器，F12 一看就有）
  //   P2 'config' 不在 PANEL_OP_TYPES → 局域网设备无需口令即可改配置，连口令都能改成空
  console.log('\n[I] 配置广播脱敏 + 鉴权');
  const SECRET_PWD = 'e2e-pwd-' + Date.now();
  drain('cfg');   // 先清掉连接时那条初始 cfg，只认注入之后广播的
  send({
    type: 'config',
    cfg: {
      musicOpPassword: SECRET_PWD,
      cookie: 'SESSDATA=e2e_fake_cookie',
      azureKey: 'e2e_fake_azure_key',
      blockWords: ['e2e屏蔽词'],
      musicUserCooldown: 7,
    },
  });
  const c1 = await waitPred(m => m.type === 'cfg', 10000);
  const nc = c1 && c1.cfg;
  check(!!nc, 'I1 收到了配置广播');
  check(!!nc && !('musicOpPassword' in nc), 'I2 广播不含面板口令（P1 核心）');
  check(!!nc && !('cookie' in nc), 'I3 广播不含 B站 cookie');
  check(!!nc && !('azureKey' in nc), 'I4 广播不含 Azure Key');
  // ★反向断言★ 脱敏不能砍过头：屏蔽词面板要靠广播回填，砍了列表就变空
  check(!!nc && nc.blockWords !== undefined, 'I5 屏蔽词仍在广播里（没砍错字段）',
    nc ? JSON.stringify(nc.blockWords).slice(0, 28) : '');
  check(!!nc && nc.musicUserCooldown === 7, 'I6 普通配置正常同步',
    nc ? String(nc.musicUserCooldown) : '');

  // 设了口令不能把主播自己关在门外：本机(127.0.0.1)必须仍免口令放行
  send({ type: 'musicOnlineCleanCache' });
  const clI = await waitPred(m => m.type === 'musicResult' && m.action === 'onlineCleanCache', 15000);
  check(!!clI && clI.ok === true && !clI.denied, 'I7 设口令后本机操作仍免口令放行',
    clI ? `ok=${clI.ok} denied=${!!clI.denied}` : '超时');

  // ============ J 观众弹幕点歌 → 在线回落（真正端到端） ============
  // ★为什么这段最有价值★ 前面测的都是「面板点歌」（主播手动点 result/keyword）。
  // 这段测的是观众发「点歌 xxx」——本地歌库没命中时自动去网上找。
  // 前提天然成立：隔离环境的 MUSIC_DIR 是空目录，任何歌本地都不可能有 → 必走回落。
  console.log('\n[J] 观众弹幕点歌 → 在线回落');
  // 先清场：H 段正在放的歌会触发队列判重（"这首正在放"），让 J 段点不动
  send({ type: 'musicStop' });
  await sleep(1200);
  send({ type: 'musicClearQueue' });
  await sleep(500);
  const markJ = srvOut.length;
  const beforeJ = new Set(fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR) : []);
  send({
    type: 'debugEvent',
    ev: {
      // 用 H 段没点过的歌，避开「已经在队列里/正在放」的判重
      type: 'danmaku', text: '点歌 稻香 周杰伦',
      uid: 7777, uname: '测试观众', isAdmin: false, hasMedal: false,
      sendtime: Date.now(),
    },
  });
  const ackJ = await waitPred(m => m.type === 'debugEventAck', 10000);
  check(!!ackJ, 'J1 弹幕事件已注入（DM_DEBUG 门控）', ackJ ? '' : '超时');
  check(await logWaitSince(markJ, '弹幕点歌本地未命中', 10000), 'J2 本地未命中 → 转在线搜索',
    (srvOut.slice(markJ).match(/\[music\][^\n]*未命中[^\n]*/g) || ['(未见日志)'])[0].slice(0, 80));
  const hitJ = await logWaitSince(markJ, '弹幕在线点歌:', 120000);
  check(hitJ, 'J3 在线找到并成功入队',
    (srvOut.slice(markJ).match(/\[music\] 弹幕在线点歌[^\n]*/g) || ['(未见日志)'])[0].slice(0, 95));
  const afterJ = fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR) : [];
  const newJ = afterJ.filter(n => !beforeJ.has(n));
  check(newJ.length >= 1, 'J4 缓存目录确实新增了音频文件', newJ.join(',') || '无新增');

  // J5 ★B 站优先（少爷 2026-11-27 定）★ 日志里的来源必须是 bili。
  // 只断言"点歌成功"不够 —— 洛雪成功也是成功，验不出顺序被改回去了。
  check(/（bili）/.test(srvOut.slice(markJ)), 'J5 回落走 B 站优先（日志来源 bili）',
    (srvOut.slice(markJ).match(/\[music\] 弹幕在线点歌[^\n]*/g) || ['(未见)'])[0].slice(0, 95));

  // J6 ★下载前预检（v5.2 优化）★ 同一观众紧接着再点一首冷门歌 →
  // 配额已满/冷却中，应该在**联网下载之前**就被拦下。
  // 断言方式：出现「预检被拒（未下载）」日志，且缓存文件数没增加。
  // 这条是 P1 唯一能被真实服务验证的地方（只有真服务才知道"下没下载"）。
  const beforeJ6 = new Set(fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR) : []);
  const markJ6 = srvOut.length;
  send({
    type: 'debugEvent',
    ev: {
      type: 'danmaku', text: '点歌 晴天 周杰伦',
      uid: 7777, uname: '测试观众', isAdmin: false, hasMedal: false,   // ★同一个 uid★ 才会命中冷却/每人上限
      sendtime: Date.now(),
    },
  });
  const preJ6 = await logWaitSince(markJ6, '预检被拒（未下载）', 15000);
  check(preJ6, 'J6 冷却内第二首在下载前被拦下（没白下整首歌）',
    (srvOut.slice(markJ6).match(/\[music\][^\n]*预检被拒[^\n]*/g) || ['(未见预检日志)'])[0].slice(0, 95));
  await sleep(1500);
  const afterJ6 = fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR) : [];
  const newJ6 = afterJ6.filter(n => !beforeJ6.has(n));
  check(newJ6.length === 0, 'J7 确实没下载任何新文件', newJ6.join(',') || '缓存无新增');

  // J8/J9 ★本地点歌开关（v5.3，少爷 2026-11-27 要求）★
  // 故意选「本地关 + 在线回落也关」这个组合：它**完全不联网**（不用等下载、不受网络波动影响），
  // 而日志能唯一区分两种状态 —— 这是空歌库环境下唯一干净的验法：
  //   本地开着 → 「弹幕点歌未命中」+ 说「没找到xx这歌」
  //   本地关着 → 「弹幕点歌无处可去：本地已关闭」+ 说「点歌暂时用不了」
  const markJ8 = srvOut.length;
  send({ type: 'config', cfg: { musicLocalEnabled: false, musicDmOnlineFallback: false } });
  await sleep(900);
  send({
    type: 'debugEvent',
    ev: {
      type: 'danmaku', text: '点歌 晴天',
      uid: 8888, uname: '关本地测试', isAdmin: false, hasMedal: false,
      sendtime: Date.now(),
    },
  });
  check(await logWaitSince(markJ8, '无处可去：本地已关闭', 10000),
    'J8 本地关 → 跳过本地搜索，直接判「无处可去」',
    (srvOut.slice(markJ8).match(/\[music\][^\n]*无处可去[^\n]*/g) || ['(未见日志)'])[0].slice(0, 95));
  check(!/弹幕点歌未命中/.test(srvOut.slice(markJ8)),
    'J9 确实没搜本地（没有「未命中」那条日志）');
  // 还原配置，别影响后续用例和落盘的 config.json
  send({ type: 'config', cfg: { musicLocalEnabled: true, musicDmOnlineFallback: true } });
  await sleep(600);

  // ============ F 关服务 ============
  console.log('\n[F] 退出清理');
  // ★v5.4 语义反转★ 原来要求"运行中必须有 lx-worker 子进程"，现在洛雪暂存了，
  // 正确的期望是 **全程一个都没有** —— 这正是暂存方案的收益之一（少 3 个常驻进程）。
  check(duringPids.length === 0, 'F1 洛雪暂存 → 全程没拉起 lx-worker 子进程',
    duringPids.length ? '不该有却存活: ' + duringPids.join(',') : '0 个');

  try { ws.close(); } catch (e) { /* 忽略 */ }
  killAll();
  await sleep(2500);
  const afterPids = listLxWorkerPids().filter(p => !baseline.has(p));
  check(afterPids.length === 0, 'F2 关掉服务后 lx-worker 全部退出（不许偷跑后台）',
    afterPids.length ? '仍存活: ' + afterPids.join(',') : `已退出 ${duringPids.length} 个`);

  fs.rmSync(TMPROOT, { recursive: true, force: true });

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
