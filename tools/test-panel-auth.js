/**
 * 面板操作鉴权测试（点歌机 v4.4）
 * =================================================
 * 这道门是安全边界，必须单独测 —— 它一漏，局域网里谁都能切你的歌。
 * 重点验证"默认不开"：没设口令时远端必须被拒，绝不能因为漏判而放行。
 */
const { PANEL_OP_TYPES, isLocalAddress, wsIsLocal, panelOpAllowed } = require('../lib/panel-auth.js');

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(46)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(46)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);

// 伪造 ws 连接对象
const mkWs = ip => ({ _socket: { remoteAddress: ip } });

console.log('='.repeat(78));
console.log('面板操作鉴权测试（点歌机 v4.4）');
console.log('='.repeat(78));

// ============ A 本机地址识别 ============
console.log('\n[A] 本机地址识别');
check(isLocalAddress('127.0.0.1'), 'A1 IPv4 回环算本机');
check(isLocalAddress('::1'), 'A2 IPv6 回环算本机');
check(isLocalAddress('::ffff:127.0.0.1'), 'A3 映射式 IPv6 回环算本机');
check(!isLocalAddress('192.168.1.5'), 'A4 局域网 IP 不算本机');
check(!isLocalAddress('10.0.0.2'), 'A5 内网 10.x 不算本机');
check(!isLocalAddress(''), 'A6 空地址不算本机（宁可严）');
check(!isLocalAddress(undefined), 'A7 undefined 不算本机');
check(!isLocalAddress('127.0.0.2'), 'A8 127.0.0.2 不算本机（只认标准回环）');

// ============ B ws 取址 ============
console.log('\n[B] 从 ws 连接取来源 IP');
check(wsIsLocal(mkWs('127.0.0.1')), 'B1 本机连接判定为本机');
check(!wsIsLocal(mkWs('192.168.1.5')), 'B2 局域网连接不算本机');
check(!wsIsLocal(null), 'B3 ws 为 null 时不算本机（不抛异常）');
check(!wsIsLocal({}), 'B4 ws 缺 _socket 时不算本机');

// ============ C 本机免口令 ============
console.log('\n[C] 本机免口令');
check(panelOpAllowed(mkWs('127.0.0.1'), {}, ''), 'C1 本机 + 没口令 → 放行');
check(panelOpAllowed(mkWs('127.0.0.1'), { pwd: '错的口令' }, 'abc'), 'C2 本机 + 错口令 → 仍放行');
check(panelOpAllowed(mkWs('127.0.0.1'), null, ''), 'C3 本机 + 空消息 → 放行');

// ============ D 远端必须带对口令（安全核心）============
console.log('\n[D] 远端口令校验');
check(!panelOpAllowed(mkWs('192.168.1.5'), {}, ''), 'D1 远端 + 服务端没设口令 → 拒绝（安全默认）');
check(!panelOpAllowed(mkWs('192.168.1.5'), { pwd: '任意' }, ''), 'D2 远端 + 服务端没设口令 + 乱填 → 拒绝');
check(!panelOpAllowed(mkWs('192.168.1.5'), {}, 'abc123'), 'D3 远端 + 没带口令 → 拒绝');
check(!panelOpAllowed(mkWs('192.168.1.5'), { pwd: '' }, 'abc123'), 'D4 远端 + 空口令 → 拒绝');
check(!panelOpAllowed(mkWs('192.168.1.5'), { pwd: 'abc124' }, 'abc123'), 'D5 远端 + 口令错一位 → 拒绝');
check(panelOpAllowed(mkWs('192.168.1.5'), { pwd: 'abc123' }, 'abc123'), 'D6 远端 + 口令正确 → 放行');
check(panelOpAllowed(mkWs('10.0.0.9'), { pwd: '中文口令' }, '中文口令'), 'D7 中文口令也能对上');
check(!panelOpAllowed(mkWs('10.0.0.9'), { pwd: 'abc123 ' }, 'abc123'), 'D8 口令带尾随空格 → 拒绝（不做宽松匹配）');

