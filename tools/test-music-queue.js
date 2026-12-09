/**
 * 点歌队列测试 · 真实曲目（点歌机 P1）
 */
const fs = require('fs');
const path = require('path');
const { MusicLibrary } = require('../lib/music-library.js');
const { MusicQueue, DEFAULT_CFG } = require('../lib/music-queue.js');

const MUSIC_DIR = require('./_music-dir.js').MUSIC_DIR;   // ★v5.1 统一解析，别再硬编码★
const TMP_STORE = path.join(__dirname, '..', 'save', 'tmp', '_test-music-queue-lib.json');

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(46)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(46)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);

// 可动态改的配置
let cfg = Object.assign({}, DEFAULT_CFG);
const q = new MusicQueue(() => cfg);

// 真实曲目
const lib = new MusicLibrary(TMP_STORE);
lib.importFolder(MUSIC_DIR);
const T = lib.tracks;
if (T.length < 5) { console.log('曲目不足，退出'); process.exit(1); }

const reset = (patch) => {
  cfg = Object.assign({}, DEFAULT_CFG, patch || {});
  q.items = [];
  q.current = null;
  q.lastByUser.clear();
  q.lastPlay.clear();
};

console.log('='.repeat(80));
console.log('点歌队列测试 · 真实曲目');
console.log(`已加载 ${T.length} 首真实曲目`);
console.log('='.repeat(80));

// ============ A 基本流程 ============
console.log('\n[A] 基本入队/出队');
reset({ musicUserCooldown: 0, musicUserMax: 99 });

const e1 = q.enqueue(T[0], { uid: 1001, uname: '观众A' });
check(e1.ok && e1.position === 1, 'A1 首个人队', `position=${e1.position} 「${T[0].title}」`);

const e2 = q.enqueue(T[1], { uid: 1002, uname: '观众B' });
check(e2.ok && e2.position === 2, 'A2 第二个人队', `position=${e2.position}`);

const n1 = q.next();
check(n1 && n1.track.id === T[0].id, 'A3 next 取出第一首', `「${n1.track.title}」`);
check(q.items.length === 1, 'A4 取出后队列剩 1', `size=${q.items.length}`);

const e3 = q.enqueue(T[2], { uid: 1003, uname: '观众C' });
check(e3.ok && e3.position === 3, 'A5 播放中入队位置要+1', `position=${e3.position}`);

q.finished();
const n2 = q.next();
check(n2 && n2.track.id === T[1].id, 'A6 播完后取到下一首', `「${n2.track.title}」`);

// ============ B 容量与限流 ============
console.log('\n[B] 容量与限流');
reset({ musicQueueMax: 3, musicUserCooldown: 0, musicUserMax: 99 });
q.enqueue(T[0], { uid: 1, uname: 'a' });
q.enqueue(T[1], { uid: 2, uname: 'b' });
q.enqueue(T[2], { uid: 3, uname: 'c' });
const b1 = q.enqueue(T[3], { uid: 4, uname: 'd' });
check(!b1.ok && /满了/.test(b1.reason), 'B1 队列满拒绝', b1.reason);

// ★口径断言（P1-1）★ musicQueueMax 的语义是「等待队列最多排几首」，正在播的那首**不占容量**。
// 这条专门防"顺手统一口径"：`_userBlock()` 的每人上限是必须数 current 的，有人看到两处口径不同
// 就会顺手把 current 也加进 _capacityBlock —— 那 max=2 时"1 首在播 + 1 首在排队"就会被判满，
// 可观众明明只排了 1 首。改错的话 B5 立刻变红（items 停在 1 而不是 2）。
reset({ musicQueueMax: 2, musicUserCooldown: 0, musicUserMax: 99 });
q.enqueue(T[0], { uid: 1, uname: 'a' });
q.next();                                                 // T[0] 提成「正在播」，items 清空
q.enqueue(T[1], { uid: 2, uname: 'b' });                  // items=1（另有 1 首在播）
q.enqueue(T[2], { uid: 3, uname: 'c' });                  // items=2（另有 1 首在播）
check(q.items.length === 2, 'B5 正在播的那首不占容量（max=2 能排满 2 首）', 'items=' + q.items.length);
const b5 = q.enqueue(T[3], { uid: 4, uname: 'd' });
check(!b5.ok && /满了/.test(b5.reason), 'B6 排满 musicQueueMax 后才拒第 3 首', b5.reason);

