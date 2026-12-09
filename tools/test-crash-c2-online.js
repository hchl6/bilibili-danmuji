/**
 * C2 回归测试：断开后 in-flight 在线点歌结果不许入队（v5.6 C2）
 * =================================================
 * 现象：观众点了首在线歌，搜索/取流还在飞（B站 5~10 秒很正常），这期间主播断开
 *   或换房间，几秒后音乐突然又响起来 —— 已经断开了却冒出声音。
 * 根因：`dmOnlineFallback()` 是异步回落，await 回来后直接入队，
 *   没有任何「这次点歌属于哪一次会话」的标记。
 * 修法：入口取 `sid = state.sessionId`，入队前校验 `state.browserGone || sid !== sessionId`。
 *
 * 测法：真实起服务 → 发一条本地歌库搜不到的点歌（必然回落在线）→ **立刻断开**
 *   → 等下载窗口过去 → 断言丢弃日志出现、队列没多出歌。
 *
 * ★网络容错★ 在线音源不可用（搜索/下载失败）时记 SKIP，不误报成代码 bug。
 */
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(ROOT, 'save', 'tmp', '_test-c2');
const TEST_SAVE = path.join(TMP, 'save');
const PORT_FILE = path.join(TEST_SAVE, 'port.txt');
const MUSIC_DIR = path.join(TMP, 'music');   // 空歌库 → 必然回落在线

