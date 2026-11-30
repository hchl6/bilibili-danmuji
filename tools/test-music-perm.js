/**
 * 点歌操作权限矩阵测试（v5.1）
 * =================================================
 * 为什么单独一个文件、而且用"抽源码 + new Function"这种歪招：
 *   musicCanOperate 活在 server.js 里，没导出，require 整个 server.js 会直接启动服务。
 *   但它恰恰是**权限判定**，是最不能靠"看代码觉得对"的那类逻辑 ——
 *   一旦写错就是权限放大（粉丝能切主播的歌）或权限锁死（房管都动不了）。
 *   所以这里把函数体从源码里原样抠出来真实执行，测的是**生产代码本身**，不是复制品。
 *   （本文件 v5.1 就是靠它逮到「粉丝✗ 非粉丝✓ → 粉丝被放行」这个越权 bug）
 *
 * 顺带做两条静态锁：把 server.js 里对应的写法钉死，防止以后又被"省一次 HTTP"优化回去。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SERVER_JS = path.join(ROOT, 'server.js');
const SRC = fs.readFileSync(SERVER_JS, 'utf8');

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(46)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(46)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);

/** 从源码里按大括号配对抠出一个具名函数（含 function 头） */
function extractFn(src, name) {
  const start = src.indexOf('function ' + name);
  if (start < 0) throw new Error('源码里找不到函数 ' + name);
  const i = src.indexOf('{', start);
  let depth = 0, end = -1;
  for (let j = i; j < src.length; j++) {
    const ch = src[j];
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
  }
  if (end < 0) throw new Error('大括号不配对: ' + name);
  return src.slice(start, end);
}

/**
 * 造一个可调用的 musicCanOperate。
 * 注入的假依赖：
 *   isMusicAdmin  → ev.isAdmin
 *   isMusicFan    → uid === 123 视为粉丝（其余非粉丝）
 */
function makeCanOperate(perm) {
  const fnSrc = extractFn(SRC, 'musicCanOperate');
  const factory = new Function(
    'state', 'isMusicAdmin', 'isMusicFan', 'ensureFanFresh', 'FAN_TTL_MS',
    fnSrc + '\nreturn musicCanOperate;'
  );
  return factory(
    { cfg: { musicPermSkip: perm } },
    ev => !!ev.isAdmin,
    ev => Promise.resolve(ev.uid === 123),
    () => Promise.resolve(),
    120000
  );
}

const FAN = { uid: 123, uname: '粉丝' };
const GUEST = { uid: 999, uname: '路人' };
const ADMIN = { uid: 999, uname: '房管', isAdmin: true };

console.log('='.repeat(80));
console.log('点歌操作权限矩阵测试（真实执行 server.js 里的 musicCanOperate）');
console.log('='.repeat(80));

(async () => {
  // ============ P 三档 × 身份 全组合 ============
  console.log('\n[P] 权限矩阵全组合（房管 / 粉丝 / 非粉丝）');
  // perm 里 fan/guest 的期望值直接取自"面板那一栏有没有勾"
  const combos = [
    { perm: { admin: true, fan: false, guest: false }, label: '房管✓ 粉丝✗ 非粉丝✗' },
    { perm: { admin: true, fan: false, guest: true }, label: '房管✓ 粉丝✗ 非粉丝✓' },  // ★v5.1 出事的组合
    { perm: { admin: true, fan: true, guest: false }, label: '房管✓ 粉丝✓ 非粉丝✗' },
    { perm: { admin: true, fan: true, guest: true }, label: '房管✓ 粉丝✓ 非粉丝✓' },
    { perm: { admin: false, fan: false, guest: false }, label: '全✗' },
    { perm: { admin: false, fan: true, guest: true }, label: '房管✗ 粉丝✓ 非粉丝✓' },
  ];

  for (let i = 0; i < combos.length; i++) {
    const { perm, label } = combos[i];
    const f = makeCanOperate(perm);
    // ★第三个参数必须传真实值★：真实调用链（music-command 的 allow）总是传"已算好的 admin"，
    // 所以房管用例要传 true、其他人传 false。传错会让函数以为"来人不是房管"（本文件 v5.1 栽过）。
    const adminGot = await f(ADMIN, 'skip', true);
    const fanGot = await f(FAN, 'skip', false);
    const guestGot = await f(GUEST, 'skip', false);
    const good = adminGot === perm.admin && fanGot === perm.fan && guestGot === perm.guest;
    check(good, `P${i + 1} ${label}`,
      `房管=${adminGot}(应${perm.admin}) 粉丝=${fanGot}(应${perm.fan}) 非粉丝=${guestGot}(应${perm.guest})`);
  }

  // ★P7 单独把出事那一格拎出来★ —— 就算以后有人重排 P1-P6，这条也必须永远独立存在
  const fCase = makeCanOperate({ admin: true, fan: false, guest: true });
  const p7 = await fCase(FAN, 'skip', false);
  check(p7 === false, 'P7 「粉丝✗ 非粉丝✓」时粉丝必须被拒（v5.1 越权 bug 回归锁）',
    p7 === false ? '已拒绝' : '★仍在放行粉丝★');

  // ============ Q 静态锁：不许把那句省 HTTP 的捷径写回来 ============
  console.log('\n[Q] 静态锁（源码写法）');
  const fnSrc = extractFn(SRC, 'musicCanOperate');
  const fnNoComment = fnSrc.replace(/\/\/.*$/gm, '');   // ★先剥注释再判★，注释里写了旧写法会假命中

  check(!/if\s*\(\s*!\s*perm\.fan\s*\)\s*return/.test(fnNoComment),
    'Q1 不存在「!perm.fan 就直接返回 guest 结论」的捷径');

  check(/isMusicFan\s*\(\s*ev\s*\)/.test(fnNoComment),
    'Q2 两档结论不同时真的去查了粉丝身份');

  // 面板点歌：必须带 bypass（豁免观众级规则）+ priority 默认 false（排队尾）
  // ★代码块要用"下一个 case"划边界★，不能拿第一个 ws.send 当结尾 ——
  //   那个 ws.send 在开头的「音乐服务未启动」失败分支里，截出来只有 151 字符，后面真正的传参全丢。
  const enqStart = SRC.indexOf("case 'musicEnqueue'");
  const enqNext = SRC.indexOf("case 'musicSkip'", enqStart);
  const enqBlock = enqStart >= 0 ? SRC.slice(enqStart, enqNext > enqStart ? enqNext : enqStart + 2000) : '';
  check(!!enqBlock, 'Q3 定位到 case musicEnqueue 分支', enqBlock ? enqBlock.length + ' 字符' : '未找到');
  check(/bypass:\s*true/.test(enqBlock),
    'Q4 面板点歌带 bypass:true（不受观众每人上限/冷却拦住）');
  check(/priority:\s*msg\.priority\s*===\s*true/.test(enqBlock),
    'Q5 面板点歌 priority 默认 false（排队尾，不再倒序）');

  // 前端必须不再显式插队
  const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const addClickStart = INDEX_HTML.indexOf("$('musicResults').addEventListener('click'");
  const addClickBlock = addClickStart >= 0 ? INDEX_HTML.slice(addClickStart, addClickStart + 400) : '';
  check(!/priority:\s*true/.test(addClickBlock),
    'Q6 前端点歌不再传 priority:true');

  // ============ 汇总 ============
  console.log('\n' + '='.repeat(80));
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
  if (fails.length) { console.log('\n失败项:'); fails.forEach(f => console.log('  ✗', f)); }
  else console.log('全部通过');
  console.log('='.repeat(80));
  process.exit(FAIL ? 1 : 0);
})();