reset({ musicUserMax: 2, musicUserCooldown: 0 });
q.enqueue(T[0], { uid: 9, uname: '甲' });
q.enqueue(T[1], { uid: 9, uname: '甲' });
const b2 = q.enqueue(T[2], { uid: 9, uname: '甲' });
check(!b2.ok && /已经排了/.test(b2.reason), 'B2 同一观众排队上限', b2.reason);

reset({ musicUserCooldown: 120, musicUserMax: 1 });
q.enqueue(T[0], { uid: 7, uname: '乙' });
const b3 = q.enqueue(T[1], { uid: 7, uname: '乙' });
check(!b3.ok && /冷却|已经排了/.test(b3.reason), 'B3 同一观众冷却拦截', b3.reason);
// 另一个观众不受影响
const b4 = q.enqueue(T[1], { uid: 8, uname: '丙' });
check(b4.ok, 'B4 其他观众不受影响', `position=${b4.position}`);

// ============ C 重复点 ============
console.log('\n[C] 重复点拦截');
reset({ musicUserCooldown: 0, musicUserMax: 99 });
q.enqueue(T[0], { uid: 1, uname: 'x' });
const c1 = q.enqueue(T[0], { uid: 2, uname: 'y' });
check(!c1.ok && /已经在队列里/.test(c1.reason), 'C1 重复歌已在队列', c1.reason);

q.next();
const c2 = q.enqueue(T[0], { uid: 3, uname: 'z' });
check(!c2.ok && /正在放/.test(c2.reason), 'C2 重复歌正在播放', c2.reason);

// ---- v5.0：允许相同歌曲开关 ----
reset({ musicUserCooldown: 0, musicUserMax: 99, musicAllowSameSong: true });
q.enqueue(T[0], { uid: 1, uname: 'x' });
const c3 = q.enqueue(T[0], { uid: 2, uname: 'y' });
check(c3.ok, 'C3 勾上「允许相同歌曲」→ 队列里重复可入队', c3.reason || 'ok');

q.next();   // T[0] 开播
const c4 = q.enqueue(T[0], { uid: 3, uname: 'z' });
check(c4.ok, 'C4 勾上后正在放的那首也能再点', c4.reason || 'ok');

reset({ musicUserCooldown: 0, musicUserMax: 99, musicAllowSameSong: false });
q.enqueue(T[0], { uid: 1, uname: 'x' });
const c5 = q.enqueue(T[0], { uid: 2, uname: 'y' });
check(!c5.ok && /已经在队列里/.test(c5.reason), 'C5 关掉开关后立刻恢复拦截', c5.reason);

// ★开关不等于放开配额★：每人上限照旧生效（正在播的那首仍占名额）
reset({ musicUserCooldown: 0, musicUserMax: 1, musicAllowSameSong: true });
q.enqueue(T[0], { uid: 9, uname: 'w' });
q.next();
const c6 = q.enqueue(T[0], { uid: 9, uname: 'w' });
check(!c6.ok && /已经排了/.test(c6.reason), 'C6 允许相同歌曲不越过每人上限', c6.reason);

// ============ D 单曲冷却 ============
console.log('\n[D] 单曲冷却');
reset({ musicTrackCooldown: 5, musicUserCooldown: 0, musicUserMax: 99 });
q.enqueue(T[0], { uid: 1, uname: 'p' });
q.next();     // 开播 → lastPlay 记录
q.finished();
const d1 = q.enqueue(T[0], { uid: 2, uname: 'q' });
check(!d1.ok && /刚放过/.test(d1.reason), 'D1 单曲冷却拦截', d1.reason);