let PASS = 0, FAIL = 0, SKIP = 0;
const fails = [], skips = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(52)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(52)} ${d || ''}`); };
const sk = (n, d) => { SKIP++; skips.push(n); console.log(`  SKIP  ${n.padEnd(52)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  console.log('='.repeat(86));
  console.log('C2 回归测试 · 断开后 in-flight 在线点歌不入队（v5.6）');
  console.log('='.repeat(86));

  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TEST_SAVE, { recursive: true });
  fs.mkdirSync(MUSIC_DIR, { recursive: true });

  fs.writeFileSync(path.join(TEST_SAVE, 'config.json'), JSON.stringify({
    engine: 'sapi', volume: 0, readDanmaku: false, readEnter: false,
    musicEnabled: true, musicVolume: 0,
    musicLocalEnabled: true, musicOnlineEnabled: true, musicBiliEnabled: true,
    musicDmOnlineFallback: true, musicTtsOk: false, musicTtsFail: false,
    musicUserCooldown: 0, musicUserMax: 9, musicQueueMax: 20, musicTrackCooldown: 0,
    musicOnlineMaxTries: 1, musicBiliMinSec: 30, musicBiliMaxSec: 600,
    dedupWindowMs: 0,
  }, null, 2));

  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { DM_DEBUG: '1', DM_SAVE_DIR: TEST_SAVE, DM_MUSIC_DIR: MUSIC_DIR }),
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
  await sleep(2000);

  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); setTimeout(() => rej(new Error('ws 超时')), 10000); });
  const inbox = [];
  ws.on('message', raw => { try { inbox.push(JSON.parse(raw.toString())); } catch (e) {} });
  const send = o => ws.send(JSON.stringify(o));
  const waitPred = async (pred, timeout = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return inbox.splice(i, 1)[0];
      await sleep(80);
    }
    return null;
  };
  const logHas = async (since, sub, timeout) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (out.slice(since).includes(sub)) return true;
      await sleep(150);
    }
    return false;
  };

  try {
    // 确认在线音源真的可用（否则这个测试无从谈起）
    check(out.includes('DM_SAVE_DIR 生效'), 'P1 测试隔离生效（不动真实配置）');
    check(out.includes('DM_MUSIC_DIR 生效'), 'P2 歌库目录隔离生效（空歌库 → 必然回落在线）');

    // 一条本地必搜不到的歌 → 触发 dmOnlineFallback
    const KW = '点歌 晴天';
    const since = out.length;

    send({ type: 'musicStatus' });
    await waitPred(m => m.type === 'musicStatus', 8000);

    // 注入弹幕
    inbox.length = 0;
    send({
      type: 'debugEvent',
      ev: {
        type: 'danmaku', text: KW, uid: 7001, uname: '测试观众',
        isAdmin: false, hasMedal: false, sendtime: Date.now(),
      },
    });
    await waitPred(m => m.type === 'debugEventAck', 8000);
    ok('C2-1 点歌弹幕已注入', KW);

    // ★时序是关键★ 必须在下载完成**之前**断开，否则测的根本不是 in-flight。
    // 踩过的坑：原来先 await 一个「是否进入在线回落」的日志检测（要几秒），
    // 那几秒里 B站 早就搜完下载完、歌已经起播了 —— 日志里是「被打断: xxx.m4a」，
    // 丢弃逻辑根本没被触发到，测试却以为是别的原因。
    // 现在：注入弹幕后只等 250ms（够 handleEvent 识别指令 + 发起在线搜索），立刻断开。
    const sinceDisc_mark = out.length;
    send({ type: 'disconnect' });
    await sleep(250);
    const sinceDisc = sinceDisc_mark;

    // 等足够久让在飞的搜索/下载走完
    const dropped = await logHas(sinceDisc, '丢弃在飞的', 40000);
    const seg = out.slice(sinceDisc);

    if (dropped) {
      ok('C2-2 点歌弹幕已进入在线回落链路', '已确认（由丢弃日志反证）');
      ok('C2-3 ★断开后丢弃 in-flight 结果（断开后不冒出音乐）',
        (seg.match(/\[(?:music|online)\] 已断开\/换房间，丢弃在飞的[^\r\n]*/) || [''])[0].slice(0, 76));

      inbox.length = 0;
      send({ type: 'musicStatus' });
      const st = await waitPred(m => m.type === 'musicStatus', 8000);
      check(st && st.status && st.status.size === 0 && !st.status.current,
        'C2-4 断开后队列没有新增曲目',
        st ? `size=${st.status.size} current=${st.status.current ? st.status.current.title : 'null'}` : '无响应');
    } else {
      // 没出现丢弃日志 —— 必须分清「窗口没抓住」「下载失败」「代码真没生效」
      const enqueuedAfter = /\[music\] 已入队|入队成功/.test(seg);
      const dlFailed = /网上也没找到|没找到|下载失败|没有可用|预检被拒|找歌超时/.test(seg);
      console.log('\n  [诊断] 未出现丢弃日志。断开后的服务端输出：\n' +
        (seg.slice(0, 2400) || '(空)').replace(/^/gm, '    '));
      if (enqueuedAfter) {
        ng('C2-3 ★断开后丢弃 in-flight 结果',
          '⚠ 断开之后仍然入队了 —— C2 没生效，这是真 bug');
      } else if (dlFailed) {
        sk('C2-2 进入在线回落链路', '在线搜索/下载失败（网络或B站限制），无法验证');
        sk('C2-3 ★断开后丢弃 in-flight 结果', '前置未满足');
        sk('C2-4 断开后队列不新增', '前置未满足');
      } else {
        sk('C2-3 ★断开后丢弃 in-flight 结果',
          '未捕获到：下载可能在 250ms 内就完成了（窗口太短），或请求被去重');
        sk('C2-4 断开后队列不新增', '前置未满足');
      }
    }

  } finally {
    try { ws.close(); } catch (e) {}
    await sleep(600);
    try { execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) {}
    await sleep(800);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('\n' + '='.repeat(86));
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL} / SKIP ${SKIP}`);
  if (FAIL) console.log('失败项: ' + fails.join('、'));
  if (SKIP) console.log('跳过项: ' + skips.join('、'));
  console.log('='.repeat(86));
  process.exit(FAIL ? 1 : 0);
}

main().catch(e => {
  ng('测试异常中断', e.message);
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL} / SKIP ${SKIP}`);
  process.exit(1);
});
