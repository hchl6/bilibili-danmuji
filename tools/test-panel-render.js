/**
 * 点歌机面板渲染逻辑测试
 * 从 public/index.html 里抽出渲染函数，在最小 DOM stub 里执行，
 * 重点验证：歌名/歌手转义（防 innerHTML 被 & < > " ' 撑破）、队列/搜索列表结构、异常输入不崩。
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
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(46)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(46)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);

// 按大括号配对，从源码里精确切出一个函数（不用正则一把梭，避免嵌套 } 切断）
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

// ★npRender / setSpeaking / setSpeakEnd 必须一起抽★
// renderMusicStatus 末尾会调 npRender 更新状态条右段；只抽 renderMusicStatus 不抽它，
// 测试会在运行时抛 `npRender is not defined` 直接崩在加载阶段。
// setSpeaking / setSpeakEnd 是真正被业务（WS 消息）调用的入口 —— 只测 npRender 属于
// 「函数测了接线没测」，所以这两个也抽出来当入口验。
const need = ['mqEsc', 'renderMusicStatus', 'renderMusicResults', 'musicSetLibraryInfo', 'npRender', 'setSpeaking', 'setSpeakEnd'];
const parts = [];
const missing = [];
for (const fn of need) {
  const src = extractFn(fn);
  if (src) parts.push(src);
  else missing.push(fn);
}

console.log('='.repeat(72));
console.log('点歌机面板渲染测试');
console.log('='.repeat(72));
check(missing.length === 0, 'R0 渲染函数全部提取成功', missing.length ? '缺: ' + missing.join(',') : `${parts.length} 个`);

// 最小 DOM stub
const els = {};
/**
 * 最小元素 stub。
 * ★style 必须带 setProperty / removeProperty★ npRender 用它们写 `--np-dist`；
 *   真 DOM 的 style 是 CSSStyleDeclaration，只给个 `{}` 会 TypeError。
 * ★classList 必须带 add / remove★ 同理，真 classList 有这两个方法（原来只做了 toggle/contains）。
 * ★querySelector 只在传了 children 时才挂★ 不传就保持"没有这个方法"的形态 ——
 *   npRender 内部对它的缺失做了防御，正好被其余元素一并验到。
 */
function makeEl(id, opts) {
  const o = opts || {};
  const el = {
    id, innerHTML: '', textContent: '', title: '', value: '',
    scrollWidth: o.scrollWidth || 0,
    clientWidth: o.clientWidth || 0,
    style: {
      _p: {},
      setProperty(k, v) { this._p[k] = v; },
      removeProperty(k) { delete this._p[k]; },
    },
    classList: {
      _s: new Set(),
      toggle(c, v) { v ? this._s.add(c) : this._s.delete(c); },
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); },
    },
  };
  if (o.children) el.querySelector = sel => o.children[sel] || null;
  return el;
}
['musicResults', 'musicNow', 'musicNowTitle', 'musicNowBy', 'musicQueue', 'musicQueueInfo', 'musicLibInfo'].forEach(id => { els[id] = makeEl(id); });

// ---- 播放状态条（双段）----
// 造三层，因为 npRender 的滚动判定正好架在这三层上：
//   最内 span 的 scrollWidth（内容实际宽度）　vs　中间 .np-tx 的 clientWidth（可视宽度）
// 外层 .np-seg 只负责 classList（on 高亮）和 title。
function npLane() {
  const inner = makeEl('inner');
  const tx = makeEl('tx', { children: { span: inner } });
  return { inner, tx };
}
const npSP = npLane(), npMU = npLane();
els['npSpeech'] = makeEl('npSpeech', { children: { '.np-tx': npSP.tx } });
els['npMusic'] = makeEl('npMusic', { children: { '.np-tx': npMU.tx } });

const ctx = {
  console,
  document: { getElementById: id => els[id] || null, activeElement: null },
  $: id => els[id] || null,
  musicLibTotal: 0,
  window: {},
};
vm.createContext(ctx);