reset({ musicTrackCooldown: 0 });
q.enqueue(T[0], { uid: 1, uname: 'p' });
q.next(); q.finished();
const d2 = q.enqueue(T[0], { uid: 2, uname: 'q' });
check(d2.ok, 'D2 冷却=0 时允许重点', `position=${d2.position}`);

// ============ E 黑名单 ============
console.log('\n[E] 黑名单');
reset({ musicBlockTitles: ['光年'], musicUserCooldown: 0 });
const target = T.find(t => t.title.includes('光年')) || T[0];
const e_1 = q.enqueue(target, { uid: 1, uname: 'm' });
check(!e_1.ok && /拉黑/.test(e_1.reason), 'E1 歌名黑名单', `${target.title} → ${e_1.reason}`);

reset({ musicBlockArtists: ['邓紫棋'] });
const target2 = T.find(t => t.artist.includes('邓紫棋')) || T[0];
const e_2 = q.enqueue(target2, { uid: 1, uname: 'm' });
check(!e_2.ok && /拉黑/.test(e_2.reason), 'E2 歌手黑名单', `${target2.artist} → ${e_2.reason}`);

// ============ F 插队 ============
console.log('\n[F] 插队（房管特权）');
reset({ musicUserCooldown: 0, musicUserMax: 99 });
q.enqueue(T[0], { uid: 1, uname: '路人1' });
q.enqueue(T[1], { uid: 2, uname: '路人2' });
q.enqueue(T[2], { uid: 3, uname: '房管', priority: true });
check(q.items[0].track.id === T[2].id, 'F1 插队到队头', `队头「${q.items[0].track.title}」`);
check(q.items[2].track.id === T[1].id, 'F2 原顺序保持', `队尾「${q.items[2].track.title}」`);
check(q.status().queue[0].priority === true, 'F3 status 标记 priority');

// ============ G 删除 ============
console.log('\n[G] 删除操作');
reset({ musicUserCooldown: 0, musicUserMax: 99 });
q.enqueue(T[0], { uid: 1, uname: 'a' });
q.enqueue(T[1], { uid: 2, uname: 'b' });
q.enqueue(T[2], { uid: 3, uname: 'c' });
const g1 = q.removeAt(2);
check(g1 && g1.track.id === T[1].id && q.items.length === 2, 'G1 removeAt(2) 删第2首',
  `删掉「${g1.track.title}」，剩 ${q.items.length}`);
check(q.removeAt(99) === null && q.removeAt(0) === null, 'G2 removeAt 越界返回 null');

const g3 = q.removeByTrackId(T[2].id);
check(g3 && g3.track.id === T[2].id && q.items.length === 1, 'G3 removeByTrackId', `剩 ${q.items.length}`);
check(q.removeByTrackId('nope') === null, 'G4 removeByTrackId 不存在返回 null');

// ============ H clear / reset ============
console.log('\n[H] 清空');
reset({ musicUserCooldown: 0, musicUserMax: 99 });
q.enqueue(T[0], { uid: 1, uname: 'a' });
q.enqueue(T[1], { uid: 2, uname: 'b' });
q.next();  // 让 T[0] 成为 current
const h1 = q.clear();
check(h1 === 1 && q.items.length === 0 && q.current !== null, 'H1 clear 只清等待队列', `清了${h1}首，current 保留`);
q.reset();
check(q.items.length === 0 && q.current === null, 'H2 reset 全清');

// ============ I status ============
console.log('\n[I] 状态快照');
reset({ musicUserCooldown: 0, musicUserMax: 99 });
q.enqueue(T[0], { uid: 1, uname: '甲' });
q.enqueue(T[1], { uid: 2, uname: '乙' });
q.next();
const st = q.status();
check(st.current && st.current.title === T[0].title, 'I1 current 正确', `「${st.current.title}」`);
check(st.size === 1 && st.queue.length === 1, 'I2 size/queue 一致', `size=${st.size}`);
check(st.queue[0].pos === 1 && st.queue[0].uname === '乙', 'I3 queue 项含 pos/uname');
check(typeof st.cooldownLeftMs === 'number', 'I4 cooldownLeftMs 存在');