// ============ E 受保护的消息类型 ============
console.log('\n[E] 受保护的消息类型');
const SHOULD_PROTECT = [
  'musicEnqueue', 'musicSkip', 'musicStop', 'musicPause', 'musicResume',
  'musicRemove', 'musicClearQueue', 'musicVolume',
  'musicImport', 'musicDeleteTrack', 'musicClearLibrary',
];
const lack = SHOULD_PROTECT.filter(t => !PANEL_OP_TYPES.has(t));
check(lack.length === 0, `E1 ${SHOULD_PROTECT.length} 个写操作全部受保护`, lack.join(',') || '全覆盖');
check(!PANEL_OP_TYPES.has('musicStatus'), 'E2 只读的 musicStatus 不拦（面板要能看状态）');
check(!PANEL_OP_TYPES.has('musicList'), 'E3 只读的 musicList 不拦');
check(!PANEL_OP_TYPES.has('musicSearch'), 'E4 只读的 musicSearch 不拦');
// ★v5.2+ 断言翻转★ 原来这里是"config 不拦"，理由是"本机面板下发配置"——
// 但本机(127.0.0.1)本来就免口令放行，根本不需要靠"不拦"来实现。
// 真实后果是：局域网任何设备打开面板都能改音量/音色/屏蔽词，
// 甚至把 musicOpPassword 改成空 —— 口令机制被这条整个绕过去。
check(PANEL_OP_TYPES.has('config'), 'E5 config 受保护（远端不许改配置/清口令）');
check(!PANEL_OP_TYPES.has('debugEvent'), 'E6 debugEvent 不在保护集（它自带 DM_DEBUG 门控）');

// ============ F config 鉴权矩阵（v5.2+ 安全 P0）============
// config 是全局配置写操作，一旦被远端随意调用，口令机制本身就失效了
// （远端可以先把自己不喜欢的配置改掉，甚至直接把口令清空）。
console.log('\n[F] config 消息鉴权矩阵');
check(!panelOpAllowed(mkWs('192.168.1.5'), { type: 'config', cfg: {} }, ''), 'F1 远端 + 服务端没设口令 → 改配置被拒');
check(!panelOpAllowed(mkWs('192.168.1.5'), { type: 'config', cfg: { musicOpPassword: '' } }, 'abc123'),
  'F2 远端想清空口令 + 没带口令 → 被拒');
check(!panelOpAllowed(mkWs('192.168.1.5'), { type: 'config', cfg: {} }, 'abc123'), 'F3 远端 + 设了口令但没带 → 被拒');
check(panelOpAllowed(mkWs('192.168.1.5'), { type: 'config', pwd: 'abc123', cfg: {} }, 'abc123'),
  'F4 远端 + 口令正确 → 放行（功能没被砍死）');
check(panelOpAllowed(mkWs('127.0.0.1'), { type: 'config', cfg: {} }, 'abc123'),
  'F5 本机改配置 → 放行（主播自己不受限）');

// ============ G musicOnlineSearch 鉴权（安全 P0-2）============
// 原注释写"只读查询故意不拦"，是误判：它不写本地文件，但每次都会真实出网
// （onlineSearch + biliMusic.search 两路并发），且无频控 —— 同一 WiFi 可无口令
// 高频刷，拿主播公网 IP 打 B站搜索，被风控后倒霉的是主播自己的点歌。
console.log('\n[G] musicOnlineSearch 鉴权（安全 P0-2）');
check(PANEL_OP_TYPES.has('musicOnlineSearch'), 'G1 musicOnlineSearch 已进保护集（不再裸奔）');
check(!panelOpAllowed(mkWs('192.168.1.5'), { type: 'musicOnlineSearch', kw: '晴天' }, ''), 'G2 远端 + 没设口令 → 搜索被拒');
check(!panelOpAllowed(mkWs('192.168.1.5'), { type: 'musicOnlineSearch', kw: '晴天' }, 'abc123'),
  'G3 远端 + 设了口令但没带 → 搜索被拒');
check(panelOpAllowed(mkWs('192.168.1.5'), { type: 'musicOnlineSearch', kw: '晴天', pwd: 'abc123' }, 'abc123'),
  'G4 远端 + 口令正确 → 放行（功能没被砍死）');
check(panelOpAllowed(mkWs('127.0.0.1'), { type: 'musicOnlineSearch', kw: '晴天' }, 'abc123'),
  'G5 本机搜索 → 放行（主播自己不受限）');
// ★同类缺口扫描★ 在线音源是一族操作，将来再漏一条就等于白修：
// 凡是会出网的，必须四条全在保护集里。
const ONLINE_OPS = ['musicOnlineSearch', 'musicOnlineEnqueue', 'musicOnlineCleanCache', 'musicOnlineReload'];
const onlineLack = ONLINE_OPS.filter(t => !PANEL_OP_TYPES.has(t));
check(onlineLack.length === 0, `G6 ${ONLINE_OPS.length} 个在线音源操作全部受保护`, onlineLack.join(',') || '全覆盖');

// ============ 汇总 ============
console.log('\n' + '='.repeat(78));
console.log(`结果：${PASS} 通过 / ${FAIL} 失败 / 共 ${PASS + FAIL}`);
if (FAIL) { console.log('失败用例：' + fails.join(' | ')); }
else console.log('全部通过');
console.log('='.repeat(78));
process.exit(FAIL ? 1 : 0);
