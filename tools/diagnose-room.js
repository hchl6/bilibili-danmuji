// 直播间弹幕链路诊断：房间解析 → 弹幕服务器 → WS 认证 → 实收消息统计
// 用法: node tools/diagnose-room.js <房间号> [cookie]
const path = require('path');
const { BiliDanmaku } = require('../lib/bilibili.js');

const roomId = process.argv[2];
const cookie = process.argv[3] || '';
const DURATION = 45000;

if (!roomId) {
  console.log('用法: node tools/diagnose-room.js <房间号> [cookie]');
  process.exit(1);
}

const counts = {};
const samples = [];
let authState = '未认证';

console.log('════════ 诊断目标 ════════');
console.log('房间号 :', roomId);
console.log('Cookie :', cookie ? '已提供(' + cookie.length + '字符)' : '无（游客模式 uid=0）');
console.log('时长   :', DURATION / 1000, '秒');
console.log('══════════════════════════');
console.log('');

const b = new BiliDanmaku({
  roomId,
  cookie,
  onLog: (m) => console.log('[log] ' + m),
  onStatus: (s) => {
    console.log('[status] ' + s.state + ' | ' + s.msg);
    if (s.state === 'connected') authState = '已认证';
    if (s.state === 'error') authState = '认证失败';
    if (s.state === 'cookie_invalid') authState = 'Cookie失效';
  },
  onError: (e) => console.log('[error] ' + e.message),
  onEvent: (ev) => {
    counts[ev.type] = (counts[ev.type] || 0) + 1;
    if (samples.length < 12) {
      let d;
      try { d = JSON.stringify(ev); } catch (e) { d = String(ev); }
      samples.push(ev.type + ' -> ' + d.slice(0, 160));
      console.log('[event] ' + samples[samples.length - 1]);
    }
  },
});

b.connect();

setTimeout(() => {
  console.log('');
  console.log('════════ 结果 ════════');
  try {
    const ri = b.roomInfo;
    if (ri) {
      console.log('房间标题   :', ri.title);
      console.log('真实房间号 :', ri.roomId);
      console.log('主播 uid   :', ri.uid);
      console.log('★直播状态 :', ri.liveStatus, ri.liveStatus === 1 ? '(直播中)' : '(未开播 ← 关键)');
      console.log('在线人气   :', ri.online);
      console.log('关注数     :', ri.attention);
    } else {
      console.log('房间信息 : 未获取到（解析失败）');
    }
  } catch (e) { console.log('读取房间信息失败:', e.message); }
  console.log('认证状态   :', authState);
  console.log('WS 连接    :', b.connected ? '仍在线' : '已断开');
  console.log('');
  console.log('收到事件分类统计:');
  const keys = Object.keys(counts);
  if (!keys.length) {
    console.log('  (45 秒内没收到任何可识别事件)');
  } else {
    keys.sort((a, b2) => counts[b2] - counts[a]).forEach(k => console.log('  ' + k + ' : ' + counts[k]));
  }
  console.log('');
  console.log('════════ 判定 ════════');
  if (!b.roomInfo) {
    console.log('❌ 房间解析就失败了 —— 房间号可能不对，或网络不通');
  } else if (authState !== '已认证') {
    console.log('❌ 弹幕通道没认证成功（状态: ' + authState + '）');
  } else if (keys.length === 0 && b.roomInfo.liveStatus !== 1) {
    console.log('⚠️ 通道正常但房间【未开播】—— B站未开播时不推弹幕/互动事件');
    console.log('   这不是代码 bug，等主播开播再测');
  } else if (keys.length === 0) {
    console.log('⚠️ 通道正常、房间在播，但 45 秒内无消息 —— 可能直播间确实没人说话，建议延长测试时间或开播高峰再测');
  } else {
    console.log('✅ 链路正常，收到 ' + keys.reduce((s, k) => s + counts[k], 0) + ' 条事件');
  }
  b.close();
  process.exit(0);
}, DURATION);