// ============ J 无 uid 走昵称 ============
console.log('\n[J] 无 uid 用昵称做标识');
reset({ musicUserCooldown: 120, musicUserMax: 1 });
const j1 = q.enqueue(T[0], { uid: 0, uname: '本地手动' });
check(j1.ok, 'J1 无 uid 可入队');
const j2 = q.enqueue(T[1], { uid: 0, uname: '本地手动' });
check(!j2.ok && /冷却|已经排了/.test(j2.reason), 'J2 同昵称被拦', j2.reason);

// ============ K 空队列 ============
console.log('\n[K] 边界');
reset();
check(q.next() === null && q.current === null, 'K1 空队列 next 返回 null');
check(q.status().current === null && q.status().size === 0, 'K2 空队列 status 正常');
check(q.clear() === 0, 'K3 空队列 clear 返回 0');

// ============ L 管理员豁免（bypass）============
console.log('\n[L] 管理员豁免 bypass');
// L1 观众冷却：普通观众被拦，带 bypass 放行
reset({ musicUserCooldown: 120, musicUserMax: 1 });
q.enqueue(T[0], { uid: 7001, uname: '观众' });
const l1 = q.enqueue(T[1], { uid: 7001, uname: '观众' });
check(!l1.ok && /冷却|已经排了/.test(l1.reason), 'L1 普通观众第二次被拦', l1.reason);

reset({ musicUserCooldown: 120, musicUserMax: 1 });
q.enqueue(T[0], { uid: 9527, uname: '主播' });
const l2 = q.enqueue(T[1], { uid: 9527, uname: '主播', bypass: true });
check(l2.ok, 'L2 主播豁免冷却+每人上限', l2.ok ? `第 ${l2.position} 位` : l2.reason);
const l3 = q.enqueue(T[2], { uid: 9527, uname: '主播', bypass: true });
check(l3.ok, 'L3 主播可连续点（无视 musicUserMax=1）', l3.ok ? `第 ${l3.position} 位` : l3.reason);

// L4 豁免不越过队列容量
reset({ musicQueueMax: 2, musicUserCooldown: 0, musicUserMax: 1 });
q.enqueue(T[0], { uid: 9527, uname: '主播', bypass: true });   // 提为正在播
q.enqueue(T[1], { uid: 9527, uname: '主播', bypass: true });   // 入等待队列 1
q.enqueue(T[2], { uid: 9527, uname: '主播', bypass: true });   // 入等待队列 2（满）
const l4 = q.enqueue(T[3], { uid: 9527, uname: '主播', bypass: true });
check(!l4.ok && /池满了/.test(l4.reason), 'L4 豁免仍受队列容量限制', l4.reason);

// L5 豁免不越过黑名单
reset({ musicBlockTitles: [T[1].title], musicUserCooldown: 0, musicUserMax: 1 });
const l5 = q.enqueue(T[1], { uid: 9527, uname: '主播', bypass: true });
check(!l5.ok && /拉黑/.test(l5.reason), 'L5 豁免仍受黑名单限制', l5.reason);

// L6 豁免确实跳过了单曲冷却（同样条件，普通观众被拦、主播放行）
reset({ musicTrackCooldown: 10, musicUserCooldown: 0, musicUserMax: 5 });
q.lastPlay.set(T[0].id, Date.now());          // 假装这首刚放过，队列里没有
const l6a = q.enqueue(T[0], { uid: 8001, uname: '甲' });
check(!l6a.ok && /刚放过/.test(l6a.reason), 'L6 单曲冷却对普通观众生效', l6a.reason);
const l6b = q.enqueue(T[0], { uid: 9527, uname: '主播', bypass: true });
check(l6b.ok, 'L6b 主播豁免单曲冷却', l6b.ok ? `第 ${l6b.position} 位` : l6b.reason);

