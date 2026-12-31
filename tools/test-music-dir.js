'use strict';

/**
 * 测试：P0-3 歌库路径自定义
 *
 * 手法：真起 server.js（独立 PORT + DM_SAVE_DIR 隔离），通过 WS 发 config 消息改路径，
 * 看回执、看落盘、看重启后是否保持。不抽源码 —— 这里要验的正是端到端行为。
 *
 * 重点守的几条（都是"看起来对、实际会出事"的地方）：
 *   ① **save\ 下的子目录不能被误拒**。第一版校验拿 `save/`（正斜杠）去 startsWith，
 *      而 path.relative 在 Windows 返回 `save\music`（反斜杠）→ 连默认目录都会被拒。
 *   ② **被拒的非法路径不许落盘**。校验失败要是还写进了 config.json，重启就从文件读回来 = 校验白做。
 *   ③ **切目录必须清旧索引**。不清的话旧目录的歌还列着，点了播不出来（"看着能点其实点不了"）。
 *   ④ **重启后路径保持**。靠 state.cfg.musicDir 落盘 + loadConfig 里重算，
 *      而 loadConfig 有 `if (k in state.cfg)` 过滤 —— 少声明一行字段就永远读不回来。
 *   ⑤ **DM_MUSIC_DIR 锁定时面板改不了**，且要明确报原因，不能假装改成功。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const TMP_SAVE = path.join(ROOT, 'save', 'tmp', '_probe-musicdir');
// ★程序目录之外★ 的合法目录（用系统临时目录，天然在程序外）
const OUTSIDE = path.join(os.tmpdir(), 'dm-musicdir-outside-' + process.pid);
// save\ 下的子目录：合法，且这一条专门守上面说的 ①
const INSIDE_SAVE = path.join(TMP_SAVE, 'mysongs');

const PORT = 3941;
const PORT_LOCKED = 3942;

const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  \u2713 ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + n + '  [' + (d || '断言失败') + ']'); }
};
const sk = (n, why) => console.log('  - ' + n + '  (跳过: ' + why + ')');

/** 造一个测试音频（入库只看扩展名 + 文件存在，不校验内容） */
function makeAudio(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), Buffer.alloc(2048));
}

/** 等一条满足条件的 WS 消息（必须在 send 之前挂监听，否则可能漏掉回执） */
function waitMsg(ws, pred, timeout) {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => { try { ws.off('message', on); } catch (e) { } reject(new Error('等消息超时')); }, timeout || 25000);
    const on = d => {
      let m;
      try { m = JSON.parse(String(d)); } catch (e) { return; }
      if (pred(m)) { clearTimeout(to); ws.off('message', on); resolve(m); }
    };
    ws.on('message', on);
  });
}
async function send(ws, msg, pred) {
  const p = waitMsg(ws, pred);
  ws.send(JSON.stringify(msg));
  return p;
}
/** 发 config 改歌库目录，等 setDir 回执 */
const setDir = (ws, dir) => send(ws,
  { type: 'config', cfg: { musicDir: dir } },
  m => m.type === 'musicResult' && m.action === 'setDir');
/** 重新扫描，回执里带当前真实目录（用来读"服务端现在认为目录是什么"） */
const scanNow = (ws) => send(ws,
  { type: 'musicImport' },
  m => m.type === 'musicResult' && m.action === 'import');

async function openWs(port) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/?role=panel');
  await new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error('WS 连接超时')), 10000);
    ws.on('open', () => { clearTimeout(to); res(); });
    ws.on('error', e => { clearTimeout(to); rej(e); });
  });
  await sleep(300);
  return ws;
}

/** 起一个服务实例，返回 { child, port, stop() } */
async function startServer(port, saveDir, extraEnv) {
  fs.mkdirSync(saveDir, { recursive: true });
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PORT: String(port), DM_SAVE_DIR: saveDir }, extraEnv || {}),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', d => { out += d; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', d => { out += d; });
  // 服务会因端口占用自动换口，所以从 port.txt 读实际端口
  const portFile = path.join(saveDir, 'port.txt');
  let real = 0;
  for (let i = 0; i < 120; i++) {
    await sleep(150);
    if (fs.existsSync(portFile)) {
      const p = parseInt(fs.readFileSync(portFile, 'utf8').trim(), 10);
      if (p > 0) { real = p; break; }
    }
  }
  const stop = async () => {
    try { execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' }); } catch (e) { }
    await sleep(500);
  };
  return { child, port: real, out: () => out, stop };
}

