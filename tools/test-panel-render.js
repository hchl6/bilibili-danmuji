/**
 * 点歌机面板渲染逻辑测试
 * 从 public/index.html 里抽出渲染函数，在最小 DOM stub 里执行，
 * 重点验证：歌名/歌手转义（防 innerHTML 被 & < > " ' 撑破）、队列/搜索列表结构、异常输入不崩。
 */
const fs = require('fs');
const path = require('path');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');   // P4-1：内联脚本已抽到 public/app.js

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(46)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(46)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);

// ★npRender / setSpeaking / setSpeakEnd 必须一起抽★
// renderMusicStatus 末尾会调 npRender 更新状态条右段；只抽 renderMusicStatus 不抽它，
// 测试会在运行时抛 `npRender is not defined` 直接崩在加载阶段。
// setSpeaking / setSpeakEnd 是真正被业务（WS 消息）调用的入口 —— 只测 npRender 属于
// 「函数测了接线没测」，所以这两个也抽出来当入口验。
// ★v6.3 加 fmtDur / renderOnlineResults★ 在线搜歌那套的渲染也要在射程内：
// 它依赖 fmtDur（时长显示），只抽 renderOnlineResults 会在 vm 里报 fmtDur is not defined。
// ★P3-1★ 两套搜索已收敛为 SearchController：抽 renderSearchList + makeSearchController +
//   两份参数 cfg（差异只在参数）；旧 renderOnlineResults 已删。
console.log('='.repeat(72));
console.log('点歌机面板渲染测试');
console.log('='.repeat(72));

// P4-3b：这些函数现在从 public/app.js 的 module.exports 拿（不再抽源码）
const need = ['mqEsc', 'fmtDur', 'renderSearchList', 'makeSearchController', 'renderMusicResults',
  'renderMusicStatus', 'musicSetLibraryInfo', 'npRender', 'setSpeaking', 'setSpeakEnd'];

// 最小 DOM stub
const els = {};
/**
 * 最小元素 stub。
 * ★style 必须带 setProperty / removeProperty★ npRender 用它们写 `--np-dist`；
 *   真 DOM 的 style 是 CSSStyleDeclaration，只给个 `{}` 会 TypeError。
 * ★classList 必须带 add / remove★ 同理，真 classList 有这两个方法（原来只做了 toggle/contains）。
 * ★addEventListener 必须能收集回调★（2026-12-10 加，为测 N1）：
 *   面板逻辑大量挂在 "输入变了就重绘" 上，这类行为**没有可直接调用的函数入口** ——
 *   只测 renderMusicResults 等于只测了「被调用之后画得对不对」，
 *   「什么时候会被调用」完全在射程之外。收下回调再手动触发，才能验到接线本身。
 *   只收不派发：不模拟冒泡/捕获，够用就行，是真 DOM 的极简子集。
 * ★querySelector 只在传了 children 时才挂★ 不传就保持"没有这个方法"的形态 ——
 *   npRender 内部对它的缺失做了防御，正好被其余元素一并验到。
 */