// L7 豁免不越过"重复歌"（正在播的那首不能重复点）
reset({ musicUserCooldown: 0, musicUserMax: 5, musicTrackCooldown: 0 });
q.enqueue(T[2], { uid: 8002, uname: '乙' });   // 提为正在播
const l7 = q.enqueue(T[2], { uid: 9527, uname: '主播', bypass: true });
check(!l7.ok && /正在放|已经在队列/.test(l7.reason), 'L7 豁免仍受重复歌限制', l7.reason);

// ============ M 面板点歌（v5.1：豁免观众级队列规则 + 排队尾）============
// 复刻 server.js 里 case 'musicEnqueue' 的调用形态：
//   bypass:true（主播自己操作）、priority 默认 false（排队尾）、
//   uname 恒为「面板点歌」、uid 恒为 0（前端不传 uid）→ userKey 永远是 'n:面板点歌'
const panel = () => ({ uid: 0, uname: '面板点歌', priority: false, bypass: true });

// M1 连点两首都要成功 —— 默认每人 1 首，旧实现第 2 首会被自己的"观众上限"拦住
reset({ musicUserCooldown: 120, musicUserMax: 1 });
const m1a = q.enqueue(T[0], panel());
const m1b = q.enqueue(T[1], panel());
check(m1a.ok && m1b.ok, 'M1 面板连点 2 首都成功（豁免每人上限）',
  m1a.ok ? (m1b.ok ? '2 首都入队' : '第2首被拒: ' + m1b.reason) : '第1首就被拒: ' + m1a.reason);

// M1b ★反向断言★ 同样条件不传 bypass（= 旧实现）第 2 首必须被拒。
// 没有这条，M1 绿了也说明不了什么 —— 得先证明这个场景本来真的会失败。
reset({ musicUserCooldown: 120, musicUserMax: 1 });
q.enqueue(T[0], { uid: 0, uname: '面板点歌' });
const m1d = q.enqueue(T[1], { uid: 0, uname: '面板点歌' });
check(!m1d.ok && /排了/.test(m1d.reason), 'M1b 不加豁免时第2首被拒（证明 M1 非假绿）', m1d.reason);

// M2 连点三首，队列顺序必须 = 点击顺序（旧实现 priority 默认 true → 倒序 C,B,A）
reset({ musicUserMax: 1, musicUserCooldown: 0 });
const wantOrder = [T[0].id, T[1].id, T[2].id];
[T[0], T[1], T[2]].forEach(t => q.enqueue(t, panel()));
const gotOrder = q.items.map(it => it.track.id);
check(gotOrder.join(',') === wantOrder.join(','), 'M2 面板连点顺序 = 点击顺序',
  gotOrder.map(id => lib.get(id).title).join(' → '));

// M2b ★反向断言★ 显式 priority:true 才插队（证明 M2 的顺序来自参数，不是巧合）
reset({ musicUserMax: 1, musicUserCooldown: 0 });
[T[0], T[1], T[2]].forEach(t => q.enqueue(t, { uid: 0, uname: '面板点歌', priority: true, bypass: true }));
const priOrder = q.items.map(it => it.track.id);
check(priOrder[0] === T[2].id && priOrder[2] === T[0].id, 'M2b 显式 priority:true 才插队（旧行为对照）',
  priOrder.map(id => lib.get(id).title).join(' → '));

// M3 豁免不等于无限制：池子满照样拒绝（面板点歌也不能把池子塞爆）
reset({ musicQueueMax: 2, musicUserMax: 1, musicUserCooldown: 0 });
q.enqueue(T[0], panel());
q.enqueue(T[1], panel());
const m3 = q.enqueue(T[2], panel());
check(!m3.ok && /池满了/.test(m3.reason), 'M3 面板点歌仍受池子容量限制', m3.reason);

// ============ N 下载前预检 precheck（v5.2 优化）============
// 观众弹幕点歌在本地没命中时会转在线下载。配额类规则（池子容量/每人上限/观众冷却）
// 跟"哪首歌"无关，必须在下载前就问一次 —— 否则冷却中也会白下整首歌再被拒。
console.log('\n[N] 下载前预检 precheck');

