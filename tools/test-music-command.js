/**
 * 弹幕点歌指令测试（点歌机 P2 / v4.4）
 * =================================================
 * 纯逻辑测试：不起服务、不连 B站、不开播放进程。
 * 用假的空文件冒充音频（歌库只校验「存在 + 扩展名」），_send 打桩记录播放指令。
 *
 * 重点覆盖：
 *   1. 日常弹幕误触发（「点亮」「切水果」「继续」被当成指令）—— 观众会疯
 *   2. 权限矩阵（切歌/暂停/清空 被拒时不执行动作）
 *   3. 别名全覆盖（v4.4 修的字漏筛 bug 就是「停止」「取消」这类写法失效）
 *   4. 边界（空歌名/超长歌名/搜不到/队列满）
 */
const fs = require('fs');
const path = require('path');
const { createMusicCommand, MUSIC_CMD, toHalfWidth, match } = require('../lib/music-command.js');
const { MusicService } = require('../lib/music-service.js');

const ROOT = path.join(__dirname, '..');
const TMPROOT = path.join(ROOT, 'save', 'tmp', '_test-cmd');
const MUSIC_DIR = path.join(TMPROOT, 'music');
const SERVER_JS = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const CMD_JS = fs.readFileSync(path.join(ROOT, 'lib', 'music-command.js'), 'utf8');
// v5.0：闪避等级 + 语速偏移的静态锁要用到这两个文件
const SVC_JS = fs.readFileSync(path.join(ROOT, 'lib', 'music-service.js'), 'utf8');
const PLAYER_PY = fs.readFileSync(path.join(ROOT, 'music_player.py'), 'utf8');
// v5.0：权限矩阵的 5 个问号气泡要锁住，别哪天重构表格时被顺手删掉
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
  + '\n' + fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');   // P4-1：JS 已外链到 app.js，拼起来等价原来的内嵌页

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(44)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(44)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);

// ---------------- 测试环境 ----------------
let svc, cfg, said, sent, events, permResult, permCalls, adminFlag, vol;

function buildService() {
  said = [];
  sent = [];
  events = 0;
  svc = new MusicService({ root: TMPROOT, log: () => {}, getCfg: () => cfg });
  svc._send = cmd => { sent.push(cmd); return true; };   // 打桩：不真起 python
  return svc;
}

function resetState() {
  svc.queue.reset();
  svc.queue.lastByUser.clear();
  svc.queue.lastPlay.clear();
  svc.playing = false;
  svc.paused = false;
  said = [];
  sent = [];
  events = 0;
  permResult = true;
  permCalls = [];
  adminFlag = false;
  vol = 80;
}

const mkCmd = () => createMusicCommand({
  getService: () => svc,
  isAdmin: () => adminFlag,
  canOperate: async (ev, action, admin) => {
    permCalls.push({ action, admin });
    return permResult;
  },
  // 音量口令用的两个钩子（服务端真实实现会 clamp + 推播放器 + 广播面板）
  getVolume: () => vol,
  setVolume: v => {
    vol = Math.max(0, Math.min(100, Math.round(v)));
    sent.push('VOLUME ' + vol);
    return vol;
  },
  say: t => said.push(t),
  log: () => {},
});

const dm = (text, o = {}) => ({
  type: 'danmaku',
  text,
  uid: o.uid === undefined ? 1001 : o.uid,
  uname: o.uname || '观众A',
  isAdmin: !!o.isAdmin,
});

// 跑一条弹幕：同步识别 → 异步执行，返回 {hit, said, events}
async function run(text, o) {
  said = []; events = 0;
  const ev = dm(text, o);
  const c = mkCmd();
  const m = c.match(ev);
  if (!m) return { hit: false, said: [], events: 0, match: null };
  await c.run(m, ev, () => { events++; });
  return { hit: true, said: said.slice(), events, match: m.action };
}

function fillQueue(n) {
  const all = svc.list();
  for (let i = 0; i < all.length && svc.queue.items.length < n; i++) {
    svc.enqueueByTrack(all[i], { uid: 5000 + i, uname: '填充' + i });
  }
  return svc.queue.items.length;
}

