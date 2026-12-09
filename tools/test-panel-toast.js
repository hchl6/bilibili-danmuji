/**
 * 失败提示 toast 测试（2026-12-09）
 *
 * 从 public/index.html 抽出 escapeHtml + toast，在最小 DOM stub 里跑。
 * 重点是几条「写错了平时看不出来、出事才发现」的行为：
 *   · 同标题节流（断线重连时不能刷屏把重要的那条淹掉）
 *   · 同屏最多 3 条，超了掐最老的
 *   · **内容必须转义**（错误原因来自服务端/异常 message，可能含 < > " 等，直接插 innerHTML 会被撑破）
 *   · 自动关闭 / 点击关闭 / 关完真的从 DOM 摘掉（不摘 = 提示堆着不走）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const jsStart = html.indexOf('<script>') + '<script>'.length;
const jsEnd = html.lastIndexOf('</script>');
const js = html.slice(jsStart, jsEnd);

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(52)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(52)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);

function extractFn(name) {
  const re = new RegExp(`function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`);
  const m = re.exec(js);
  if (!m) return null;
  let i = m.index + m[0].length - 1;
  let depth = 0;
  for (; i < js.length; i++) {
    if (js[i] === '{') depth++;
    else if (js[i] === '}') { depth--; if (depth === 0) return js.slice(m.index, i + 1); }
  }
  return null;
}

// ============ 最小 DOM / 计时器 stub ============
function makeEl() {
  const el = {
    className: '', innerHTML: '',
    children: [],
    parentNode: null,
    _handlers: {},
    classList: { _s: new Set(), add(c) { this._s.add(c); }, contains(c) { return this._s.has(c); } },
    addEventListener(ev, fn) { el._handlers[ev] = fn; },
    appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
    removeChild(c) {
      const i = el.children.indexOf(c);
      if (i >= 0) el.children.splice(i, 1);
      c.parentNode = null;
      return c;
    },
  };
  Object.defineProperty(el, 'firstChild', { get: () => el.children[0] || null });
  return el;
}

function makeCtx(wrap) {
  const timers = [];
  const ctx = {
    console,
    __now: 1000000,
    __timers: timers,
    Date: { now: () => ctx.__now },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    document: {
      createElement: () => makeEl(),
    },
    $: id => (id === 'toastWrap' ? wrap : null),
  };
  vm.createContext(ctx);
  vm.runInContext(fnSrc, ctx);
  return ctx;
}

// 推进到指定毫秒并执行到期的 timer（模拟时间流逝）
function elapseTo(ctx, targetMs) {
  ctx.__now = targetMs;
  for (let guard = 0; guard < 50; guard++) {
    const idx = ctx.__timers.findIndex(t => t.ms <= 0);
    if (idx < 0) break;
    const t = ctx.__timers.splice(idx, 1)[0];
    t.fn();
  }
}

console.log('='.repeat(74));
console.log('失败提示 toast 测试');
console.log('='.repeat(74));

// ★常量也必须一起抽★ toast 依赖 TOAST_MS / TOAST_THROTTLE_MS / TOAST_MAX / toastLastAt。
// 只抽函数会立刻抛 `toastLastAt is not defined` —— const 既不像函数声明那样提升，
// 也不会挂到 global 上（这点和 var 不同，是这类"抽源码跑测试"最容易栽的地方）。
const constsSrc = js.split('\n')
  .filter(l => /^\s*const\s+(TOAST_[A-Z_]+|toastLastAt)\s*=/.test(l))
  .join('\n');
const fnSrc = constsSrc + '\n' + (extractFn('escapeHtml') || '') + '\n' + (extractFn('toast') || '');
check(constsSrc.indexOf('toastLastAt') >= 0 && constsSrc.indexOf('TOAST_MAX') >= 0,
  'T0a 节流相关常量已一并抽取', constsSrc.replace(/\s+/g, ' ').slice(0, 90));
check(!!extractFn('escapeHtml') && !!extractFn('toast'), 'T0 escapeHtml / toast 从源码提取成功');
if (!extractFn('toast')) {
  console.log('\n结果: PASS ' + PASS + ' / FAIL ' + FAIL);
  process.exit(1);
}

// ============ A 基本弹出 ============
console.log('\n[A] 基本弹出与内容');
let wrap = makeEl();
let ctx = makeCtx(wrap);
ctx.toast('点歌失败', '队列满了');
check(wrap.children.length === 1, 'T1 调用一次 → 容器里多一条', 'children=' + wrap.children.length);
const t1 = wrap.children[0];
check(t1.className === 'toast', 'T2 节点 class 是 toast', t1.className);
check(t1.innerHTML.indexOf('点歌失败') >= 0, 'T3 标题写进内容');
check(t1.innerHTML.indexOf('队列满了') >= 0, 'T4 详情写进内容');
check(t1.parentNode === wrap, 'T5 已挂到容器上');

// ★转义★ 错误原因常来自 e.message / 服务端 reason，可能带尖括号
ctx.__now += 6000;
wrap = makeEl(); ctx = makeCtx(wrap);
ctx.toast('<script>alert(1)</script>', 'a & b " c');
const esc = wrap.children[0].innerHTML;
check(esc.indexOf('&lt;script&gt;') >= 0, 'T6 标题里的 < > 被转义（不会撑破 innerHTML）', esc.slice(0, 60));
check(esc.indexOf('<script>') < 0, 'T7 原文 <script> 不出现在 innerHTML 里');
check(esc.indexOf('&amp;') >= 0 || esc.indexOf('&quot;') >= 0, 'T8 & 和引号也转义了', esc.slice(0, 80));

// ============ B 节流与上限 ============
console.log('\n[B] 节流（防刷屏）与同屏上限');
wrap = makeEl(); ctx = makeCtx(wrap);
ctx.toast('与服务断开', 'x');
ctx.toast('与服务断开', 'y');       // 同标题、同一时刻 → 应被节流吞掉
check(wrap.children.length === 1, 'T9 同标题 5 秒内只弹一次（防断线刷屏）', 'children=' + wrap.children.length);

ctx.__now += 6000;                  // 过了节流窗口
ctx.toast('与服务断开', 'z');
check(wrap.children.length === 2, 'T10 过了节流窗口后同标题能再弹', 'children=' + wrap.children.length);

wrap = makeEl(); ctx = makeCtx(wrap);
ctx.toast('A', '1'); ctx.toast('B', '2'); ctx.toast('C', '3'); ctx.toast('D', '4');
check(wrap.children.length === 3, 'T11 同屏最多 3 条（超了掐最老的）', 'children=' + wrap.children.length);
check(wrap.children.map(c => c.innerHTML).join('|').indexOf('>A<') < 0, 'T12 掐掉的是最早那条 A');
check(wrap.children.map(c => c.innerHTML).join('|').indexOf('>D<') >= 0, 'T13 最新的 D 保留');

// ============ C 关闭 ============
console.log('\n[C] 关闭：点击 / 自动 / 摘节点');
wrap = makeEl(); ctx = makeCtx(wrap);
ctx.toast('扫码失败', '网络错误');
const node = wrap.children[0];
node._handlers.click();                     // 模拟点击
check(node.classList.contains('out'), 'T14 点击后进入退场状态（加 out class）');
const before = ctx.__timers.length;
// 退场动画结束后（200ms）应把节点摘掉
ctx.__timers.forEach(t => { t.ms -= 200; });
elapseTo(ctx, ctx.__now);
check(wrap.children.length === 0, 'T15 退场后节点从 DOM 摘掉（不会永久堆着）', 'children=' + wrap.children.length);

wrap = makeEl(); ctx = makeCtx(wrap);
ctx.toast('自动关闭', '5 秒后消失');
const node2 = wrap.children[0];
// 到 5000ms 时自动 close 应被触发
ctx.__timers.forEach(t => { t.ms -= 5000; });
elapseTo(ctx, ctx.__now + 5000);
check(node2.classList.contains('out'), 'T16 到 5 秒自动进入退场（不用手动关）');
ctx.__timers.forEach(t => { t.ms -= 200; });
elapseTo(ctx, ctx.__now);
check(wrap.children.length === 0, 'T17 自动关闭后节点也被摘掉', 'children=' + wrap.children.length);

// 重复点关闭不应报错（close 有幂等保护）
try {
  node2._handlers.click();
  ok('T18 已关闭的节点再点关闭不报错（幂等）');
} catch (e) { ng('T18 关闭幂等', e.message); }

// ============ D 异常环境 ============
console.log('\n[D] 异常环境');
const ctxNoWrap = {
  console, __now: 1, __timers: [],
  Date: { now: () => 1 },
  setTimeout: () => 0,
  document: { createElement: () => makeEl() },
  $: () => null,                     // 容器不存在（比如页面结构被改坏）
};
vm.createContext(ctxNoWrap);
try {
  vm.runInContext(fnSrc, ctxNoWrap);
  ctxNoWrap.toast('随便', '什么');
  ok('T19 容器不存在时不崩（静默跳过）');
} catch (e) { ng('T19 缺容器防御', e.message); }

// ============ 汇总 ============
console.log('\n' + '='.repeat(74));
console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
if (fails.length) { console.log('\n失败项:'); fails.forEach(f => console.log('  ✗', f)); }
else console.log('全部通过');
console.log('='.repeat(74));
process.exit(FAIL ? 1 : 0);