// N1 干净状态放行
reset({ musicUserCooldown: 120, musicUserMax: 1, musicQueueMax: 20 });
check(q.precheck(6001, '路人').ok, 'N1 干净状态 → 预检放行');

// N2 池子满
reset({ musicQueueMax: 2, musicUserCooldown: 0, musicUserMax: 9 });
q.enqueue(T[0], { uid: 6002, uname: '甲' });
q.enqueue(T[1], { uid: 6003, uname: '乙' });
const pc2 = q.precheck(6004, '丙');
check(!pc2.ok && /池满了/.test(pc2.reason), 'N2 池子满 → 预检拒绝（不下整首歌）', pc2.reason);

// N3 每人上限（★正在播的那首也算名额★，跟 checkRules 同口径）
reset({ musicUserCooldown: 0, musicUserMax: 1, musicQueueMax: 20 });
q.enqueue(T[0], { uid: 6005, uname: '丁' });
q.next();                                  // 提为正在播，等待队列空
const pc3 = q.precheck(6005, '丁');
check(!pc3.ok && /已经排了/.test(pc3.reason), 'N3 每人上限（含正在播）→ 预检拒绝', pc3.reason);

// N4 观众冷却中
reset({ musicUserCooldown: 120, musicUserMax: 9, musicQueueMax: 20 });
q.enqueue(T[0], { uid: 6006, uname: '戊' });
q.next();                                  // 清掉占位，只留冷却记录
const pc4 = q.precheck(6006, '戊');
check(!pc4.ok && /冷却中/.test(pc4.reason), 'N4 冷却中 → 预检拒绝（这才是最常白下的场景）', pc4.reason);

// N5 房管 bypass 豁免配额
reset({ musicUserCooldown: 120, musicUserMax: 1, musicQueueMax: 20 });
q.enqueue(T[0], { uid: 6007, uname: '房管' });
check(q.precheck(6007, '房管', true).ok, 'N5 bypass 豁免冷却+每人上限');

// N6 bypass 不豁免池子（物理上限）
reset({ musicQueueMax: 1, musicUserCooldown: 0, musicUserMax: 9 });
q.enqueue(T[0], { uid: 6008, uname: '甲' });
const pc6 = q.precheck(6008, '房管X', true);
check(!pc6.ok && /池满了/.test(pc6.reason), 'N6 bypass 仍受池子容量限制', pc6.reason);

// N7 预检结论必须和 checkRules 的配额判定一致（两份逻辑不许漂）
reset({ musicUserCooldown: 120, musicUserMax: 1, musicQueueMax: 20 });
q.enqueue(T[0], { uid: 6009, uname: '己' });
const pc7pre = q.precheck(6009, '己');
const pc7full = q.checkRules(T[1], 6009, '己');
check(!pc7pre.ok && !pc7full.ok && pc7pre.reason === pc7full.reason,
  'N7 预检与 checkRules 配额结论一致', `${pc7pre.reason} / ${pc7full.reason}`);

// N8 ★预检只查配额，仍必须由 checkRules 把关歌曲相关规则★
// 黑名单/单曲冷却/重复歌都要知道是哪首歌，precheck 没有 track 参数 —— 这条锁住"别拿预检代替 checkRules"
reset({ musicBlockTitles: [T[1].title], musicUserCooldown: 0, musicUserMax: 9 });
check(q.precheck(6010, '庚').ok, 'N8a 预检对黑名单歌曲也放行（它无从判断）');
const pc8 = q.checkRules(T[1], 6010, '庚');
check(!pc8.ok && /拉黑/.test(pc8.reason), 'N8b 下载后 checkRules 仍拦下黑名单', pc8.reason);