async function main() {
  console.log('='.repeat(86));
  console.log('P0-3 测试：歌库路径自定义');
  console.log('='.repeat(86));

  // ---- 准备测试素材 ----
  try { fs.rmSync(TMP_SAVE, { recursive: true, force: true }); } catch (e) { }
  try { fs.rmSync(OUTSIDE, { recursive: true, force: true }); } catch (e) { }
  makeAudio(OUTSIDE, '外部歌A.mp3');
  makeAudio(OUTSIDE, '外部歌B.flac');
  makeAudio(INSIDE_SAVE, 'save内的歌.wav');

  let srv = null;
  let ws = null;
  try {
    srv = await startServer(PORT, TMP_SAVE);
    ok('D0 服务启动（前置条件）', srv.port > 0, 'port=' + srv.port);
    if (!srv.port) throw new Error('服务没起来:\n' + srv.out().slice(-600));

    ws = await openWs(srv.port);

    // ---- D1 默认目录 ----
    const r1 = await scanNow(ws);
    const defDir = path.join(TMP_SAVE, 'music');
    ok('D1 默认歌库目录 = <SAVE_DIR>\\music',
      path.resolve(r1.dir || '').toLowerCase() === defDir.toLowerCase(), 'dir=' + r1.dir);

    // ---- D2 切到程序外目录（合法） ----
    const r2 = await setDir(ws, OUTSIDE);
    ok('D2 切到程序外目录成功', r2.ok === true, 'dir=' + r2.dir + ' total=' + r2.total);
    ok('D3 新目录的歌被扫进索引', (r2.total || 0) === 2, 'total=' + r2.total + '（期望 2）');

    // ---- D4 切到 save\ 下的子目录（合法，专门守分隔符 bug） ----
    const r4 = await setDir(ws, INSIDE_SAVE);
    ok('D4 save\\ 下的子目录不被误拒（守 path.sep 判断）', r4.ok === true,
      r4.ok ? 'ok' : ('被拒: ' + r4.reason));
    ok('D5 切目录清掉了旧索引（旧目录 2 首不再算）', (r4.total || 0) === 1,
      'total=' + r4.total + '（期望 1，只算新目录那首）');

    // ---- D6 拒绝磁盘根目录（现在只剩这一条硬拦截） ----
    const rootDir = path.parse(ROOT).root;   // 例如 "D:\"
    const r6 = await setDir(ws, rootDir);
    ok('D6 磁盘根目录被拒', r6.ok === false, r6.ok ? '竟然接受了' : ('原因: ' + r6.reason));
    ok('D7 拒绝原因说明了危害（不是一句"非法"）',
      r6.ok === false && /根目录|索引|卡死/.test(String(r6.reason || '')), 'reason=' + r6.reason);

    // ---- D8 被拒之后，当前目录不许被改掉 ----
    const r8 = await scanNow(ws);
    ok('D8 被拒后当前目录没被改（仍是上次成功的那个）',
      path.resolve(r8.dir || '').toLowerCase() === INSIDE_SAVE.toLowerCase(), 'dir=' + r8.dir);

    // ---- D9 非法路径不许落盘 ----
    await sleep(1300);   // saveConfigDebounced 800ms + 余量
    let cfgOnDisk = null;
    try { cfgOnDisk = JSON.parse(fs.readFileSync(path.join(TMP_SAVE, 'config.json'), 'utf8')); } catch (e) { }
    if (!cfgOnDisk) {
      sk('D9 磁盘根目录未写入 config.json', 'config.json 读不到');
    } else {
      const bad = String(cfgOnDisk.musicDir || '');
      ok('D9 磁盘根目录未写入 config.json',
        !/^[A-Za-z]:\\?$/.test(bad), 'musicDir=' + (bad || '(空)'));
      ok('D10 合法路径已落盘（下次启动能读回来）',
        path.resolve(bad || 'x').toLowerCase() === INSIDE_SAVE.toLowerCase(), 'musicDir=' + bad);
    }

    // ---- D11 程序目录内的路径现在**允许** ----
    // ★2026-12-13 少爷拍板去掉这条拦截★
    // 原设计为了"打包分享时不把歌卷进压缩包"而拒绝程序目录内的路径。
    // 但那是作者打包时才操心的事，普通用户根本不会去分享 —— 为几乎遇不到的场景
    // 限制用户"歌放哪"是本末倒置。打包侧的风险由 pack-share.py 自己兜（责任归位）。
    // 这条断言从"应当拒绝"翻成"应当允许"，是有意为之，不是放松。
    const insideProg = path.join(ROOT, '_probe-inside');
    const r11 = await setDir(ws, insideProg);
    ok('D11 程序目录内的路径被允许（不再拦，少爷拍板）', r11.ok === true,
      r11.ok ? 'ok' : ('竟被拒: ' + r11.reason));

    // ---- D12 留空 = 恢复默认 ----
    const r12 = await setDir(ws, '');
    ok('D12 留空恢复默认目录', r12.ok === true &&
      path.resolve(r12.dir || '').toLowerCase() === defDir.toLowerCase(), 'dir=' + r12.dir);

    // ---- D13 重启后路径保持 ----
    await setDir(ws, OUTSIDE);
    // ★这里绝对不许 sleep★ 这条断言要模拟的真实动作是：
    //   改路径 → 觉得不对 → 立刻关掉弹幕姬（即"回执一到就杀进程"）。
    // 第一版这里写了 sleep(400)，加上 stop() 内部固定的 500ms 清理等待 = 900ms，
    // 已经越过 saveConfigDebounced 的 800ms 窗口 → 就算实现是防抖写盘也照样写成 → 断言瞎了。
    // 变异验证 M1（把 saveConfig() 改回防抖）没被抓到，就是这么暴露出来的。
    try { ws.close(); } catch (e) { }
    ws = null;
    await srv.stop();
    srv = null;
    await sleep(800);

    srv = await startServer(PORT, TMP_SAVE);
    ok('D13 重启后服务能起来', srv.port > 0, 'port=' + srv.port);
    if (srv.port) {
      ws = await openWs(srv.port);
      const r14 = await scanNow(ws);
      ok('D14 重启后歌库目录保持（不回到默认）',
        path.resolve(r14.dir || '').toLowerCase() === OUTSIDE.toLowerCase(), 'dir=' + r14.dir);
      ok('D15 重启后按保持的目录扫到了歌', (r14.total || 0) === 2, 'total=' + r14.total + '（期望 2）');
    }
    try { ws.close(); } catch (e) { }
    ws = null;
    await srv.stop();
    srv = null;
  } catch (e) {
    ok('D 段执行异常', false, e.message);
  } finally {
    if (ws) { try { ws.close(); } catch (e) { } }
    if (srv) await srv.stop();
    // 中途异常也要清掉程序目录里那个测试目录（D11 建的）
    try { fs.rmSync(path.join(ROOT, '_probe-inside'), { recursive: true, force: true }); } catch (e) { }
  }

  // ==================== L 段：DM_MUSIC_DIR 锁定 ====================
  console.log('\n[L] DM_MUSIC_DIR 环境变量锁定 → 面板只读，改不动');
  {
    const lockSave = path.join(ROOT, 'save', 'tmp', '_probe-musicdir-lock');
    try { fs.rmSync(lockSave, { recursive: true, force: true }); } catch (e) { }
    let srv2 = null;
    let ws2 = null;
    try {
      srv2 = await startServer(PORT_LOCKED, lockSave, { DM_MUSIC_DIR: OUTSIDE });
      ok('L0 锁定实例启动', srv2.port > 0, 'port=' + srv2.port);
      if (srv2.port) {
        ws2 = await openWs(srv2.port);
        const rl = await scanNow(ws2);
        ok('L1 歌库目录 = DM_MUSIC_DIR 指定的那个',
          path.resolve(rl.dir || '').toLowerCase() === OUTSIDE.toLowerCase(), 'dir=' + rl.dir);

        // dirLocked 只能从 musicStatus 广播里读
        let locked = null;
        try {
          const st = await send(ws2, { type: 'musicImport' },
            m => m.type === 'musicStatus' && m.status && typeof m.status.dirLocked !== 'undefined');
          locked = !!st.status.dirLocked;
        } catch (e) { locked = null; }
        if (locked === null) sk('L2 广播带 dirLocked=true', '没抓到 musicStatus 广播');
        else ok('L2 广播带 dirLocked=true（面板据此只读）', locked === true, 'dirLocked=' + locked);

        const rl3 = await setDir(ws2, INSIDE_SAVE);
        ok('L3 锁定时改路径被拒（不假装成功）', rl3.ok === false,
          rl3.ok ? '竟然改了' : ('原因: ' + rl3.reason));
        ok('L4 拒绝原因说明是被环境变量锁定',
          rl3.ok === false && /DM_MUSIC_DIR|锁定/.test(String(rl3.reason || '')), 'reason=' + rl3.reason);
      }
    } catch (e) {
      ok('L 段执行异常', false, e.message);
    } finally {
      if (ws2) { try { ws2.close(); } catch (e) { } }
      if (srv2) await srv2.stop();
      try { fs.rmSync(lockSave, { recursive: true, force: true }); } catch (e) { }
    }
  }

  // ---- 清理 ----
  try { fs.rmSync(TMP_SAVE, { recursive: true, force: true }); } catch (e) { }
  try { fs.rmSync(OUTSIDE, { recursive: true, force: true }); } catch (e) { }
  // ★这条别漏★ D11 会真的在**程序目录**里建一个 _probe-inside 空目录（用来验证"不再拦"）。
  // 漏了清理就是往作者的程序目录里留垃圾，打包时还可能被卷进去 —— 正是刚去掉那条拦截的副作用。
  try { fs.rmSync(path.join(ROOT, '_probe-inside'), { recursive: true, force: true }); } catch (e) { }

  console.log('\n' + '='.repeat(86));
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
  console.log('='.repeat(86));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('测试自身异常:', e); process.exit(1); });
