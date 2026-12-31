'use strict';

/**
 * 测试：P1-3 接线（server.js 会话状态 → Session + 会话级定时器登记 + 静态断言 T0-T4）
 * 以及 P1 的验收演练（E 段，真起服务真断开）：
 *   往 Session 的 defaults 里加一个全新缓冲 `_probeBuf`，**dispose 一行不改**，
 *   断开（stopAll → session.dispose()）后它必须已被清空。
 *
 * 静态断言守的东西（都是"改错了不报错、行为静默变"的地方）：
 *   T0  server.js 里残留的 `state.<x>` 只允许白名单 cfg / browserGone / lastCookie / myUid
 *       —— 漏改一处（比如 state.danmaku 残留）会恒 undefined：判断条件静默走 false，不抛异常。
 *   T1  historyTimer / historyLastTs / recentByTime / recentByUser 不能再有裸引用（必须全走 session.）
 *   T2  22 个会话级字段确实都在 session 上被引用（防止"搬丢了"）
 *   T3  6 种会话级定时器确实走 session.setTimeout / setInterval / clear*（不是裸定时器）
 *   T4  stopAll 里确实调了 session.dispose()，且在 dispose 前先取出 session.danmaku
 *   T5  defaults 里 keep 只有 synthesizing（synthesizing 跨 dispose 保留，见 lib/session.js）
 */

const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');
const WEB = path.join(ROOT, 'public', 'index.html');
const TMP = path.join(ROOT, 'save', 'tmp', '_test-session-wiring');
const TEST_SAVE = path.join(TMP, 'save');
const PORT = 3945;

const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  \u2713 ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + n + '  [' + (d || '断言失败') + ']'); }
};

/**
 * 粗略剥掉注释（字符串/模板/正则字面量里的 // 和 /* 不算注释）。
 * 只服务于静态断言：宁可少数漏剥，也不能把代码当注释吃掉。
 */
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let prevSig = '';   // 上一个非空白字符（用于判断 / 是正则还是除号）
  const regexPrev = '(,=:[!&|?{};+-*%<>~^';
  while (i < n) {
    const ch = src[i];
    const nx = src[i + 1];
    if (ch === '/' && nx === '/') {                    // 行注释
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && nx === '*') {                    // 块注释
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {      // 字符串 / 模板
      const q = ch;
      out += ch; i++;
      while (i < n) {
        const c = src[i];
        out += c; i++;
        if (c === '\\') { if (i < n) { out += src[i]; i++; } continue; }
        if (c === q) break;
      }
      prevSig = q;
      continue;
    }
    if (ch === '/' && (prevSig === '' || regexPrev.includes(prevSig))) {   // 正则字面量
      out += ch; i++;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        out += c; i++;
        if (c === '\\') { if (i < n) { out += src[i]; i++; } continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
      }
      prevSig = '/';
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) prevSig = ch;
    i++;
  }
  return out;
}

