/**
 * 右栏折叠分组测试（2026-12-09）
 *
 * 从 public/index.html 抽出 initRightFold 函数体，在最小 DOM stub 里跑。
 * 重点验证的是**容易写错、且错了很难发现**的几条：
 *   · 存档恢复只认 true（脏数据不能把整栏收起来）
 *   · 点标题翻转折叠，且折叠态真的写进 localStorage
 *   · 展开后存档里不留 true（"只存折起来的"策略不能漏）
 *   · key 的取值优先级：data-fold 属性 > 标题文本 > 序号
 *   · localStorage 不可用 / 存档不是 JSON / 容器不存在 → 一律不崩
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

// 按大括号配对精确切出函数（不用正则一把梭，避免嵌套 } 被切断）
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

// ============ 最小 DOM stub ============
// 只造 initRightFold 真正用到的那几样：getElementById / querySelector(All) /
// classList / dataset / firstChild.nodeValue / addEventListener。多造无益，反而掩盖真实依赖。
function makeCard(titleText, foldAttr) {
  const cls = new Set();
  const h2 = {
    firstChild: { nodeValue: titleText },
    _handlers: [],
    addEventListener(ev, fn) { if (ev === 'click') h2._handlers.push(fn); },
    // 允许指定事件 target：默认是 h2 自己，传参可模拟「点到了标题里的 ? 图标」
    click(target) {
      const t = target || h2;
      h2._handlers.forEach(f => f({ target: t }));
    },
  };
  const card = {
    dataset: foldAttr ? { fold: foldAttr } : {},
    classList: {
      add: c => cls.add(c),
      remove: c => cls.delete(c),
      contains: c => cls.has(c),
      toggle: c => { cls.has(c) ? cls.delete(c) : cls.add(c); },
    },
    querySelector: sel => (String(sel).indexOf('h2') >= 0 ? h2 : null),
    _h2: h2,
    _cls: cls,
  };
  return card;
}

function makeStorage(initialObj, throwOnSet) {
  const store = Object.assign({}, initialObj || {});
  return {
    getItem: k => (k in store ? store[k] : null),
    setItem: (k, v) => { if (throwOnSet) throw new Error('QuotaExceededError'); store[k] = v; },
    _store: store,
  };
}

function run(cards, storage, hasCol) {
  const ctx = {
    console,
    localStorage: storage,
    document: {
      getElementById: id => (hasCol !== false && id === 'colRight'
        ? { querySelectorAll: () => cards }
        : null),
    },
  };
  vm.createContext(ctx);
  vm.runInContext(fnSrc + '\ninitRightFold();', ctx);
  return ctx;
}

console.log('='.repeat(74));
console.log('右栏折叠分组测试');
console.log('='.repeat(74));

const fnSrc = extractFn('initRightFold');
check(!!fnSrc, 'F0 initRightFold 从源码提取成功');
if (!fnSrc) {
  console.log('\n结果: PASS ' + PASS + ' / FAIL ' + FAIL);
  process.exit(1);
}

// ============ A 初始状态恢复 ============
console.log('\n[A] 折叠状态恢复（存档 → 界面）');
let cards = [makeCard('屏蔽设置'), makeCard('弹幕小窗'), makeCard('点歌机')];
let st = makeStorage({});
run(cards, st);
check(cards.every(c => !c.classList.contains('folded')), 'F1 没有存档时三块全部展开（不改变原有习惯）');

cards = [makeCard('屏蔽设置'), makeCard('弹幕小窗'), makeCard('点歌机')];
st = makeStorage({ dmj_fold: JSON.stringify({ '点歌机': true }) });
run(cards, st);
check(cards[2].classList.contains('folded'), 'F2 存档记着「点歌机」→ 该块恢复成折叠');
check(!cards[0].classList.contains('folded'), 'F3 存档里没提的块保持展开');

// ★只认 true★ 存档可能是手工改过的、旧版本写的、或者被别的程序动过
cards = [makeCard('屏蔽设置'), makeCard('弹幕小窗'), makeCard('点歌机')];
st = makeStorage({ dmj_fold: JSON.stringify({ '屏蔽设置': 1, '弹幕小窗': 'yes', '点歌机': true }) });
run(cards, st);
check(!cards[0].classList.contains('folded'), 'F4 存档值为 1 → 不折叠（只认 true）');
check(!cards[1].classList.contains('folded'), 'F5 存档值为 "yes" → 不折叠（只认 true）');
check(cards[2].classList.contains('folded'), 'F6 同一次里值为 true 的正常折叠');

cards = [makeCard('屏蔽设置')];
st = makeStorage({ dmj_fold: 'not-json{{{' });
try {
  run(cards, st);
  check(!cards[0].classList.contains('folded'), 'F7 存档不是合法 JSON → 当作没存档，照常展开不崩');
} catch (e) { ng('F7 脏存档容错', e.message); }

// ============ B 点击翻转与存档 ============
console.log('\n[B] 点击标题：翻转 + 存档');
cards = [makeCard('屏蔽设置'), makeCard('弹幕小窗')];
st = makeStorage({});
run(cards, st);
cards[0]._h2.click();
check(cards[0].classList.contains('folded'), 'F8 点标题 → 折叠');
let raw = st._store['dmj_fold'];
let parsed = null;
try { parsed = JSON.parse(raw); } catch (e) { parsed = null; }
check(!!parsed && parsed['屏蔽设置'] === true, 'F9 折叠后写进 localStorage', String(raw));
check(!!parsed && parsed['弹幕小窗'] === undefined, 'F10 没折叠的块不写进存档（只存折起来的）', String(raw));

cards[0]._h2.click();
check(!cards[0].classList.contains('folded'), 'F11 再点一次 → 展开');
parsed = null;
try { parsed = JSON.parse(st._store['dmj_fold']); } catch (e) { parsed = null; }
// ★这条最容易漏★ 展开时如果只 classList.remove 不同步删存档，
// 下次打开又会莫名其妙折起来，用户会以为"设置自己变了"
check(!!parsed && parsed['屏蔽设置'] === undefined, 'F12 展开后存档里不再有它（不残留 true，否则下次又折起来）', String(st._store['dmj_fold']));

// ============ C key 取值优先级 ============
console.log('\n[C] key 取值优先级');
cards = [makeCard('屏蔽设置', 'block')];
st = makeStorage({ dmj_fold: JSON.stringify({ block: true }) });
run(cards, st);
check(cards[0].classList.contains('folded'), 'F13 有 data-fold 属性时用属性值当 key（属性优先于标题文本）');
check(cards[0].dataset.foldKey === 'block', 'F14 key 回写到 dataset.foldKey（存档时用得到）', cards[0].dataset.foldKey);

cards = [makeCard('自定义标题')];
st = makeStorage({ dmj_fold: JSON.stringify({ '自定义标题': true }) });
run(cards, st);
check(cards[0].classList.contains('folded'), 'F15 没有 data-fold 时用标题文本当 key');

// ============ D 异常环境不崩 ============
console.log('\n[D] 异常环境');
cards = [makeCard('屏蔽设置')];
st = makeStorage({}, true);   // setItem 一律抛（模拟 localStorage 被禁用 / 配额满）
try {
  run(cards, st);
  cards[0]._h2.click();
  check(cards[0].classList.contains('folded'), 'F16 localStorage 写失败时折叠照常生效（只是不记忆）');
} catch (e) { ng('F16 存储不可用防御', e.message); }

try {
  run([], makeStorage({}), false);   // getElementById 返回 null（容器不存在）
  ok('F17 找不到右侧栏容器时不崩');
} catch (e) { ng('F17 缺容器防御', e.message); }

// ============ E 折叠 CSS 的源码静态检查 ============
// ★这一组对应 2026-12-09 真机实测抓到的漏网★
// 右栏有些 .row 自带内联 style="...display:flex..."（点歌机的「成功提示音/失败提示音」那行），
// 内联样式优先级高于任何类选择器 —— 折叠 CSS 不带 !important 时，这些行折叠后照样留在卡片里。
// 假 DOM 单测**完全测不到**（stub 没有样式系统，classList 有 folded 就算过），
// 只能靠源码静态检查兜住"有人顺手把 !important 删掉"这种回归。
console.log('\n[E] 折叠 CSS 的源码静态检查');
const foldRuleMatch = /\.col-right\s+\.card\.folded\s*>\s*\*:not\(h2\)\s*\{([^}]*)\}/.exec(html);
const foldRule = foldRuleMatch ? foldRuleMatch[1] : null;
check(!!foldRule, 'F18 找到右栏折叠规则', foldRule ? foldRule.trim() : '未找到');
check(!!foldRule && /display\s*:\s*none\s*!important/.test(foldRule),
  'F19 折叠规则带 !important（否则带内联 display 的行会漏网）', foldRule ? foldRule.trim() : '');

// 证明这个 !important 不是"以防万一"：右栏里确实存在内联 display 的直接子元素
const rightColHtml = (() => {
  const i = html.indexOf('id="colRight"');
  return i < 0 ? '' : html.slice(i);
})();
check(/style="[^"]*display\s*:/.test(rightColHtml),
  'F20 右栏确实有内联 display 的元素（证明 !important 必需，不是冗余保险）');

// 选择器必须限定在右栏 —— 少爷只要求右栏，别把左栏（连接/播报/日志）和中栏（朗读设置）也收起来
// ★只匹配真正带 { 的 CSS 规则★ 否则注释里提到的 `.card.folded > *:not(h2)` 会造成误报
// （第一版就是这么误报的：正则扫全文件，连注释里的那串字一起匹配进去了）。
const foldRuleHeads = [];
const reAllFold = /([^{}]*?)\.card\.folded\s*>\s*\*:not\(h2\)\s*\{/g;
let mf;
while ((mf = reAllFold.exec(html))) foldRuleHeads.push(mf[1].trim());
const nakedHeads = foldRuleHeads.filter(h => !/\.col-right\s*$/.test(h));
check(foldRuleHeads.length > 0 && nakedHeads.length === 0,
  'F21 折叠规则没裸写（必须带 .col-right 前缀，不误伤左中栏）',
  '共 ' + foldRuleHeads.length + ' 条真规则，裸写 ' + nakedHeads.length + ' 条');

// ★双保险：点标题里的「?」图标不许折叠★
// 真实依赖是 tooltip 那段对 .info 调了 stopPropagation，但那是别处的既有逻辑，
// 这里再判一次 target，免得将来那边一改就变成"想看个说明，卡片被收起来了"。
cards = [makeCard('屏蔽设置')];
st = makeStorage({});
run(cards, st);
cards[0]._h2.click({ closest: sel => (sel === '.info' ? {} : null) });   // 模拟 target 是 ? 图标
check(!cards[0].classList.contains('folded'), 'F22 点「?」图标不折叠（双保险生效）');
// 对照：同一张卡正常点标题仍然要能折 —— 别把保险做成"点了没反应"
cards[0]._h2.click();
check(cards[0].classList.contains('folded'), 'F23 （对照）正常点标题仍能折叠');

// ============ 汇总 ============
console.log('\n' + '='.repeat(74));
console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
if (fails.length) { console.log('\n失败项:'); fails.forEach(f => console.log('  ✗', f)); }
else console.log('全部通过');
console.log('='.repeat(74));
process.exit(FAIL ? 1 : 0);