const code = parts.join('\n\n') + '\n;globalThis.__mqEsc = mqEsc; globalThis.__renderResults = renderMusicResults; globalThis.__renderStatus = renderMusicStatus; globalThis.__setLib = musicSetLibraryInfo; globalThis.__npRender = npRender; globalThis.__setSpeaking = setSpeaking; globalThis.__setSpeakEnd = setSpeakEnd;';
try {
  vm.runInContext(code, ctx);
  ok('R1 渲染函数在 stub 环境加载成功');
} catch (e) {
  ng('R1 渲染函数加载', e.message);
  console.log('\n结果: PASS ' + PASS + ' / FAIL ' + FAIL);
  process.exit(1);
}

// ============ A 转义 ============
console.log('\n[A] HTML 转义（防 innerHTML 撑破）');
const esc = ctx.__mqEsc;
check(esc('<script>') === '&lt;script&gt;', 'A1 尖括号转义', esc('<script>'));
check(esc('A & B') === 'A &amp; B', 'A2 & 转义', esc('A & B'));
check(esc('say "hi"') === 'say &quot;hi&quot;', 'A3 双引号转义', esc('say "hi"'));
check(esc("it's") === 'it&#39;s', 'A4 单引号转义', esc("it's"));
check(esc(null) === '' && esc(undefined) === '', 'A5 null/undefined 转空串');
check(esc('周杰伦 - 稻香') === '周杰伦 - 稻香', 'A6 正常中文不变');

// ============ B 搜索结果渲染 ============
console.log('\n[B] 搜索结果渲染');
ctx.__renderResults([{ id: 't1', title: '光年之外', artist: 'G.E.M.邓紫棋' }], '光年');
let h = els['musicResults'].innerHTML;
check(h.includes('光年之外') && h.includes('G.E.M.邓紫棋'), 'B1 正常曲目渲染');
check(h.includes('data-add="t1"'), 'B2 带点歌按钮数据');

ctx.__renderResults([{ id: 't2', title: '<img src=x onerror=alert(1)>', artist: 'A & B' }], 'x');
h = els['musicResults'].innerHTML;
check(!h.includes('<img src=x'), 'B3 恶意歌名不会生成真标签', h.includes('&lt;img') ? '已转义为 &lt;img' : '');
check(h.includes('&amp;'), 'B4 歌手含 & 已转义');

ctx.__renderResults([], '');
check(els['musicResults'].innerHTML.includes('mq-empty'), 'B5 空结果提示');

ctx.__renderResults([], '不存在的歌');
check(els['musicResults'].innerHTML.includes('没有搜到'), 'B6 无结果带关键词提示');

// ============ C 播放状态渲染 ============
console.log('\n[C] 播放/队列状态渲染');
ctx.__renderStatus({
  libraryCount: 21, playing: true, procAlive: true,
  current: { title: 'G.E.M.邓紫棋 - 光年之外', artist: 'G.E.M.邓紫棋', uname: '观众甲' },
  queue: [
    { pos: 1, title: '告五人 - 唯一', artist: '告五人', uname: '乙', priority: false },
    { pos: 2, title: '薛之谦 - 我好像在哪见过你', artist: '薛之谦', uname: '丙', priority: true },
  ],
  size: 2,
});
check(els['musicNow'].style.display === 'flex', 'C1 正在播放区显示');
check(els['musicNowTitle'].textContent.includes('光年之外'), 'C2 当前曲目正确', els['musicNowTitle'].textContent);
check(els['musicNowBy'].textContent.includes('观众甲'), 'C3 点歌人显示');
check(els['musicLibInfo'].textContent === '歌库 21 首', 'C4 歌库数量显示', els['musicLibInfo'].textContent);
check(els['musicQueueInfo'].textContent === '队列 2 首', 'C5 队列数量', els['musicQueueInfo'].textContent);
const qh = els['musicQueue'].innerHTML;
check(qh.includes('告五人 - 唯一') && qh.includes('薛之谦'), 'C6 队列项渲染');
check(qh.includes('data-del="1"') && qh.includes('data-del="2"'), 'C7 删除按钮带正确位置');
check((qh.match(/class="mq-item pri"/g) || []).length === 1, 'C8 插队项标记（只有1个）');