async function main() {
  console.log('='.repeat(86));
  console.log('P1-3 接线静态断言 + 验收演练（session 注入 _probeBuf，dispose 零改动）');
  console.log('='.repeat(86));

  // ==================== 静态断言 ====================
  const raw = fs.readFileSync(SERVER, 'utf8');
  const code = stripComments(raw);
  // 补丁 C 轮询已迁入 lib/history-poller.js（经 getSession() 取 session）：T1/T2/T3 检查集合并纳入该模块，锁不松
  const pollRaw = fs.readFileSync(require('path').join(__dirname, '..', 'lib', 'history-poller.js'), 'utf8');
  const allRaw = raw + '\n' + pollRaw;
  const allCode = code + '\n' + stripComments(pollRaw);

  console.log('\n[T0] 残留 state.* 只允许白名单：cfg / browserGone / lastCookie / myUid');
  {
    const WHITELIST = new Set(['cfg', 'browserGone', 'lastCookie', 'myUid']);
    const seen = new Map();
    const re = /\bstate\.([A-Za-z_$][\w$]*)/g;
    let m;
    while ((m = re.exec(code))) seen.set(m[1], (seen.get(m[1]) || 0) + 1);
    const bad = [...seen.keys()].filter(k => !WHITELIST.has(k));
    ok('T0a 没有白名单之外的 state.<字段> 残留', bad.length === 0,
      bad.length ? ('漏改: ' + bad.join(', ')) : ('白名单内: ' + [...seen.keys()].join(' / ')));
    ok('T0b 白名单字段仍在使用（cfg 等没被误搬）',
      ['cfg', 'browserGone', 'lastCookie', 'myUid'].every(k => seen.has(k)),
      [...seen.entries()].map(([k, v]) => k + '=' + v).join(' '));
  }

  console.log('\n[T1] 4 个历史/去重变量不再有裸引用（全走 session.）');
  {
    // 排除对象字面量的**键名**（defaults 表里 `historyTimer: null` 这种，后面跟冒号）
    // 和 `session.xxx` 前缀 —— 要抓的是"裸变量引用"
    const re = /(?<![\w$.])(historyTimer|historyLastTs|recentByTime|recentByUser)\b(?!\s*:)/g;
    const hits = [];
    let m;
    while ((m = re.exec(allCode))) hits.push(m[1]);
    ok('T1 无裸引用', hits.length === 0, hits.length ? hits.join(', ') : '0 处');
    ok('T1b 无 let/const 声明残留', !/^\s*(let|const)\s+(historyTimer|historyLastTs|recentByTime|recentByUser)\b/m.test(allCode));
  }

  console.log('\n[T2] 22 个会话级字段都在 session 上被引用');
  {
    const fields = ['danmaku', 'synthQueue', 'synthesizing', 'pumpTimer', 'lastSynthEnd', 'enterBuffer', 'enterTimer',
      'giftBuffer', 'fanCache', 'fanRecent', 'roomStatsTimer', 'dmStatsTimer', 'dmStats', 'dmStatsSince',
      'likeCounter', 'lastEngine', 'sessionId', 'connectSeq', 'historyTimer', 'historyLastTs', 'historyLastKeys', 'recentByTime', 'recentByUser'];
    const missing = fields.filter(f => !(new RegExp('\\bsession\\.' + f + '\\b')).test(allCode));
    ok('T2 全部字段都有 session.<field> 引用', missing.length === 0, missing.length ? ('缺: ' + missing.join(', ')) : (fields.length + ' 个'));
  }

  console.log('\n[T3] 6 种会话级定时器走 session 登记（不是裸定时器）');
  {
    const pats = [
      ['pumpTimer', 'session.pumpTimer = session.setTimeout('],
      ['enterTimer', 'session.enterTimer = session.setTimeout(flushEnter, 2000)'],
      ['gift entry.timer', 'session.setTimeout(() => flushGift(key), 3000)'],
      ['roomStatsTimer', 'session.roomStatsTimer = session.setInterval('],
      ['dmStatsTimer', 'session.dmStatsTimer = session.setInterval('],
      ['historyTimer', 'session.historyTimer = session.setInterval('],
      ['clear enterTimer', 'session.clearTimeout(session.enterTimer)'],
      ['clear gift timer', 'session.clearTimeout(cur.timer)'],
      ['clear roomStatsTimer', 'session.clearInterval(session.roomStatsTimer)'],
      ['clear dmStatsTimer', 'session.clearInterval(session.dmStatsTimer)'],
      ['clear historyTimer', 'session.clearInterval(session.historyTimer)'],
    ];
    const miss = pats.filter(([, p]) => !allRaw.includes(p)).map(([n]) => n);
    ok('T3a 登记的 6 种定时器 + 对应 clear 全走 session', miss.length === 0, miss.length ? ('缺: ' + miss.join(', ')) : (pats.length + ' 处模式'));
    // 反向：这些字段不允许再被裸 setTimeout/setInterval/clear* 赋值或清理
    // ★前面必须不是 `/字母/$/.`★ 否则会匹配到 `session.clearTimeout(session.enterTimer)` 的后半截
    const bare = /session\.(pumpTimer|enterTimer|roomStatsTimer|dmStatsTimer|historyTimer)\s*=\s*(setTimeout|setInterval)\(|(?<![\w$.])(clearTimeout|clearInterval)\(session\.(pumpTimer|enterTimer|roomStatsTimer|dmStatsTimer|historyTimer)\)/;
    ok('T3b 无裸定时器残留在这些字段上', !bare.test(allCode));
  }

  console.log('\n[T4] stopAll：session.dispose() 在，且先取 session.danmaku 再 dispose');
  {
    const start = raw.indexOf('function stopAll(');
    const end = raw.indexOf('\nfunction ', start + 10);
    const body = start >= 0 ? raw.slice(start, end > 0 ? end : start + 2000) : '';
    ok('T4a stopAll 调用了 session.dispose()', body.includes('session.dispose()'));
    const iDm = body.indexOf('const dm = session.danmaku');
    const iDis = body.indexOf('session.dispose()');
    ok('T4b 先取 dm 再 dispose（顺序不能反，否则 dm 已被还原成 null）', iDm > 0 && iDis > iDm, 'dm@' + iDm + ' dispose@' + iDis);
    ok('T4c stopAll 不再有手工逐条清理（clearTimeout/clearInterval/清 Map）',
      !/clearTimeout|clearInterval|\.clear\(\)/.test(body));
  }

  console.log('\n[T5] keep 仅 synthesizing（默认表其余字段都会被还原）');
  {
    ok('T5 keep: [\'synthesizing\'] 存在', raw.includes("keep: ['synthesizing']"));
    ok('T5b defaults 里有 synthesizing 字段', /\n\s*synthesizing:\s*false,/.test(raw));
  }

  // ==================== E 段：真起服务 → 真断开 → 验收演练 ====================
  console.log('\n[E] 验收演练：只往 defaults 加 _probeBuf，dispose 零改动，断开后必须已清空');
  let srv = null, ws = null;
  let out = '';
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(TEST_SAVE, { recursive: true });
    fs.writeFileSync(path.join(TEST_SAVE, 'config.json'), JSON.stringify({
      engine: 'sapi', musicEnabled: false, volume: 0, readDanmaku: false, readEnter: false,
    }, null, 2));

    const preload = path.join(__dirname, 'session-probe-preload.js');
    srv = spawn(process.execPath, ['-r', preload, SERVER], {
      cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, { DM_DEBUG: '1', DM_SAVE_DIR: TEST_SAVE, PORT: String(PORT) }),
    });
    srv.stdout.on('data', c => { out += c.toString(); });
    srv.stderr.on('data', c => { out += c.toString(); });

    let port = 0;
    for (let i = 0; i < 150; i++) {
      await sleep(200);
      const pf = path.join(TEST_SAVE, 'port.txt');
      if (fs.existsSync(pf)) {
        const t = fs.readFileSync(pf, 'utf8').trim();
        if (/^\d+$/.test(t)) { port = parseInt(t, 10); break; }
      }
    }
    ok('E1 测试服务已启动（端口隔离，不碰 3000）', !!port, port ? '端口 ' + port : '没拿到端口');

    if (port) {
      ws = new WebSocket(`ws://127.0.0.1:${port}/?role=panel`);
      await new Promise((res, rej) => {
        ws.on('open', res);
        ws.on('error', rej);
        setTimeout(() => rej(new Error('ws 连接超时')), 8000);
      });
      await sleep(500);
      ws.close();   // 关掉唯一 panel → close 回调 → stopAll('浏览器断开') → session.dispose()

      const t0 = Date.now();
      while (Date.now() - t0 < 6000 && !out.includes('[PROBE] session dispose')) await sleep(120);

      ok('E2 断开后走了 stopAll（已全停日志）', out.includes('已全停'), out.includes('已全停') ? '有' : '没有');
      const line = (out.match(/\[PROBE\] session dispose[^\r\n]*/) || [''])[0];
      ok('E3 dispose 确实执行了（预加载打印了 PROBE 行）', !!line, line || '未出现 PROBE');
      ok('E4 ★验收★ _probeBuf 被清空（len=0）', /_probeBuf\.len=0\b/.test(line), line || '-');
      ok('E5 还原出的是全新数组（fresh=true，不是原地 clear）', /fresh=true\b/.test(line), line || '-');
      // 期望 fieldsReset = 服务端 21 个 defaults 字段（P2-2 加了 enterSeen）- keep 1 + _probeBuf 1 = 21
      const m = line.match(/fieldsReset=(\d+)/);
      ok('E6 fieldsReset 计数正确（22 个：21 还原 + 探针字段）', !!m && parseInt(m[1], 10) === 22, m ? m[0] : '无');
    }
  } catch (e) {
    ok('E 段执行异常', false, e.message);
  } finally {
    try { if (ws) ws.close(); } catch (e) { }
    try { if (srv) execSync(`taskkill /PID ${srv.pid} /T /F`, { stdio: 'ignore' }); } catch (e) { }
    await sleep(500);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { }
  }

  console.log('\n' + '='.repeat(86));
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
  console.log('='.repeat(86));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('测试自身异常:', e); process.exit(1); });