// ============ P 冷却记录表的上限与 LRU（P1-2）============
// 长期不重启的直播里 lastByUser/lastPlay 只增不减 → 内存缓增。加 5000 上限。
// ★这里最容易写出假绿★ 光验"超了就裁到 5000"是不够的：
//   朴素写法 `map.set()` 后再删 `keys().next()` 删的是**首次插入**最久的那个，
//   而那个人可能刚刚才点过歌 —— 时间戳一丢冷却就废了。必须是 LRU（先 delete 再 set）。
console.log('\n[P] 冷却记录表的容量上限 + LRU（P1-2）');
const LREC = 5000;
const qi = new MusicQueue(() => Object.assign({}, DEFAULT_CFG));

// P1 灌满：直接写 map，不经过业务路径（这一组只验裁剪算法本身）
for (let i = 0; i < LREC; i++) qi.lastByUser.set('u:' + i, Date.now());
check(qi.lastByUser.size === LREC, 'P1 灌满 5000 条', 'size=' + qi.lastByUser.size);

// P2 让「最早插入」的那条重新活跃 —— 这是 LRU 与 FIFO 的分水岭
qi._remember(qi.lastByUser, 'u:0', Date.now());
qi._remember(qi.lastByUser, 'u:NEW', Date.now());
check(qi.lastByUser.size === LREC, 'P2 超上限后仍保持 5000 条（不多不少）', 'size=' + qi.lastByUser.size);
// ★核心判别断言★ 朴素 FIFO 写法会把 u:0 删掉（它是首次插入最早的）→ 这条变红
check(qi.lastByUser.has('u:0'), 'P3 刚活跃过的 key 没被误删（LRU 生效，不是 FIFO）');
check(!qi.lastByUser.has('u:1'), 'P4 被淘汰的是最久没活动的那个（u:1）',
  'u:1 还在=' + qi.lastByUser.has('u:1'));
check(qi.lastByUser.has('u:NEW'), 'P5 新写入的 key 保留');

// P6 lastPlay 走的是同一套裁剪实现
for (let i = 0; i < LREC + 200; i++) qi._remember(qi.lastPlay, 't:' + i, Date.now());
check(qi.lastPlay.size === LREC, 'P6 lastPlay 同样被裁到 5000 条', 'size=' + qi.lastPlay.size);

// ★接线断言★ 上面测的都是 _remember 这个函数本身；万一 enqueue/next 里
// 还留着旧的直接 `map.set()`，函数测得再绿也白搭。用「顺序位置」验真接线：
// _remember 会把 key 挪到队尾，朴素 set（同 key 重复）不会移动位置。
const qw = new MusicQueue(() => Object.assign({}, DEFAULT_CFG, {
  musicUserCooldown: 0, musicUserMax: 9, musicQueueMax: 20,
}));
qw.lastByUser.set('u:500', 1);
qw.lastByUser.set('u:600', 1);
qw.lastByUser.set('u:500', 1);
check(qw.lastByUser.keys().next().value === 'u:500', 'P7 （对照）朴素 set 不改变 Map 顺序');
qw.enqueue(T[0], { uid: 500, uname: '接线甲' });
check(qw.lastByUser.keys().next().value === 'u:600',
  'P8 enqueue 真的走 _remember（活跃 key 挪到队尾，不是残留 set）',
  '队首=' + qw.lastByUser.keys().next().value);

qw.lastPlay.set(T[0].id, 1);
qw.lastPlay.set('zzz-其他曲', 1);
qw.lastPlay.set(T[0].id, 1);
qw.next();   // 真实路径：把 T[0] 提成正在播，并记录单曲冷却
check(qw.lastPlay.keys().next().value === 'zzz-其他曲',
  'P9 next 真的走 _remember（单曲冷却表也换成 LRU）',
  '队首=' + qw.lastPlay.keys().next().value);

// ============ 汇总 ============
console.log('\n' + '='.repeat(80));
console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
if (fails.length) { console.log('\n失败项:'); fails.forEach(f => console.log('  ✗', f)); }
else console.log('全部通过');
console.log('='.repeat(80));

try { if (fs.existsSync(TMP_STORE)) fs.unlinkSync(TMP_STORE); } catch (e) {}
process.exit(FAIL ? 1 : 0);