// 空闲状态
ctx.__renderStatus({ libraryCount: 21, playing: false, procAlive: true, current: null, queue: [], size: 0 });
check(els['musicNow'].style.display === 'none', 'C9 空闲时隐藏播放区');
check(els['musicQueueInfo'].textContent === '队列空闲', 'C10 空闲队列提示');

// ============ D 异常输入 ============
console.log('\n[D] 异常输入不崩');
try {
  ctx.__renderStatus(null);
  ok('D1 renderMusicStatus(null) 不崩');
} catch (e) { ng('D1 renderMusicStatus(null)', e.message); }
try {
  ctx.__renderStatus({ libraryCount: undefined, playing: true, current: null, queue: null });
  ok('D2 字段缺失不崩');
} catch (e) { ng('D2 字段缺失', e.message); }
try {
  ctx.__renderResults(null, null);
  ok('D3 renderMusicResults(null) 不崩');
} catch (e) { ng('D3 renderMusicResults(null)', e.message); }
try {
  ctx.__renderStatus({ libraryCount: 5, playing: true, current: { title: '', artist: '' }, queue: [{ pos: 1, title: '', artist: '', uname: '' }], size: 1 });
  ok('D4 空字符串歌名不崩');
} catch (e) { ng('D4 空字符串', e.message); }

// ============ N 播放状态条（双段：朗读 | 音乐）============
// ★这一组是「改了 UI 就必须有新断言」的落实处★
// 原来的状态显示分散在 #nowPlaying（朗读）与 #musicNow（音乐），且**没有任何断言盯着它们**。
// 这次合并成 #npBar 两段 —— 如果只靠"跑一遍老测试全绿"是**完全测不到**的：
// 老测试只断言 musicNow 的 display 和标题，而我改的是它的邻居。
// 每改一处先自问「哪条断言会因为我改错而变红」，答不上来就说明压根没测。
console.log('\n[N] 播放状态条（双段：朗读 | 音乐）');

const npSp = els['npSpeech'], npMu = els['npMusic'];
const spTx = npSP.tx, spIn = npSP.inner, muTx = npMU.tx, muIn = npMU.inner;

// 每次断言前把两段重置回初始，避免上一条留下的 roll / --np-dist 污染下一条
function npResetAll() {
  spIn.textContent = ''; spTx.classList.remove('roll'); spIn.style._p = {};
  muIn.textContent = ''; muTx.classList.remove('roll'); muIn.style._p = {};
  spIn.scrollWidth = 0; spTx.clientWidth = 0;
  muIn.scrollWidth = 0; muTx.clientWidth = 0;
}

// --- 左段：朗读（走真业务入口 setSpeaking / setSpeakEnd，不是直接调 npRender）---
npResetAll();
ctx.__setSpeaking('小明：这歌真好听');
check(spIn.textContent === '小明：这歌真好听', 'N1 朗读开始 → 左段显示内容', spIn.textContent);
check(npSp.classList.contains('on'), 'N2 朗读中左段高亮');
check(npSp.title === '小明：这歌真好听', 'N3 完整文本写进 title（滚不过来时悬停可看全）', npSp.title);
ctx.__setSpeakEnd();
check(spIn.textContent === '空闲', 'N4 朗读结束 → 左段回「空闲」', spIn.textContent);
check(!npSp.classList.contains('on'), 'N5 朗读结束左段取消高亮');

