// 端到端集成测试：真起 server.js → 模拟面板发 connect → 收 event 广播
// 验证「房间连接 → 事件解析 → WS 广播 → 面板」整条链路，排除中间环节
const { spawn } = require('child_process');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const ROOM = process.argv[2] || '1766744358';
const DURATION = Number(process.argv[3] || 110000);
const PORT = 3917; // 用独立端口，避免和用户正在跑的实例打架

// ★配置隔离（跟其它端到端测试一致）★
// 2026-11-24 补：这里以前**只有** PORT，没设 DM_SAVE_DIR → 这个诊断工具一起来就
// 直接读写真·save/config.json。表现是「跑完一次房间诊断，面板设置被莫名改回上次的值」，
// 极难定位（config.json 的 mtime 变了，但内容看着都是自己的设置，像是自己改的）。
// 实测代价：2026-11-24 06:33 真实 config.json 被写过一次，排查花了很久。
// 本工具只验证「房间连接 → 事件解析 → WS 广播」，完全不需要用户的音色/歌库/权限设置，
// 隔离后行为不变、可复现性更好。想故意对真实配置跑，加 DM_KEEP_SAVE=1。
const TEST_SAVE = path.join(ROOT, 'save', 'tmp', '_e2e-room');
if (process.env.DM_KEEP_SAVE === '1') {
  console.log('⚠ DM_KEEP_SAVE=1 → 本次会直接读写真实 save/（config.json 可能被改写）');
} else {
  fs.mkdirSync(TEST_SAVE, { recursive: true });
  console.log('配置隔离生效 → ' + TEST_SAVE);
}

const env = Object.assign({}, process.env, { PORT: String(PORT) });
if (process.env.DM_KEEP_SAVE !== '1') env.DM_SAVE_DIR = TEST_SAVE;
delete env.DM_KEEP_SAVE;

const srv = spawn(path.join(ROOT, 'runtime', 'node', 'node.exe'), ['server.js'], {
  cwd: ROOT,
  env,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});

let srvOut = '';
srv.stdout.on('data', d => { srvOut += d.toString('utf8'); });
srv.stderr.on('data', d => { srvOut += d.toString('utf8'); });

const events = [];
const statuses = [];
let lastStats = null;

function cleanup() {
  try { srv.kill(); } catch (e) {}
  setTimeout(() => {
    try { require('child_process').execSync('taskkill /F /PID ' + srv.pid + ' /T', { stdio: 'ignore' }); } catch (e) {}
    // 临时配置目录用完就删，不留残留（跟其它测试一致）
    if (process.env.DM_KEEP_SAVE !== '1') {
      try { fs.rmSync(TEST_SAVE, { recursive: true, force: true }); } catch (e) {}
    }
    process.exit(0);
  }, 500);
}

setTimeout(() => {
  console.log('=== 启动 server.js（端口 ' + PORT + '）===');
  const ws = new WebSocket('ws://127.0.0.1:' + PORT);
  ws.on('open', () => {
    console.log('面板 WS 已连接，发送 connect 指令 roomId=' + ROOM + '（无 Cookie）');
    ws.send(JSON.stringify({ type: 'connect', roomId: ROOM, cookie: '' }));
  });
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (m.type === 'status') {
      statuses.push(m);
      console.log('[status] ' + m.state + ' | ' + (m.msg || ''));
    } else if (m.type === 'event') {
      // server.js 发的是 { type:'event', ev:{...} } —— 嵌套传，避免 ev.type 覆盖外层 type
      const ev = m.ev || m;
      events.push(ev);
      console.log('[event] ' + ev.type + ' | ' +
        (ev.type === 'danmaku' ? (ev.uname + ': ' + ev.text)
          : ev.type === 'enter' ? (ev.uname + ' 进场')
            : ev.type === 'online' ? ('在线 ' + ev.count)
              : JSON.stringify(ev).slice(0, 100)));
    } else if (m.type === 'dmStats') {
      lastStats = m;
      console.log('[dmStats] 弹幕=' + m.danmaku + ' 其他事件=' + m.total +
        ' 最后一条=' + (m.lastAgoMs < 0 ? '无' : Math.round(m.lastAgoMs / 1000) + 's前') +
        ' 已监听=' + m.onlineSec + 's' + (m.stopped ? ' (已停止)' : ''));
    } else if (m.type === 'onlineUpdate') {
      console.log('[onlineUpdate] 实时在线人数 = ' + m.count);
    } else if (m.type === 'roomStats') {
      // 房间元数据：在线(真实时)/人气(加权热度)/关注 —— 两者差一个数量级是正常的
      const st = m.stats || {};
      console.log('[roomStats] 在线=' + st.online + ' 人气=' + st.popularity +
        ' 关注=' + st.attention +
        (st.online != null && st.popularity ? ' (人气/在线 = ' + (st.popularity / st.online).toFixed(1) + 'x)' : ''));
    } else if (m.type === 'onlineInfo' || m.type === 'speak') {
      // 忽略播报类
    }
  });
  ws.on('error', e => console.log('面板 WS error: ' + e.message));

  setTimeout(() => {
    console.log('');
    console.log('════════ 端到端结果（' + (DURATION / 1000) + ' 秒）════════');
    console.log('连接状态流转: ' + statuses.map(s => s.state).join(' → '));
    const cnt = {};
    events.forEach(e => { cnt[e.type] = (cnt[e.type] || 0) + 1; });
    const ks = Object.keys(cnt);
    if (!ks.length) {
      console.log('❌ 面板一条事件都没收到');
    } else {
      console.log('面板收到事件 ' + events.length + ' 条:');
      ks.forEach(k => console.log('  ' + k + ' : ' + cnt[k]));
      console.log('');
      console.log('判定: ✅ 整条链路正常（房间 → server → 面板广播）');
      if (cnt.danmaku) console.log('      其中弹幕 ' + cnt.danmaku + ' 条，说明弹幕捕捉工作正常');
      else console.log('      本次窗口内没有弹幕（房间冷清），但连接与推送通道已验证');
    }
    console.log('');
    console.log('--- server.js 关键日志 ---');
    srvOut.split(/\r?\n/).filter(l => /bili|连接|房间|认证/.test(l)).slice(0, 12).forEach(l => console.log('  ' + l));
    try { ws.close(); } catch (e) {}
    cleanup();
  }, DURATION);
}, 3500);
