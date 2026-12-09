// B 组防崩溃回归测试 B4：脏配置 queueCapacity=0 不再冻死进程（v5.6）。
// 手法：往临时 SAVE_DIR 预先写一份 queueCapacity=0 的 config.json，真实启动 server.js，
// 然后触发一条朗读（pushSpeech → 撞上 while 循环），再看服务还能不能响应。
// 修复前：loadConfig 不校验数值 → capacity=0 → while(0>=0) 死循环 → 第一条播报就冻死，后续请求全部超时。
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(ROOT, 'save', 'tmp', '_probe-b4');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  let pass = 0, fail = 0;
  const ok = (n, c, d) => { if (c) { pass++; console.log('  PASS  ' + n + (d ? '   ' + d : '')); } else { fail++; console.log('  FAIL  ' + n + (d ? '   ' + d : '')); } };

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  fs.mkdirSync(TMP, { recursive: true });
  // 脏配置：队列容量 0（最致命）、以及几个越界值一起验
  fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({
    queueCapacity: 0,
    volume: 999,
    maxTextLength: 0,
    enterNameMax: 999,
    dedupWindowMs: -5,
    engine: 'edge',
    voice: '晓晓(女·普通话)',
  }, null, 2), 'utf8');

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { DM_SAVE_DIR: TMP, DM_DEBUG: '1' }),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', d => { out += d; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', d => { out += d; });

  // 等端口文件
  const portFile = path.join(TMP, 'port.txt');
  let port = 0;
  for (let i = 0; i < 100; i++) {
    await sleep(150);
    if (fs.existsSync(portFile)) {
      const p = parseInt(fs.readFileSync(portFile, 'utf8').trim(), 10);
      if (p > 0) { port = p; break; }
    }
  }
  ok('B4-0 服务能正常启动（脏配置不挡启动）', port > 0, 'port=' + port);
  if (!port) {
    try { child.kill(); } catch (e) { /* 忽略 */ }
    console.log('\n启动失败，日志尾部:\n' + out.slice(-800));
    process.exit(1);
  }

  const ws = new WebSocket('ws://127.0.0.1:' + port);
  const inbox = [];
  ws.on('message', m => { try { inbox.push(JSON.parse(String(m))); } catch (e) { /* 忽略 */ } });
  await new Promise(r => ws.on('open', r));

  const drain = type => {
    const i = inbox.findIndex(m => m.type === type);
    if (i >= 0) return inbox.splice(i, 1)[0];
    return null;
  };
  const waitFor = async (type, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const m = drain(type);
      if (m) return m;
      await sleep(50);
    }
    return null;
  };

  // 1) 拉一次配置：脏数值应已被 sanitize 拉回默认
  ws.send(JSON.stringify({ type: 'config' }));
  const cfgMsg = await waitFor('cfg', 4000);
  const cfg = (cfgMsg && cfgMsg.cfg) || {};
  ok('B4-1 queueCapacity=0 被拉回 5', cfg.queueCapacity === 5, 'queueCapacity=' + cfg.queueCapacity);
  ok('B4-2 volume=999 被拉回 50', cfg.volume === 50, 'volume=' + cfg.volume);
  ok('B4-3 maxTextLength=0 被拉回 30', cfg.maxTextLength === 30, 'maxTextLength=' + cfg.maxTextLength);
  ok('B4-4 enterNameMax=999 被拉回 20', cfg.enterNameMax === 20, 'enterNameMax=' + cfg.enterNameMax);
  ok('B4-5 dedupWindowMs=-5 被拉回 0', cfg.dedupWindowMs === 0, 'dedupWindowMs=' + cfg.dedupWindowMs);

  // 2) 致命验证：触发一条朗读，之后服务必须还能响应（修复前这里会死循环冻死）
  drain('cfg');
  ws.send(JSON.stringify({ type: 'test' }));
  await sleep(2500);
  const t0 = Date.now();
  ws.send(JSON.stringify({ type: 'musicStatus' }));
  const alive = await waitFor('musicStatus', 6000);
  ok('B4-6 触发朗读后服务仍然响应（没有冻死在 while 里）', !!alive, '响应耗时 ' + (Date.now() - t0) + 'ms');

  // 3) HTTP 也得还能响应
  let httpOk = false;
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/');
    httpOk = res.status === 200;
  } catch (e) { /* 忽略 */ }
  ok('B4-7 触发朗读后首页仍能打开', httpOk);

  try { ws.close(); } catch (e) { /* 忽略 */ }
  try { child.kill(); } catch (e) { /* 忽略 */ }
  await sleep(800);
  try { child.kill('SIGKILL'); } catch (e) { /* 忽略 */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }

  console.log('\n结果: PASS ' + pass + ' / FAIL ' + fail);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('探针自身异常:', e); process.exit(2); });
