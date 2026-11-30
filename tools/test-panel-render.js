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

const need = ['mqEsc', 'renderMusicStatus', 'renderMusicResults', 'musicSetLibraryInfo'];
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
function makeEl(id) {
  return {
    id, innerHTML: '', textContent: '', title: '', value: '',
    style: {},
    classList: { _s: new Set(), toggle(c, v) { v ? this._s.add(c) : this._s.delete(c); }, contains(c) { return this._s.has(c); } },
  };
}
['musicResults', 'musicNow', 'musicNowTitle', 'musicNowBy', 'musicQueue', 'musicQueueInfo', 'musicLibInfo'].forEach(id => { els[id] = makeEl(id); });

const ctx = {
  console,
  document: { getElementById: id => els[id] || null, activeElement: null },
  $: id => els[id] || null,
  musicLibTotal: 0,
  window: {},
};
vm.createContext(ctx);

const code = parts.join('\n\n') + '\n;globalThis.__mqEsc = mqEsc; globalThis.__renderResults = renderMusicResults; globalThis.__renderStatus = renderMusicStatus; globalThis.__setLib = musicSetLibraryInfo;';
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

// ============ 汇总 ============
console.log('\n' + '='.repeat(72));
console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
if (fails.length) { console.log('\n失败项:'); fails.forEach(f => console.log('  ✗', f)); }
else console.log('全部通过');
console.log('='.repeat(72));
process.exit(FAIL ? 1 : 0);