(async () => {
  console.log('='.repeat(78));
  console.log('弹幕点歌指令测试（点歌机 P2 / v4.4）');
  console.log('='.repeat(78));

  fs.rmSync(TMPROOT, { recursive: true, force: true });
  fs.mkdirSync(MUSIC_DIR, { recursive: true });
  const NAMES = [
    'G.E.M.邓紫棋 - 光年之外.flac',
    '周杰伦 - 稻香.flac',
    '周杰伦 - 晴天.flac',
    '七朵组合 - 咏春.flac',
    '郑浩Z-Hao - 琵琶曲.flac',
    '王子健 - 循迹.flac',
    '李鑫一 - 一花一剑.flac',
    '测试歌手 - 测试曲07.flac',
    '测试歌手 - 测试曲08.flac',
    '测试歌手 - 测试曲09.flac',
    '测试歌手 - 测试曲10.flac',
    '测试歌手 - 测试曲11.flac',
    '测试歌手 - 测试曲12.flac',
    '测试歌手 - 测试曲13.flac',
  ];
  for (const n of NAMES) fs.writeFileSync(path.join(MUSIC_DIR, n), '');

  cfg = {
    musicUserCooldown: 0, musicUserMax: 1, musicQueueMax: 10,
    musicTrackCooldown: 0, musicBlockTitles: [], musicBlockArtists: [],
  };
  buildService();
  const imp = svc.importFolder(MUSIC_DIR);
  check(imp.added === NAMES.length, '0.1 测试歌库导入', `${imp.added}/${NAMES.length} 首`);
  resetState();

  // ================= A. 日常弹幕不许误触发 =================
  console.log('\n--- A. 日常弹幕不误触发 ---');
  const NORMAL = [
    '点亮了主播', '切水果真好吃', '下雨了兄弟们', '清屏一下', '不是我干的',
    '我看不懂', '大家好', '点', '下次一定', '跳起来打你膝盖',
    '继续', '继续加油', '暂停一下吗', '换个话题吧', '播放器坏了',
    '歌单里有吗', '全场最佳', '停止内耗',
    // 音量相关：裸词/半截话都不许被当成调音量指令（v4.4）
    '大声', '小声', '这个音量不错', '小声点说话', '轻点一下', '响应速度快',
  ];
  for (let i = 0; i < NORMAL.length; i++) {
    const r = await run(NORMAL[i]);
    check(r.hit === false, `A.${i + 1} 「${NORMAL[i]}」不拦`, `hit=${r.hit} said=${r.said.join('/')}`);
  }
  const e1 = await run('');
  check(e1.hit === false, `A.${NORMAL.length + 1} 空弹幕不拦`);
  const e2 = await run('   ');
  check(e2.hit === false, `A.${NORMAL.length + 2} 纯空格不拦`);

  // ================= B. 点歌格式 =================
  console.log('\n--- B. 点歌格式（空格/全角/繁体/别名）---');
  const FORMATS = [
    ['点歌 稻香', '标准'],
    ['点歌稻香', '无空格'],
    ['點歌 稻香', '繁体'],
    ['点歌：稻香', '全角冒号'],
    ['点歌　稻香', '全角空格'],
    ['点歌-稻香', '横杠'],
    ['点歌#稻香', '井号'],
  ];
  for (let i = 0; i < FORMATS.length; i++) {
    resetState();
    const r = await run(FORMATS[i][0]);
    check(r.hit && r.said.some(s => s.includes('点歌成功')), `B.${i + 1} ${FORMATS[i][1]}`, r.said.join('/'));
  }
  resetState();
  const b9 = await run('点歌');
  check(b9.hit && b9.said[0].includes('格式'), 'B.9 空歌名给提示', b9.said[0]);
  resetState();
  const b10 = await run('点歌 一二三四五六七八九十一二三四五六七八九十一');
  check(b10.hit && b10.said[0].includes('太长'), 'B.10 歌名超 20 字被拒', b10.said[0]);

  // ================= C. 点歌结果 =================
  console.log('\n--- C. 点歌结果与反馈 ---');
  resetState();
  const c1 = await run('点歌 光年');
  check(c1.said[0].includes('光年之外'), 'C.1 部分关键词命中', c1.said[0]);
  check(c1.said[0].includes('第1位'), 'C.2 反馈带队列位置', c1.said[0]);
  check(!c1.said[0].includes(' - '), 'C.3 反馈剥掉「歌手 - 」前缀', c1.said[0]);
  check(c1.events === 1, 'C.4 成功时推事件 1 次', `events=${c1.events}`);
  check(sent.some(s => s.startsWith('PLAY ')), 'C.5 空队列点歌立刻起播', sent[0] || '(无)');

  resetState();
  const c6 = await run('点歌 完全不存在的歌名啊');
  check(c6.hit && c6.said[0].includes('没找到'), 'C.6 搜不到给「没找到」', c6.said[0]);
  check(c6.events === 0, 'C.7 搜不到不推事件', `events=${c6.events}`);

  // ================= D. 队列规则 =================
  console.log('\n--- D. 队列规则 ---');
  resetState();
  await run('点歌 稻香', { uid: 2001, uname: '小明' });
  const d1 = await run('点歌 晴天', { uid: 2001, uname: '小明' });
  check(d1.said[0].includes('已经排了'), 'D.1 同一人超 musicUserMax 被拒', d1.said[0]);

  resetState();
  cfg.musicUserMax = 5; cfg.musicUserCooldown = 120;
  await run('点歌 稻香', { uid: 2002, uname: '小红' });
  const d2 = await run('点歌 晴天', { uid: 2002, uname: '小红' });
  check(d2.said[0].includes('冷却中'), 'D.2 观众冷却生效', d2.said[0]);
  cfg.musicUserMax = 1; cfg.musicUserCooldown = 0;

  resetState();
  fillQueue(10);
  const d3 = await run('点歌 循迹', { uid: 3001, uname: '后来人' });
  check(d3.said[0].includes('点歌池满了'), 'D.3 队列满被拒（容量 10）', d3.said[0]);
  check(svc.queue.items.length === 10, 'D.4 队列满时不越界', `size=${svc.queue.items.length}`);

  resetState();
  await run('点歌 稻香', { uid: 3002, uname: '甲' });
  const d5 = await run('点歌 稻香', { uid: 3003, uname: '乙' });
  check(d5.said[0].includes('正在放') || d5.said[0].includes('已经在队列'), 'D.5 重复点同一首被拦', d5.said[0]);

  // ================= D2. 管理员豁免 =================
  console.log('\n--- D2. 管理员点歌豁免 ---');
  resetState();
  cfg.musicUserMax = 1; cfg.musicUserCooldown = 120;
  adminFlag = true;
  await run('点歌 稻香', { uid: 9527, uname: '主播' });
  const d6 = await run('点歌 晴天', { uid: 9527, uname: '主播' });
  check(d6.said[0].includes('点歌成功'), 'D2.1 主播豁免冷却+每人上限', d6.said[0]);
  const d7 = await run('点歌 咏春', { uid: 9527, uname: '主播' });
  check(d7.said[0].includes('点歌成功'), 'D2.2 主播可连续点', d7.said[0]);
  adminFlag = false;
  cfg.musicUserMax = 1; cfg.musicUserCooldown = 0;

  resetState();
  cfg.musicQueueMax = 1;
  adminFlag = true;
  fillQueue(1);
  const d8 = await run('点歌 循迹', { uid: 9527, uname: '主播' });
  check(d8.said[0].includes('点歌池满了'), 'D2.3 主播不豁免队列容量', d8.said[0]);
  adminFlag = false;
  cfg.musicQueueMax = 10;

  // ================= E. 取消点歌 =================
  console.log('\n--- E. 取消自己的点歌 ---');
  resetState();
  const e3 = await run('取消点歌', { uid: 4001, uname: '路人' });
  check(e3.hit && e3.said[0].includes('没有排队'), 'E.1 没排队时取消给提示', e3.said[0]);

  resetState();
  await run('点歌 稻香', { uid: 4100, uname: '起播者' });
  await run('点歌 晴天', { uid: 4101, uname: '甲' });
  await run('点歌 咏春', { uid: 4102, uname: '乙' });
  const e4 = await run('取消点歌', { uid: 4102, uname: '乙' });
  check(e4.hit && e4.said[0] === '已取消点歌', 'E.2 有排队时取消成功', e4.said[0]);
  check(e4.events === 1, 'E.3 取消也推事件（面板同步）', `events=${e4.events}`);
  check(svc.queue.items.map(it => it.uname).join(',') === '甲', 'E.4 只取消自己的，别人的不动',
    `剩余=${svc.queue.items.map(it => it.uname).join(',')}`);
  const e6 = await run('退歌', { uid: 4199, uname: '丙' });
  check(e6.hit && e6.said[0].includes('没有排队'), 'E.5 「退歌」同义识别', e6.said[0]);
  const e7 = await run('不点了', { uid: 4199, uname: '丙' });
  check(e7.hit && e7.said[0].includes('没有排队'), 'E.6 「不点了」同义识别', e7.said[0]);

  // ================= F. 查看队列 =================
  console.log('\n--- F. 查看队列 ---');
  resetState();
  const f1 = await run('我的歌', { uid: 4201, uname: '没排的人' });
  check(f1.hit && f1.said[0].includes('没有排队'), 'F.1 「我的歌」无歌', f1.said[0]);
  resetState();
  await run('点歌 稻香', { uid: 4202, uname: '起播' });
  await run('点歌 晴天', { uid: 4203, uname: '甲' });
  const f2 = await run('我的歌', { uid: 4203, uname: '甲' });
  check(f2.said[0].includes('你排了1首') && f2.said[0].includes('第1位'), 'F.2 「我的歌」报位置', f2.said[0]);
  resetState();
  const f3 = await run('点歌台');
  check(f3.said[0] === '队列是空的', 'F.3 「点歌台」空队列', f3.said[0]);
  resetState();
  await run('点歌 稻香', { uid: 4301, uname: '甲' });
  await run('点歌 晴天', { uid: 4302, uname: '乙' });
  const f4 = await run('点歌台');
  check(f4.said[0].includes('正在放') && f4.said[0].includes('还排了1首'), 'F.4 「点歌台」报当前+排队', f4.said[0]);
  // 暂停中查队列要说「暂停在」
  svc.paused = true;
  const f5 = await run('查看队列');
  check(f5.said[0].includes('暂停在'), 'F.5 暂停中查询说「暂停在」', f5.said[0]);
  svc.paused = false;

  // ================= G. 权限矩阵 =================
  console.log('\n--- G. 权限矩阵（拒绝时不执行动作）---');
  resetState();
  await run('点歌 稻香', { uid: 5001, uname: '甲' });
  await run('点歌 晴天', { uid: 5002, uname: '乙' });
  const curBefore = svc.queue.current && svc.queue.current.track.title;

  permResult = false;
  permCalls = [];   // v5.0：点歌也走矩阵了，上面两次点歌会留下 add 记录，先清掉再数
  const g1 = await run('切歌', { uid: 5002, uname: '乙' });
  check(g1.hit && g1.said[0].includes('切歌权限'), 'G.1 无权限切歌被拒', g1.said[0]);
  check(svc.queue.current && svc.queue.current.track.title === curBefore, 'G.2 被拒时不动当前曲', `仍为 ${curBefore}`);
  check(permCalls.length === 1 && permCalls[0].action === 'skip', 'G.3 走的是 skip 权限位', JSON.stringify(permCalls[0]));

  permCalls = [];
  const g4 = await run('暂停音乐', { uid: 5002, uname: '乙' });
  check(g4.hit && g4.said[0].includes('暂停权限'), 'G.4 无权限暂停被拒', g4.said[0]);
  check(permCalls[0] && permCalls[0].action === 'pause', 'G.5 走的是 pause 权限位', JSON.stringify(permCalls[0]));

  permCalls = [];
  const g6 = await run('播放音乐', { uid: 5002, uname: '乙' });
  check(g6.hit && g6.said[0].includes('暂停权限'), 'G.6 播放音乐共用 pause 权限位', g6.said[0]);
  check(permCalls[0] && permCalls[0].action === 'pause', 'G.7 继续也判 pause', JSON.stringify(permCalls[0]));

  permCalls = [];
  const g8 = await run('清空队列', { uid: 5002, uname: '乙' });
  check(g8.hit && g8.said[0].includes('清空队列权限'), 'G.8 无权限清空被拒', g8.said[0]);
  check(permCalls[0] && permCalls[0].action === 'clear', 'G.9 走的是 clear 权限位', JSON.stringify(permCalls[0]));
  check(svc.queue.items.length === 1, 'G.10 被拒时队列不变', `size=${svc.queue.items.length}`);

  // 有权限时正常执行
  resetState();
  await run('点歌 稻香', { uid: 5100, uname: '甲' });
  await run('点歌 晴天', { uid: 5101, uname: '乙' });
  permResult = true;
  const g11 = await run('切歌', { uid: 5101, uname: '乙' });
  check(g11.said[0] === '切歌', 'G.11 有权限时切歌执行', g11.said[0]);
  // 此刻队列已空（唯一待播刚被切上来）→ 再切只提示，不停当前曲
  const g11b = await run('切歌', { uid: 5101, uname: '乙' });
  check(g11b.said[0] === '队列暂时没有歌曲', 'G.11b 队列空时切歌提示「队列暂时没有歌曲」', g11b.said[0]);
  check(!!svc.queue.current && svc.playing === true, 'G.11c 队列空时切歌不停当前曲',
    `current=${svc.queue.current ? svc.queue.current.track.title : '空'} playing=${svc.playing}`);
  const g12 = await run('清空队列', { uid: 5101, uname: '乙' });
  check(g12.said[0].includes('已清空') || g12.said[0].includes('本来就是空'), 'G.12 有权限时清空执行', g12.said[0]);

  // 删歌只认管理员（不走矩阵）
  resetState();
  await run('点歌 稻香', { uid: 5200, uname: '甲' });
  await run('点歌 晴天', { uid: 5201, uname: '乙' });
  permCalls = [];
  const g13 = await run('删歌 1', { uid: 5201, uname: '乙' });
  check(g13.said[0].includes('只有房管'), 'G.13 删歌不走矩阵、只认管理员', g13.said[0]);
  check(permCalls.length === 0, 'G.14 删歌不触发矩阵判定', `calls=${permCalls.length}`);

  // 点歌权限（v5.0，少爷要求加的第 5 行矩阵）
  resetState();
  permResult = false; permCalls = [];
  const gAddA = await run('点歌 稻香', { uid: 7001, uname: '丙' });
  check(gAddA.hit && gAddA.said[0].includes('点歌权限'), 'G.14a 无点歌权限被拒', gAddA.said[0]);
  check(permCalls[0] && permCalls[0].action === 'add', 'G.14b 走的是 add 权限位（不串到 skip/volume）', JSON.stringify(permCalls[0]));
  check(svc.queue.items.length === 0 && !svc.queue.current, 'G.14c 被拒时没入队', `size=${svc.queue.items.length}`);

  permResult = true; permCalls = [];
  const gAddB = await run('点歌 稻香', { uid: 7001, uname: '丙' });
  check(gAddB.said[0].includes('点歌成功'), 'G.14d 有权限时正常点歌', gAddB.said[0]);
  // 上面那首直接成了 current，队列是空的；再点一首让「删歌 1」有目标
  await run('点歌 晴天', { uid: 7002, uname: '丁' });
  adminFlag = true;
  const g15 = await run('删歌 1', { uid: 9527, uname: '主播' });
  check(g15.said[0] === '已删除第1首', 'G.15 管理员删歌成功', g15.said[0]);
  adminFlag = false;

  // ================= H. 暂停/继续实际动作 =================
  console.log('\n--- H. 暂停与继续的实际动作 ---');
  resetState();
  await run('点歌 稻香', { uid: 5300, uname: '甲' });
  check(svc.playing === true, 'H.1 点歌后进入播放态');
  const h2 = await run('暂停音乐');
  check(h2.said[0] === '已暂停' && svc.paused === true, 'H.2 「暂停音乐」生效', `${h2.said[0]} paused=${svc.paused}`);
  check(sent.includes('PAUSE'), 'H.3 向播放器下发了 PAUSE', sent.join(','));
  const h4 = await run('播放音乐');
  check(h4.said[0] === '继续播放' && svc.paused === false, 'H.4 「播放音乐」生效', `${h4.said[0]} paused=${svc.paused}`);
  check(sent.includes('RESUME'), 'H.5 向播放器下发了 RESUME', sent.join(','));

  resetState();
  const h6 = await run('暂停音乐');
  check(h6.said[0].includes('没有在放的歌'), 'H.6 没播放时暂停给提示', h6.said[0]);

  // ================= H2. 音量口令实际动作 =================
  console.log('\n--- H2. 音量口令（每次 ±10%）---');
  resetState();
  vol = 80;
  const h7 = await run('音乐大声点');
  check(h7.said[0] === '音量90%' && vol === 90, 'H2.1 音乐大声点 +10%', `${h7.said[0]} vol=${vol}`);
  check(sent.includes('VOLUME 90'), 'H2.2 下发了 VOLUME 90', sent.join(','));
  const h8 = await run('音乐小声点');
  check(h8.said[0] === '音量80%' && vol === 80, 'H2.3 音乐小声点 -10%', `${h8.said[0]} vol=${vol}`);

  vol = 95;
  const h9 = await run('音乐大声点');
  check(vol === 100 && h9.said[0] === '音量100%', 'H2.4 95 → 100 不越界', `vol=${vol} ${h9.said[0]}`);
  const h10 = await run('音乐大声点');
  check(vol === 100 && h10.said[0].includes('已经最大'), 'H2.5 已满再加大给提示、不刷屏', h10.said[0]);

  vol = 5;
  const h11 = await run('音乐小声点');
  check(vol === 0 && h11.said[0] === '音量0%', 'H2.6 5 → 0 不越界', `vol=${vol} ${h11.said[0]}`);
  const h12 = await run('音乐小声点');
  check(vol === 0 && h12.said[0].includes('已经最小'), 'H2.7 已归零再减小给提示', h12.said[0]);

  // 权限：音量口令走独立的 volume 权限位
  resetState();
  permResult = false;
  const h13 = await run('音乐大声点', { uid: 6001, uname: '路人' });
  check(h13.said[0].includes('调音量的权限'), 'H2.8 无权限调音量被拒', h13.said[0]);
  check(permCalls[0] && permCalls[0].action === 'volume', 'H2.9 走的是 volume 权限位（不串到 pause/skip）', JSON.stringify(permCalls[0]));
  check(vol === 80 && !sent.some(s => s.startsWith('VOLUME')), 'H2.10 被拒时音量不动、不下发指令', `vol=${vol}`);

  // 暂停状态下也能调音量（音量是设备属性，不该被"没在放歌"卡住）
  resetState();
  await run('点歌 稻香', { uid: 6100, uname: '甲' });
  await run('暂停音乐');
  sent = [];
  const h14 = await run('音乐大声点');
  check(h14.said[0] === '音量90%' && sent.includes('VOLUME 90'), 'H2.11 暂停中也能调音量', `${h14.said[0]} ${sent.join(',')}`);

  // 没播放任何歌时也能调音量（冷场时观众喊小声点不该被拒）
  resetState();
  sent = [];
  const h15 = await run('音乐小声点');
  check(h15.said[0] === '音量70%' && sent.includes('VOLUME 70'), 'H2.12 没在播放也能调音量', `${h15.said[0]} ${sent.join(',')}`);

  // 音量口令不受 point/queue 规则影响（不该被冷却拦住）
  resetState();
  cfg.musicUserCooldown = 600;
  await run('点歌 稻香', { uid: 6200, uname: '甲' });
  const h16 = await run('音乐大声点', { uid: 6200, uname: '甲' });
  check(h16.said[0] === '音量90%', 'H2.13 音量口令不吃点歌冷却', h16.said[0]);
  cfg.musicUserCooldown = 0;

  // ---- 绝对值口令（v5.0）：歌曲音量50 ----
  resetState();
  vol = 40; sent = [];
  const h17 = await run('音量50');
  check(h17.said[0] === '音量50%' && vol === 50, 'H2.14 音量50 → 直接设为 50%', `${h17.said[0]} vol=${vol}`);
  check(sent.includes('VOLUME 50'), 'H2.15 下发了 VOLUME 50', sent.join(','));

  const h18 = await run('音量 20');
  check(h18.said[0] === '音量20%' && vol === 20, 'H2.16 「音量 20」（带空格）也认', `${h18.said[0]} vol=${vol}`);
  // 只留「音量N」一种写法：带歌名/音乐前缀的不再当绝对值口令（少爷要求口令统一）
  check(match(dm('音乐音量20')) === null && match(dm('歌曲音量20')) === null,
    'H2.16b 「音乐音量20」「歌曲音量20」不再认');

  const h19 = await run('音量150');
  check(vol === 100 && h19.said[0] === '音量100%', 'H2.17 超过 100 按 100 处理', `vol=${vol} ${h19.said[0]}`);

  const h20 = await run('音量100');
  check(h20.said[0].includes('已经是') && vol === 100, 'H2.18 已是目标值给提示、不空转', h20.said[0]);

  const h21 = await run('音量0');
  check(vol === 0 && h21.said[0] === '音量0%', 'H2.19 可以设为 0', `vol=${vol} ${h21.said[0]}`);

  // ---- 措辞（v5.0 收口）：只剩「音乐小声点」「音乐大声点」
  vol = 50; sent = [];
  const h22 = await run('音乐小声点');
  check(h22.said[0] === '音量40%' && vol === 40, 'H2.20 「音乐小声点」生效', `${h22.said[0]} vol=${vol}`);
  const h23 = await run('音乐大声点');
  check(h23.said[0] === '音量50%' && vol === 50, 'H2.21 「音乐大声点」生效', `${h23.said[0]} vol=${vol}`);
  // 收口后旧说法必须失效（面板气泡上也不会再出现这些词）
  check(['大声点', '小声点', '声音大点', '响一点', '轻一点', '音量加', '音量减']
    .every(t => match(dm(t)) === null), 'H2.21b 旧音量说法全部失效（含裸的 大声点/小声点）');

  // ---- 绝对值口令同样走 volume 权限位 ----
  permResult = false; permCalls = []; vol = 50; sent = [];
  const h24 = await run('音量80', { uid: 6301, uname: '路人' });
  check(h24.said[0].includes('调音量的权限'), 'H2.22 无权限用绝对值口令被拒', h24.said[0]);
  check(permCalls[0] && permCalls[0].action === 'volume', 'H2.23 绝对值口令走 volume 权限位', JSON.stringify(permCalls[0]));
  check(vol === 50 && !sent.some(s => s.startsWith('VOLUME')), 'H2.24 被拒时音量不动、不下发指令', `vol=${vol}`);
  permResult = true;

  // ================= I. 主口令表 =================
  console.log('\n--- I. 主口令识别（v5.0 收口：每操作只留主口令）---');
  const ALIAS = [
    // 暂停/继续：只剩「暂停音乐」「播放音乐」两个主口令
    ['暂停音乐', 'pause'], ['暫停音樂', 'pause'],
    ['播放音乐', 'resume'], ['播放音樂', 'resume'],
    // 切歌：只剩「切歌」
    ['切歌', 'skip'],
    // 清空：只剩「清空队列」
    ['清空队列', 'clear'], ['清空佇列', 'clear'],
    // 其余指令（不在 5 个权限行里，本次没动）
    ['取消点歌', 'cancel'], ['取消點歌', 'cancel'], ['退歌', 'cancel'], ['不点了', 'cancel'],
    ['点歌台', 'queue'], ['查看队列', 'queue'], ['我的歌', 'queue'], ['歌单', 'queue'],
    ['删歌 2', 'remove'], ['刪歌 3', 'remove'], ['删掉 4', 'remove'],
    // 音量：加减只剩「音乐大声点」「音乐小声点」
    ['音乐大声点', 'volUp'], ['音樂大聲點', 'volUp'],
    ['音乐小声点', 'volDown'], ['音樂小聲點', 'volDown'],
    ['音量50', 'volSet'], ['音量0', 'volSet'], ['音量100', 'volSet'],
    // 点歌：只剩「点歌 + 歌名」
    ['点歌 稻香', 'add'], ['點歌 稻香', 'add'],
  ];
  let aliasBad = [];
  for (const [text, expect] of ALIAS) {
    const m = match(dm(text));
    if (!m || m.action !== expect) aliasBad.push(`${text}→${m ? m.action : 'null'}（期望 ${expect}）`);
  }
  check(aliasBad.length === 0, `I.1 ${ALIAS.length} 条主口令全部识别正确`, aliasBad.join(' | ') || '全部正确');

  // ★v5.0 反向断言：删掉的旧别名必须不再被当成指令★
  // 这条比正向表更重要 —— 只测"新口令能用"，测不出"旧口令是不是真的删了"。
  // 删不干净的症状：观众打「下一首」还是被吃成指令、不朗读，但面板上根本看不到这个词。
  const REMOVED = [
    '暂停', '暫停', '暂停一下', '暂停播放', '停止', '停止播放', '停止音乐',
    '继续播放', '播放', '恢复', '恢复播放', '接着放',
    '下一首', '下一曲', '跳过', '换一首',
    '清除队列', '清空歌单', '清空', '清除', '全部清空', '停止点歌',
    '音量加', '音量＋', '加音量', '减音量', '调大音量', '调小音量',
    '大声点', '小声点', '大声一点', '小声一点', '响一点', '轻一点',
    '点播 稻香',
  ];
  const stillHit = REMOVED.filter(t => match(dm(t)) !== null);
  check(stillHit.length === 0, `I.2 已删掉的 ${REMOVED.length} 条旧别名不再识别`,
    stillHit.length ? '还能命中：' + stillHit.join(' / ') : '全部已失效');

  // ================= J. 服务不可用 =================
  console.log('\n--- J. 服务不可用 ---');
  const j1 = createMusicCommand({ getService: () => null, isAdmin: () => false, canOperate: async () => true, say: () => {}, log: () => {} });
  const jm = j1.match(dm('点歌 稻香'));
  const jr = jm ? await j1.run(jm, dm('点歌 稻香'), () => {}) : false;
  check(jr === false, 'J.1 音乐服务为 null 时不崩、返回 false');
  check(match(dm('点歌 稻香')) !== null, 'J.2 纯 match 不依赖服务实例');

  // ================= K. server.js 接线静态检查 =================
  console.log('\n--- K. server.js 接线（静态断言，防后续重构改回去）---');
  const idxCmd = SERVER_JS.indexOf('handleMusicCommand(ev, pushEvent)) return');
  const idxRead = SERVER_JS.indexOf("if (!state.cfg.readDanmaku)");
  check(idxCmd > 0 && SERVER_JS.includes('state.cfg.musicEnabled &&'), 'K.1 指令拦截带 musicEnabled 开关');
  check(idxCmd > 0 && idxRead > 0 && idxCmd < idxRead, 'K.2 指令拦截在朗读开关之前', `cmd@${idxCmd} < read@${idxRead}`);
  check(SERVER_JS.includes("pushSpeech(text, 'music', '')"), 'K.3 指令反馈用 kind=music');
  check(/kind !== 'test' && kind !== 'music'/.test(SERVER_JS), 'K.4 字数限制豁免 music');
  check(SERVER_JS.includes("require('./lib/music-command')"), 'K.5 已引用指令模块');
  check(CMD_JS.includes('bypass: admin') && SERVER_JS.includes('isAdmin: isMusicAdmin'), 'K.6 点歌透传管理员豁免');
  check(['musicPermAdd', 'musicPermSkip', 'musicPermPause', 'musicPermClear', 'musicPermVolume'].every(k => SERVER_JS.includes(k)), 'K.7 五个权限矩阵字段存在');
  // v5.0：提示音拆成功/失败两个开关，musicSay 必须按 kind 分流（旧总开关只留迁移用）
  check(SERVER_JS.includes('musicTtsOk') && SERVER_JS.includes('musicTtsFail'),
    'K.7b 提示音两开关字段存在（musicTtsOk / musicTtsFail）');
  check(/kind === 'fail'\s*\?\s*state\.cfg\.musicTtsFail/.test(SERVER_JS),
    'K.7c musicSay 按 kind 分流到失败/成功开关');
  check(/SENSITIVE_FIELDS = \[[^\]]*'musicOpPassword'/.test(SERVER_JS), 'K.8 面板口令列入不落盘字段');
  // P2-1：case 迁移为路由表 wsRoute(...) —— 锚点同步，意图不变（WS 暂停/继续路由已登记）
  check(SERVER_JS.includes("wsRoute('musicPause'") && SERVER_JS.includes("wsRoute('musicResume'"), 'K.9 WS 暂停/继续接口存在');
  check(SERVER_JS.includes('PANEL_OP_TYPES') && SERVER_JS.includes('panelOpAllowed'), 'K.10 面板操作鉴权存在');
  // 音量口令的接线：getVolume/setVolume 必须传给指令模块，否则指令拿到恒 0 / 改了不生效
  check(SERVER_JS.includes('getVolume: () => state.cfg.musicVolume') && SERVER_JS.includes('setVolume: v => applyMusicVolume(v)'), 'K.11 音量钩子已接线');
  check(SERVER_JS.includes('function applyMusicVolume'), 'K.12 applyMusicVolume 收口函数存在');
  // DM_SAVE_DIR：测试隔离，别再往真实 save/config.json 写静音配置
  check(SERVER_JS.includes('process.env.DM_SAVE_DIR'), 'K.13 支持 DM_SAVE_DIR 隔离配置目录');
  // ★回归锁★ 曾经 CONFIG_PATH 单独硬编码成 __dirname/save/config.json，
  // 于是 SAVE_DIR 被覆盖了配置照样写真实目录（隔离形同虚设）。必须只有 SAVE_DIR 一个真相来源。
  check(SERVER_JS.includes("const CONFIG_PATH = path.join(SAVE_DIR, 'config.json')"),
    'K.14 CONFIG_PATH 从 SAVE_DIR 派生（唯一真相来源）');
  check(!/CONFIG_PATH\s*=\s*path\.join\(__dirname/.test(SERVER_JS),
    'K.15 CONFIG_PATH 不许硬编码 __dirname');
  // ★同一个坑的第二处★（v5.0）：歌库路径原先走 MusicService 默认值
  // path.join(root,'save','music-library.json')，root=__dirname → 绕过 DM_SAVE_DIR，
  // 端到端测试的「清空歌库 + 导入测试曲」直接把用户真实歌库冲成 3 首临时曲。
  // 必须显式传 storePath 且从 SAVE_DIR 派生，否则隔离永远是假的。
  check(SERVER_JS.includes("storePath: path.join(SAVE_DIR, 'music-library.json')"),
    'K.16 歌库 storePath 从 SAVE_DIR 派生（否则测试会冲掉真实歌库）');
  // ★回归锁★ oldMusicVolume / oldMusicEnabled 必须在 Object.assign 之前取。
  // 曾经写在下面点歌机兜底里，那时新值已合并 → 取到的"旧值"就是新值 → diff 永远相等
  // → 面板拖音乐音量/切点歌开关只写 config.json、从不通知播放进程（弹幕口令走别路所以没事）。
  // ★v6.3（P0-3）锚点有两个写法★ 加 musicDir 时为了"先校验再落地"，
  // 合并语句从 `Object.assign(state.cfg, msg.cfg || {})` 改成了 `Object.assign(state.cfg, cfgIn)`
  // —— 不先把 musicDir 从句子里剥出去，非法路径就会在未校验时先进内存。
  // 改完后这条回归锁当场变红（找不到 `msg.cfg` → 索引 -1）。
  // **要守的行为一点没变**（旧值必须在合并之前取），所以这里两个锚点都认，取靠前的那个，
  // 而不是把断言删掉或放松 —— 删了这条锁，v5.0 那个"拖音量不下发"的 bug 就会悄悄回来。
  const idxCfgAssign = (() => {
    const a = SERVER_JS.indexOf('Object.assign(state.cfg, msg.cfg');
    const b = SERVER_JS.indexOf('Object.assign(state.cfg, cfgIn');
    if (a < 0) return b;
    if (b < 0) return a;
    return Math.min(a, b);
  })();
  const idxOldMv = SERVER_JS.indexOf('const oldMusicVolume = state.cfg.musicVolume');
  check(idxCfgAssign > 0 && idxOldMv > 0 && idxOldMv < idxCfgAssign,
    'K.17 oldMusicVolume 在 Object.assign 之前取（否则面板音量永远不下发）',
    `old@${idxOldMv} assign@${idxCfgAssign}`);
  // ★回归锁★（v5.2）凡是 spawn server.js 的脚本都必须设 DM_SAVE_DIR。
  // 2026-11-24 实测踩到：tools/test-e2e-room.js 只设了 PORT 没设 DM_SAVE_DIR，
  // 跑一次房间诊断就直接读写真·save/config.json（mtime 变、内容看着都是自己的设置，
  // 极难判断是测试污染还是自己改的，排查了很久）。这条锁把「起服务的脚本」全扫一遍。
  const spawnServerFiles = [];
  const unisolated = [];
  const spawnRe = /spawn(?:Sync)?\s*\([\s\S]{0,200}?['"]server\.js['"]/;
  for (const f of fs.readdirSync(__dirname).filter(x => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
    if (!spawnRe.test(src)) continue;
    spawnServerFiles.push(f);
    if (!src.includes('DM_SAVE_DIR')) unisolated.push(f);
  }
  check(spawnServerFiles.length >= 4,
    'K.18 扫到所有起服务的脚本（>=4 个）', spawnServerFiles.join(', '));
  check(unisolated.length === 0,
    'K.19 起服务的脚本都设了 DM_SAVE_DIR（不写真实 save/）',
    unisolated.length ? '⚠ 未隔离: ' + unisolated.join(', ') : spawnServerFiles.length + ' 个全隔离');

  // ★v5.2 在线回落优化回归锁（2026-11-27）★
  // 这四个都是"性能/健壮性"的锁，行为看起来没变，但退回去就会重新变成隐性故障，
  // 所以用静态锁钉住（这类问题现场极难复现：要么白下流量，要么卡死几分钟）。
  // ① 预检必须在联网下载之前 —— 否则观众冷却中也要先下完整首歌再被拒
  const idxPre = SERVER_JS.indexOf('musicService.precheck(');
  const idxResolve = SERVER_JS.indexOf('onlineMusic.resolveSong(');
  check(idxPre > 0 && idxResolve > 0 && idxPre < idxResolve,
    'K.22a 回落先预检再下载（precheck 在 resolveSong 之前）',
    `precheck@${idxPre} resolve@${idxResolve}`);
  // ② 回落到常规源这一步必须排在 B 站之后（少爷 2026-11-27 定：B 站优先）
  const idxBiliKw = SERVER_JS.indexOf('biliMusic.search(kw,');
  check(idxBiliKw > 0 && idxBiliKw < idxResolve,
    'K.22b B 站优先（bili 搜索在常规源之前）',
    `bili@${idxBiliKw} resolve@${idxResolve}`);
  // ③ 总预算：各层超时叠加最坏 7 分钟，没有硬预算就会把 dmFallbackBusy 挂死
  check(SERVER_JS.includes('DM_FALLBACK_BUDGET_MS') && /Promise\.race\(\s*\[/.test(SERVER_JS),
    'K.22c 回落有总预算（Promise.race，不会挂几分钟）');
  // ④ 超时后的取消标记：否则"已播报超时放弃"之后底层下载完成又偷偷入队
  check(SERVER_JS.includes('token.cancelled'),
    'K.22d 超时置取消标记（防放弃后又入队）');
  // ⑤ 在飞数上界：超时只放弃等结果，底层下载仍在跑，必须单独计数兜住
  check(SERVER_JS.includes('DM_FALLBACK_MAX_INFLIGHT'),
    'K.22e 后台在飞下载有上界（防反复超时堆一串）');
  // ⑥ 黑名单关键词预筛：命中就别搜别下
  check(SERVER_JS.includes('function dmBlockedByKeyword') && SERVER_JS.includes('dmBlockedByKeyword(kw)'),
    'K.22f 黑名单关键词下载前预筛');

  // ★v5.3 点歌来源本地/在线分开（少爷 2026-11-27 要求）★
  // ① 服务端必须真的把开关注入指令层，否则面板勾了不生效（界面上"看着关了"但照样搜本地）
  check(SERVER_JS.includes('isLocalEnabled: () => state.cfg.musicLocalEnabled !== false'),
    'K.23a 把「本地歌库」开关注入指令层');
  // ② ★默认值必须是 true★ 升级不能悄悄改变老行为（老用户本地歌还是要先搜本地）
  check(SERVER_JS.includes('musicLocalEnabled: true'),
    'K.23b musicLocalEnabled 默认开（升级不改老行为）');
  // ③ 指令层：本地关时必须跳过 search，而不是搜完了再丢结果（否则等于没关，还白耗一次遍历）
  check(CMD_JS.includes('const hits = localOn ? svc.search(kw, 1) : []'),
    'K.23c 本地关 → 根本不调 svc.search');
  // ④ 本地关 + 在线也不可用时说法必须换（不能再说"没找到"，那是假话）
  check(CMD_JS.includes("'点歌暂时用不了'"),
    'K.23d 本地关且在线不可用 → 说「点歌暂时用不了」');
  // ⑤ 面板接线三件套齐了才算完整（缺一个就是"勾了不保存"或"刷新后回弹"）
  check(INDEX_HTML.includes('id="swLocal"')
    && INDEX_HTML.includes("musicLocalEnabled: $('swLocal')")
    && /classList\.toggle\('on', cfg\.musicLocalEnabled !== false\)/.test(INDEX_HTML),
    'K.23e 面板开关：HTML + sendConfig + applyCfg 三处齐全');
  // ⑥ 缺了点击绑定 = 开关是个死疙瘩（点不动），这条最容易在复制粘贴时漏
  check(INDEX_HTML.includes("$('swLocal').addEventListener('click'"),
    'K.23f 面板开关有点击绑定');

  // ---------------- K.24 失败原因对观众友好化（v5.4）----------------
  // 少爷 2026-11-30：点歌失败时 reason 会原样念给观众，而里面可能带 code=-352 这种技术串。
  console.log('\n[K.24] 失败原因对观众友好化');
  {
    const { audienceReason } = require('../lib/music-command.js');
    const FAIL_TXT = '这首没找到，换一首试试';
    const TECH_CASES = [
      'B 站搜索返回 code=-352 请求被拦截',
      'playurl code=87008 需要登录，账号 Cookie 缺失或失效',
      'B 站搜索异常: fetch failed',
      '取链异常: timeout',
      'search 返回非 JSON（<html>）',
      'http 403',
      '音源宿主未启动',   // 洛雪宿主挂了时会出现
    ];
    const keptOk = TECH_CASES.filter(x => audienceReason(x) === FAIL_TXT);
    check(keptOk.length === TECH_CASES.length, 'K.24a 技术话术全部换成「这首没找到」',
      `${keptOk.length}/${TECH_CASES.length}`);

    // ★反向锁定★ 正常话术不能被误伤 —— 这几句是观众天天听的
    const NORMAL_CASES = [
      '没找到这歌',
      '你还在冷却，等 120 秒',      // 含三位数字 120，不能被当错误码
      '正在找上一首，稍等一下再点',
      '网上找歌超时了，换一首再点',
      '点歌暂时用不了',
      '你已经排了 1 首，等唱完再点',
    ];
    const wrong = NORMAL_CASES.filter(x => audienceReason(x) !== x);
    check(!wrong.length, 'K.24b 正常话术原样保留（不误伤）',
      wrong.length ? wrong.map(x => `「${x}」→「${audienceReason(x)}」`).join(' ; ') : `${NORMAL_CASES.length} 例`);

    check(audienceReason('') === '没找到这歌' && audienceReason(null) === '没找到这歌',
      'K.24c 空原因兜底成「没找到这歌」');
    check(audienceReason('这条原因特别特别特别长长了超过二十八个字观众听完前面就忘了后面') === FAIL_TXT,
      'K.24d 超长原因也换成短话术（观众记不住）');
  }

  // ★v5.0 回归锁：闪避等级固定 4%★
  // 少爷定的是"固定减小、不做选项"。所以三处默认值必须一致，且 duck() 不许再去读 cfg ——
  // 一读 cfg，老 config.json 里存的旧默认 15 就会悄悄盖掉新行为，而且面板没控件、用户根本改不了。
  check(/const DEFAULT_DUCK = 4\b/.test(SVC_JS), 'K.18a 服务端 DEFAULT_DUCK = 4');
  check(/^DEFAULT_DUCK = 4\b/m.test(PLAYER_PY), 'K.18b 播放器 DEFAULT_DUCK = 4（两边必须一致）');
  // 注意：必须剥掉行注释再判 —— 防踩"注释里写了 getCfg().musicDuckLevel"这种自伤
  // （第一版就栽在这：说明性注释把断言自己触发了，白白多一轮排查）
  const SVC_CODE = SVC_JS.replace(/^\s*\/\/.*$/gm, '');
  check(!/getCfg\(\)\.musicDuckLevel/.test(SVC_CODE) && /_send\('DUCK ' \+ DEFAULT_DUCK\)/.test(SVC_CODE),
    'K.18c duck() 只认常量、不再读 cfg.musicDuckLevel（防旧存档 15 盖掉新行为）');

  // ★v5.0 回归锁：语速偏移必须走 speechRate() 单一出口★
  // 「音乐在放时语速 +15」如果分散在合成与 SAPI 兜底各写一遍，早晚漏一处 → 表现为
  // "晓晓音色加快了、系统语音没加快"，极难察觉。所有取语速的地方都必须过 speechRate()。
  check(SERVER_JS.includes('function speechRate()'), 'K.19a speechRate() 单一出口存在');
  check(!/rate:\s*state\.cfg\.rate/.test(SERVER_JS),
    'K.19b 没有残留直接用 state.cfg.rate 的地方（否则漏掉那条路径就不加速）',
    (SERVER_JS.match(/rate:\s*state\.cfg\.rate/g) || []).length + ' 处残留');
  check((SERVER_JS.match(/rate:\s*speechRate\(\)/g) || []).length >= 3,
    'K.19c 合成/SAPI 兜底（≥3 处）都走 speechRate()',
    (SERVER_JS.match(/rate:\s*speechRate\(\)/g) || []).length + ' 处');
  // 语速偏移必须与"音乐在播"绑定 —— 无条件加 15 等于偷偷改全局语速，跟需求无关
  const srBody = (SERVER_JS.match(/function speechRate\(\)\s*\{[\s\S]*?\n\}/) || [''])[0];
  check(/if \(!musicPlaying\) return b;/.test(srBody) && /return b \+ MUSIC_SPEECH_RATE_BOOST;/.test(srBody),
    'K.19d 语速偏移只在音乐真正播放时生效（不是无条件全局加速）',
    srBody ? '函数体已检查' : '没找到 speechRate 函数体');

  // ★v5.0 回归锁：权限矩阵 5 个操作各有一个问号气泡，里面写着该操作对口令★
  // 少爷明确要求「非粉丝后面加上问号气泡，里面写上对应操作口令」。这属于体验性内容，
  // 重构表格时最容易被当成冗余删掉，所以用断言钉死：每个操作必须跟着一个 data-tip。
  const PERM_ROWS = ['点歌', '切歌', '暂停播放', '清空队列', '调音量'];
  const permBlock = (INDEX_HTML.match(/操作权限[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/) || [''])[0];
  const tips = (permBlock.match(/class="info" data-tip="([^"]*)"/g) || []);
  check(tips.length === 5, 'K.20a 权限矩阵有 5 个问号气泡', `实际 ${tips.length} 个`);
  check(PERM_ROWS.every(r => permBlock.includes('>' + r + '</span>')) === true,
    'K.20b 5 个操作行都在（点歌/切歌/暂停播放/清空队列/调音量）');
  // 气泡内容必须真的写了口令关键词（不是只有一句"这个开关管权限"）
  // v5.0 收口后气泡只写主口令，所以这里断言的就是面板上能看到的字
  check(/data-tip="点歌\+歌名"/.test(permBlock) &&
        /data-tip="切歌"/.test(permBlock) &&
        /data-tip="暂停音乐、播放音乐"/.test(permBlock) &&
        /data-tip="清空队列"/.test(permBlock) &&
        /data-tip="音量50、音乐大声点、音乐小声点"/.test(permBlock),
    'K.20c 气泡只写主口令（点歌+歌名 / 切歌 / 暂停音乐、播放音乐 / 清空队列 / 音量50、音乐大声点、音乐小声点）');
  // data-tip 里的引号必须全角，半角会把属性截断（本项目老坑）
  check(!/data-tip="[^"]*["']/.test(permBlock.replace(/data-tip="[^"]*"/g, '')),
    'K.20d 气泡文本里没有半角引号截断属性');

  // ★v5.0 回归锁：闪避恢复不许再依赖 playing★
  // 真 bug：unduck() 曾以 `if (!this.playing) return false` 开头。
  // 语音闪避中歌自然播完 → playing=false → UNDUCK 永不发出 → 播放器卡在 4% 静音态。
  const unduckBody = (SVC_JS.match(/unduck\(immediate\)\s*\{[\s\S]*?\n  \}/) || [''])[0];
  const unduckCode = unduckBody.replace(/^\s*\/\/.*$/gm, '');
  check(/this\.ducked/.test(unduckCode) && !/if \(!this\.playing\) return false/.test(unduckCode),
    'K.21a unduck 用 ducked 标志判断，不再看 playing');
  check(/this\.ducked = true/.test(SVC_JS.match(/duck\(\)\s*\{[\s\S]*?\n  \}/) || ['']),
    'K.21b duck() 会置 ducked 标志');
  check(/op == 'STOP'[\s\S]{0,400}_state\['ducking'\] = False/.test(PLAYER_PY),
    'K.21c 播放器收到 STOP 时清掉闪避态（双保险）');

  // ---------------- 收尾 ----------------
  try { svc.dispose(); } catch (e) {}
  fs.rmSync(TMPROOT, { recursive: true, force: true });

  console.log('\n' + '='.repeat(78));
  console.log(`结果：${PASS} 通过 / ${FAIL} 失败 / 共 ${PASS + FAIL}`);
  if (FAIL) console.log('失败用例：' + fails.join(' | '));
  console.log('='.repeat(78));
  process.exit(FAIL ? 1 : 0);
})().catch(e => {
  console.error('测试异常：', e);
  process.exit(2);
});