function makeEl(id, opts) {
  const o = opts || {};
  const el = {
    id, innerHTML: '', textContent: '', title: '', value: '',
    scrollWidth: o.scrollWidth || 0,
    clientWidth: o.clientWidth || 0,
    _ev: {},
    addEventListener(ev, fn) { (this._ev[ev] = this._ev[ev] || []).push(fn); },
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
['musicResults', 'musicNow', 'musicNowTitle', 'musicNowBy', 'musicQueue', 'musicQueueInfo', 'musicLibInfo', 'musicSearch',
 // ★在线搜歌那套是独立的 DOM 和独立的列表容器★（#onlineSearch / #onlineResults）
 // 面板里**有两套搜索**：本地歌库一套、在线搜歌一套。建 stub 时漏掉哪个，
 // 对应的 N1 就永远测不到 —— 上一次就是只按 #musicSearch 修的，少爷实测用的却是 #onlineSearch。
 'onlineSearch', 'onlineResults'].forEach(id => { els[id] = makeEl(id); });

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

// P4-3b：改为 require 真模块（app.js 底部 module.exports）；DOM stub 挂到 global（app.js 里 $ 读 document）
global.document = { getElementById: id => els[id] || null, activeElement: null };
global.window = {};
const app = require(path.join(__dirname, '..', 'public', 'app.js'));
const missing = need.filter(fn => typeof app[fn] !== 'function');
check(missing.length === 0, 'R0 渲染函数全部由 app.js 导出', missing.length ? '缺: ' + missing.join(',') : need.length + ' 个');
const ctx = {
  __mqEsc: app.mqEsc, __renderResults: app.renderMusicResults, __renderStatus: app.renderMusicStatus,
  __setLib: app.musicSetLibraryInfo, __npRender: app.npRender, __setSpeaking: app.setSpeaking,
  __setSpeakEnd: app.setSpeakEnd, __makeSearchCtl: app.makeSearchController,
  __localCfg: app.LOCAL_SEARCH_CFG, __onlineCfg: app.ONLINE_SEARCH_CFG,
};
ok('R1 渲染函数在 stub 环境加载成功');

// ★P3-1★ 本地搜索接线：真控制器实例（makeSearchController(...).bind()）——
//   input 清空→clear、Enter→submit 全在控制器里（本地/在线共用同一份实现，差异只在参数）。
//   不再单独抽内联 addEventListener：那种写法一重构就失去射程。
const localSent = [];
ctx.mqSend = m => localSent.push(m);
const localCtl = ctx.__makeSearchCtl({
  input: els['musicSearch'], box: els['musicResults'], cfg: ctx.__localCfg,
  send: kw => ctx.mqSend({ type: 'musicSearch', kw, limit: 30 }),
}).bind();
check((els['musicSearch']._ev.input || []).length > 0 && (els['musicSearch']._ev.keydown || []).length > 0,
  'R2 本地搜索 input/keydown 监听已由 controller.bind 注册',
  'input=' + (els['musicSearch']._ev.input || []).length + ' keydown=' + (els['musicSearch']._ev.keydown || []).length);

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

// ============ E N1：清空搜索框 → 结果列表同步重置（v6.3）============
// ★这一整段存在的理由★ 上面 D3 只验了「函数传 null 不崩」，
//   而 N1 的病灶根本不在函数内部，在**调用时机** —— 没有任何动作会去调用它。
//   所以这里测的是接线：从源码抽出的监听回调，喂一个 `{target:{value}}` 进去看列表变不变。
// ★前置必须先装满列表★ 否则「清空后是占位文案」这条断言在"本来就没结果"时也成立 → 假绿。
console.log('\n[E] N1 搜索框清空 → 结果列表同步重置');
const mqIn = els['musicSearch'];
const fireInput = v => {
  mqIn.value = v;
  (mqIn._ev.input || []).forEach(fn => fn({ target: { value: v } }));
};
// 装一把"有结果"的状态，后面每条都从这里出发
const seedResults = () => ctx.__renderResults([{ id: 't9', title: '唯一', artist: '告五人' }], '唯一');

if (!(mqIn._ev.input || []).length) {
  ng('E1 清空后回占位', 'input 监听没注册上（R2 已失败），无法验证接线');
} else {
  seedResults();
  check(els['musicResults'].innerHTML.includes('告五人'), 'E1 （前置）列表已装搜索结果');
  check(!els['musicResults'].innerHTML.includes('mq-empty'), 'E2 （前置）此刻不是占位文案');

  // ① 清空 → 必须回占位
  fireInput('');
  check(els['musicResults'].innerHTML.includes('mq-empty'), 'E3 清空输入框 → 列表回占位文案');
  check(!els['musicResults'].innerHTML.includes('告五人'), 'E4 清空后旧结果真的消失（不是叠着渲染）');

  // ② 纯空白也算清空 —— 用户删完字往往还剩一两个空格，trim 不到位这里就会漏
  seedResults();
  fireInput('   ');
  check(els['musicResults'].innerHTML.includes('mq-empty'), 'E5 只输入空格也算清空');

  // ③ 有字时绝不能清 —— 这条防的是"改过头"：把每次输入都当成清空
  seedResults();
  fireInput('唯一');
  check(!els['musicResults'].innerHTML.includes('mq-empty'), 'E6 输入非空 → 不清成占位（不误伤）');
  check(els['musicResults'].innerHTML.includes('告五人'), 'E7 输入非空 → 已有结果原样保留');
}

// ★第二处改动：空关键词提交（点「搜」/回车）也清列表 —— P3-1 起由 controller.submit() 统一负责★
// 为什么还要这一层：input 监听只接"用户改输入框"。如果 value 是被脚本改的、
//   或者将来给搜索框加了自动补全，回车/点「搜」仍是唯一的"提交"动作 —— 兜住它。
{
  const sent = [];
  ctx.mqSend = m => sent.push(m);
  try {
    seedResults();
    mqIn.value = '';
    localCtl.submit();
    check(els['musicResults'].innerHTML.includes('mq-empty'), 'E8 空关键词点「搜」→ 列表清空');
    check(sent.length === 0, 'E9 空关键词不发请求（省一次无用往返）');

    mqIn.value = ' 稻香 ';
    localCtl.submit();
    check(sent.length === 1 && sent[0].type === 'musicSearch', 'E10 有词时正常发搜索请求');
    check(sent[0] && sent[0].kw === '稻香', 'E11 关键词先 trim 再发', sent[0] && JSON.stringify(sent[0].kw));
    check(sent[0] && sent[0].limit === 30, 'E12 带上 limit=30', sent[0] && String(sent[0].limit));
  } catch (e) { ng('E8-E12 controller.submit 行为', e.message); }
}

// ============ F N1 在线搜歌：清空 → 结果收起（v6.3；P3-1 起走同一 SearchController）============
// ★为什么必须单独一组★ 面板里有**两套搜索**：本地歌库 #musicSearch、在线搜歌 #onlineSearch。
//   两组断言各自独立：以后只改一边、漏另一边，这里会直接变红，而不是"另一组全绿"把人骗过去。
console.log('\n[F] N1 在线搜歌：清空 → 结果收起');
const olIn = els['onlineSearch'];
const olBox = els['onlineResults'];
const sentOnline = [];
ctx.addLog = () => {};
ctx.mqSend = m => sentOnline.push(m);
// P3-1：在线控制器 = 同一个 makeSearchController + 不同参数（ONLINE_SEARCH_CFG / collapseOnClear=true）
const onlineCtl = ctx.__makeSearchCtl({
  input: olIn, box: olBox, cfg: ctx.__onlineCfg,
  send: kw => ctx.mqSend({ type: 'musicOnlineSearch', kw, limit: 15 }),
}).bind();
{
  try {
    onlineCtl.items = [{ name: '唯一' }];
    olBox.innerHTML = '上一轮的结果';
    olBox.style.display = '';
    onlineCtl.clear();
    check(olBox.innerHTML === '', 'F1 清空后列表内容真的清掉');
    check(olBox.style.display === 'none', 'F2 清空后列表收起（回到「从没搜过」的样子）');
    // ★这条是"只清 innerHTML 不够"的守门人★
    // 每条的 ＋ 是按索引取 onlineCtl.items（data-online=N），缓存不清 → 列表看着空了，
    // 点点残留的索引还能点到上一轮的歌。所以缓存必须跟着一起清。
    check(Array.isArray(onlineCtl.items) && onlineCtl.items.length === 0,
      'F3 清空后缓存同步清空（否则还能点到上一轮的歌）', JSON.stringify(onlineCtl.items));

    // 空关键词提交：收起 + 绝不发请求
    olBox.innerHTML = '上一轮'; olBox.style.display = ''; onlineCtl.items = [{ name: '唯一' }];
    olIn.value = '';
    onlineCtl.submit();
    check(olBox.style.display === 'none', 'F4 空关键词回车 → 结果收起');
    check(sentOnline.length === 0, 'F5 空关键词不发请求（省一次无用往返）');

    // 有词：正常发请求，且关键词先 trim
    olIn.value = ' 唯一 ';
    onlineCtl.submit();
    check(sentOnline.length === 1 && sentOnline[0].type === 'musicOnlineSearch', 'F6 有词正常发在线搜索请求');
    check(sentOnline[0] && sentOnline[0].kw === '唯一', 'F7 关键词先 trim 再发', sentOnline[0] && JSON.stringify(sentOnline[0].kw));
    check(sentOnline[0] && sentOnline[0].limit === 15, 'F8 带上 limit=15', sentOnline[0] && String(sentOnline[0].limit));
  } catch (e) { ng('F1-F8 在线清空/搜索行为', e.message); }
}

// 接线：input 监听（P3-1 起由 onlineCtl.bind() 注册；不再从源码单抽内联监听）
{
  try {
    const fireOl = v => {
      olIn.value = v;
      (olIn._ev.input || []).forEach(fn => fn({ target: { value: v } }));
    };
    check((olIn._ev.input || []).length > 0, 'F9a 在线搜索框 input 监听已注册（controller.bind）',
      'input=' + (olIn._ev.input || []).length);
    // 前置：必须先是"有结果"的状态，否则"清空后变空"在本来就空时也成立（假绿）
    olBox.innerHTML = '上一轮的结果'; olBox.style.display = ''; onlineCtl.items = [{ name: '唯一' }];
    fireOl('   ');
    check(olBox.innerHTML === '' && olBox.style.display === 'none', 'F9 清空输入框 → 列表收起');

    olBox.innerHTML = '上一轮的结果'; olBox.style.display = ''; onlineCtl.items = [{ name: '唯一' }];
    fireOl('唯一');
    check(olBox.innerHTML === '上一轮的结果', 'F10 输入非空 → 不清（不误伤正在搜的人）');
    check(onlineCtl.items.length === 1, 'F11 输入非空 → 缓存保留');
  } catch (e) { ng('F9-F11 在线 input 接线', e.message); }
}

// ============ G 迟到的结果不许顶出已清空的面板（v6.3，N1 同族路径；P3-1 归 onResponse）============
// 场景：在线搜歌要好几秒 → 用户等不及清空输入框 → 结果此刻才回来。
// 这道门是照输入框现状判断的（框空 = 用户已放弃本轮），所以这里正着测一遍：
// 框空时必须不显示、不留内容、不灌缓存。
console.log('\n[G] 在线结果迟到 → 输入框已空则丢弃');
const OL_LIST = [{ name: '唯一', singer: '告五人', duration: 254, source: 'kw' }];
olIn.value = '';
olBox.innerHTML = '残留的内容'; olBox.style.display = 'none'; onlineCtl.items = [];
onlineCtl.onResponse(OL_LIST, '唯一');
check(olBox.style.display === 'none', 'G1 框空时收到结果 → 不显示');
check(olBox.innerHTML === '', 'G2 框空时收到结果 → 不留内容');
// ★这条是缓存层的守门人★ 结果没画出来却把 items 灌满了，
// 就出现"看不见的条目照样点得动"—— 比列表残留更隐蔽。
check(onlineCtl.items.length === 0, 'G3 框空时收到结果 → 不灌缓存（否则能点到看不见的歌）');

olIn.value = '唯一';
onlineCtl.onResponse(OL_LIST, '唯一');
check(olBox.style.display === '', 'G4 框里有词 → 正常显示');
check(olBox.innerHTML.includes('唯一'), 'G5 结果正常渲染');
check(onlineCtl.items.length === 1, 'G6 缓存正常灌入');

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
