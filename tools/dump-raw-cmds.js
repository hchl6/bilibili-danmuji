// 原始协议抓包：不做任何过滤，把 B 站 WS 推来的每一个 cmd 名 + 样例都打出来
// 用途：定位"连上了但一条弹幕都没有"——到底是没消息，还是消息来了但代码不认识
const WebSocket = require('ws');
const zlib = require('zlib');
const { resolveRoom, getDanmuInfo, encodePacket } = require('../lib/bilibili.js');

const roomId = process.argv[2];
const cookie = process.argv[3] || '';
const DURATION = Number(process.argv[4] || 40000);
const OP = { AUTH: 7, HEARTBEAT: 2, MESSAGE: 5, AUTH_REPLY: 8, HEARTBEAT_REPLY: 3 };

function decodePackets(buf) {
  const out = [];
  let off = 0;
  while (off + 16 <= buf.length) {
    const total = buf.readUInt32BE(off);
    const headerLen = buf.readUInt16BE(off + 4);
    if (total < 16 || total > buf.length - off) break;
    const ver = buf.readUInt16BE(off + 6);
    const op = buf.readUInt32BE(off + 8);
    out.push({ ver, op, body: buf.subarray(off + headerLen, off + total) });
    off += total;
  }
  return out;
}

const cmdCount = {};
const verCount = {};
const opCount = {};
const samples = [];
let totalFrames = 0;
let totalCmds = 0;
let decodeErr = 0;

(async () => {
  const info = await resolveRoom(roomId);
  console.log('房间:', info.roomId, '|', info.title, '| live_status=' + info.liveStatus);
  const conf = await getDanmuInfo(info.roomId, cookie);
  console.log('弹幕服务器:', conf.host + ':' + conf.port);
  console.log('');

  const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36', Origin: 'https://live.bilibili.com' };
  if (cookie) headers.Cookie = cookie;
  const ws = new WebSocket(`wss://${conf.host}:${conf.port}/sub`, { headers });

  ws.on('open', () => {
    console.log('WS open, 发送认证包...');
    ws.send(encodePacket(OP.AUTH, { uid: 0, roomid: info.roomId, protover: 3, platform: 'web', type: 2, key: conf.token }));
    setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(encodePacket(OP.HEARTBEAT, null)); }, 30000);
  });

  function handle(buf) {
    let pkts;
    try { pkts = decodePackets(buf); } catch (e) { decodeErr++; return; }
    for (const p of pkts) {
      totalFrames++;
      verCount[p.ver] = (verCount[p.ver] || 0) + 1;
      opCount[p.op] = (opCount[p.op] || 0) + 1;
      let inner = [p];
      if (p.ver === 2) { try { inner = decodePackets(zlib.inflateSync(p.body)); } catch (e) { decodeErr++; continue; } }
      else if (p.ver === 3) { try { inner = decodePackets(zlib.brotliDecompressSync(p.body)); } catch (e) { decodeErr++; continue; } }
      for (const q of inner) {
        if (q.op === OP.AUTH_REPLY) {
          console.log('认证回复:', q.body.toString('utf8').slice(0, 200));
          continue;
        }
        if (q.op === OP.HEARTBEAT_REPLY) {
          const n = q.body.length >= 4 ? q.body.readUInt32BE(0) : -1;
          console.log('心跳回复 (人气=' + n + ')');
          continue;
        }
        if (q.op === OP.MESSAGE) {
          let j;
          try { j = JSON.parse(q.body.toString('utf8')); } catch (e) {
            console.log('  [消息体非 JSON]', q.body.toString('utf8').slice(0, 120));
            continue;
          }
          totalCmds++;
          const cmd = j.cmd || '(无cmd字段)';
          cmdCount[cmd] = (cmdCount[cmd] || 0) + 1;
          if (samples.length < 20) {
            let d; try { d = JSON.stringify(j); } catch (e) { d = ''; }
            samples.push(cmd + '\n    ' + d.slice(0, 400));
          }
        }
      }
    }
  }

  ws.on('message', handle);
  ws.on('error', e => console.log('WS error:', e.message));
  ws.on('close', (code, r) => console.log('WS close:', code, String(r)));

  setTimeout(() => {
    console.log('');
    console.log('════════ 抓包统计（' + (DURATION / 1000) + ' 秒）════════');
    console.log('外层帧数:', totalFrames, '| 消息条数:', totalCmds, '| 解压/解析失败:', decodeErr);
    console.log('ver 分布:', JSON.stringify(verCount));
    console.log('op 分布 :', JSON.stringify(opCount));
    console.log('');
    const ks = Object.keys(cmdCount).sort((a, b) => cmdCount[b] - cmdCount[a]);
    if (!ks.length) {
      console.log('★ 一条业务消息都没收到（连 ONLINE_RANK/WATCHED_CHANGE 都没有）');
    } else {
      console.log('cmd 种类数:', ks.length);
      ks.forEach(k => console.log('  ' + String(cmdCount[k]).padStart(4) + ' × ' + k));
    }
    console.log('');
    console.log('════════ 样例 ════════');
    samples.forEach(s => console.log(s));
    try { ws.close(); } catch (e) {}
    process.exit(0);
  }, DURATION);
})();