// --- 右段：音乐三种状态（在播 / 有队列 / 全空闲 / 功能关闭）---
npResetAll();
ctx.__renderStatus({ libraryCount: 5, playing: true, current: { title: '光年之外', artist: '邓紫棋', uname: '观众甲' }, queue: [], size: 0 });
check(muIn.textContent === '光年之外 - 邓紫棋  ← 观众甲', 'N6 在播 → 「歌名 - 歌手 ← 点歌人」', muIn.textContent);
check(npMu.classList.contains('on'), 'N7 在播时右段高亮');

npResetAll();
ctx.__renderStatus({ libraryCount: 5, playing: false, current: null, queue: [{ pos: 1, title: 'A', artist: '', uname: 'u' }], size: 1 });
check(muIn.textContent === '队列 1 首等待', 'N8 没歌但有队列 → 报队列数（不再静默消失）', muIn.textContent);
check(npMu.classList.contains('on'), 'N9 有歌在排队也算"有事"→ 高亮');

npResetAll();
ctx.__renderStatus({ libraryCount: 5, playing: false, current: null, queue: [], size: 0 });
check(muIn.textContent === '未放歌', 'N10 彻底空闲 → 「未放歌」', muIn.textContent);
check(!npMu.classList.contains('on'), 'N11 彻底空闲右段不高亮');

npResetAll();
ctx.__renderStatus({ libraryCount: 5, playing: false, current: null, queue: [], size: 0, disabled: true });
check(muIn.textContent === '点歌未启用', 'N12 点歌总开关关着 → 明说「未启用」（别误导成普通空闲）', muIn.textContent);

// --- 滚动行为：超长才滚（"轮播"的核心，也是最容易写成"一律滚"的地方）---
npResetAll();
spIn.scrollWidth = 300; spTx.clientWidth = 100;     // 内容 300 > 可视 100
ctx.__setSpeaking('这是一条特别长的弹幕内容用来把可视区域撑满看看会不会滚');
check(spTx.classList.contains('roll'), 'N13 内容超宽 → 加 roll（开始来回滚）');
const npDist = String(spIn.style._p['--np-dist']);
check(/^-\d+px$/.test(npDist) && parseInt(npDist, 10) <= -200,
  'N14 写入负向滚动距离（把超出的部分移进可视区）', npDist);
check(/s$/.test(String(spIn.style.animationDuration)), 'N15 设了动画时长（距离越长走得越久，速度恒定）', String(spIn.style.animationDuration));

npResetAll();
spIn.scrollWidth = 50; spTx.clientWidth = 100;      // 内容比可视还窄
ctx.__setSpeaking('短');
check(!spTx.classList.contains('roll'), 'N16 内容不超宽 → 不加 roll（短文字晃起来很干扰）');
check(!spIn.style._p['--np-dist'], 'N17 不超宽时没有残留的滚动距离');

npResetAll();
spIn.scrollWidth = 300; spTx.clientWidth = 100;
ctx.__setSpeaking('很长很长很长很长很长很长很长的内容');
check(spTx.classList.contains('roll'), 'N18 （前置）超长时进入滚动');
spIn.scrollWidth = 20;                              // 内容变短了
ctx.__setSpeaking('短');
check(!spTx.classList.contains('roll'), 'N19 超长变短后滚动必须停（不残留无意义的动画）');

// --- 防御：真 DOM 之外的最小 stub（没有 querySelector）不许把测试拖崩 ---
try {
  ctx.__npRender('musicNow', '测试', true);   // musicNow 是没挂 children 的裸元素
  ok('N20 目标元素缺 querySelector 时不崩（防御生效）');
} catch (e) { ng('N20 缺 querySelector 防御', e.message); }
try {
  ctx.__npRender('根本不存在这个元素', 'x', true);
  ok('N21 目标元素不存在时不崩');
} catch (e) { ng('N21 元素不存在防御', e.message); }

// ============ 汇总 ============
console.log('\n' + '='.repeat(72));
console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
if (fails.length) { console.log('\n失败项:'); fails.forEach(f => console.log('  ✗', f)); }
else console.log('全部通过');
console.log('='.repeat(72));
process.exit(FAIL ? 1 : 0);
