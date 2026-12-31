'use strict';

/**
 * 测试：P3-1 SearchController（public/index.html 内联脚本，抽取真实现来跑）
 *
 * 守的几条：
 *   ① 一套实现两套参数：本地 collapseOnClear=false（占位文案）/ 在线 true（收起）——差异只在参数
 *   ② clear() 三样一起清：列表 innerHTML + 占位/收起态 + items 缓存（不再有 onlineCache 第二份）
 *   ③ ★迟到结果闸门★ 输入框空着（含纯空白）→ onResponse 丢弃、不画、不灌缓存
 *   ④ 清空接线挂 input（× / Delete / 粘贴覆盖都接住）；Enter 提交；非空输入不误清
 *   ⑤ 模板转义不破（本地 title/artist、在线 name/singer/来源标签）与时长格式化
 *   ⑥ 静态：两处 makeSearchController 构造、已无 onlineCache / renderOnlineResults / clearOnlineResults / doOnlineSearch / mqDoSearch
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');   // P4-1：JS 已从 index.html 抽到 app.js

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  \u2713 ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + n + '  [' + (d || '断言失败') + ']'); }
};

// P4-3b：改为 require 真模块（app.js 底部 module.exports）；DOM 用 global stub 注入
const boxes = {};
global.document = { getElementById: id => boxes[id] || null, activeElement: null };
const app = require(path.join(__dirname, '..', 'public', 'app.js'));
const ctx = {
  __make: app.makeSearchController,
  __cfgLocal: app.LOCAL_SEARCH_CFG,
  __cfgOnline: app.ONLINE_SEARCH_CFG,
  __renderList: app.renderSearchList,
  __renderLegacy: app.renderMusicResults,
};

// ---- 最小元素 stub（收集监听） ----
function makeEl(value) {
  return {
    value: value || '', innerHTML: '', style: {}, _ev: {},
    addEventListener(ev, fn) { (this._ev[ev] = this._ev[ev] || []).push(fn); },
  };
}

const makeCtl = (kind, opts) => {
  const o = opts || {};
  const input = o.input || makeEl('');
  const box = o.box || makeEl('');
  const cfg = kind === 'local' ? ctx.__cfgLocal : ctx.__cfgOnline;
  const sent = o.sent || [];
  return {
    input, box, sent, cfg,
    ctl: ctx.__make(Object.assign({
      input, box, cfg,
      send: kw => sent.push(kw),
    }, o.extra || {})),
  };
};

function main() {
  console.log('\n[A] 构造 / 关键词 / submit');
  {
    const { ctl, input, box, sent } = makeCtl('local');
    ok('S1 控制器初值：items=[] lastKw=\'\' keyword 去空格',
      Array.isArray(ctl.items) && ctl.items.length === 0 && ctl.lastKw === '' && (input.value = '  稻香  ', ctl.keyword === '稻香'));

    input.value = '   ';
    const r1 = ctl.submit();
    ok('S2 空白关键词 submit → false、不清空输入、不发请求、显示占位',
      r1 === false && sent.length === 0 && box.innerHTML.includes('输入歌名或歌手搜索'), box.innerHTML || '空');

    input.value = '  稻香 ';
    const r2 = ctl.submit();
    ok('S3 关键词 submit → trim 后 send、lastKw 记录、返回 true',
      r2 === true && sent.length === 1 && sent[0] === '稻香' && ctl.lastKw === '稻香');
  }

  console.log('\n[B] clear() 差异只在参数：本地占位 / 在线收起');
  {
    const L = makeCtl('local'), O = makeCtl('online');
    L.ctl.items = [{ id: 't1', title: '唯一' }];
    L.ctl.lastKw = '唯一';
    let cleared = 0;
    L.ctl.onClear = () => { cleared++; };
    L.box.innerHTML = '旧列表';
    L.ctl.clear();
    ok('S5 本地 clear → 占位文案、items 清空、不动 display、onClear 触发',
      L.box.innerHTML.includes('输入歌名或歌手搜索') && L.ctl.items.length === 0 && L.ctl.lastKw === ''
      && L.box.style.display === undefined && cleared === 1,
      L.box.innerHTML);

    O.ctl.items = [{ name: '唯一', singer: '告五人', duration: 254, source: 'kw' }];
    O.box.innerHTML = '旧列表';
    O.box.style.display = '';
    O.ctl.clear();
    ok('S6 在线 clear → innerHTML 清空 + display:none（收起回没搜过）+ items 清空',
      O.box.innerHTML === '' && O.box.style.display === 'none' && O.ctl.items.length === 0,
      JSON.stringify({ html: O.box.innerHTML, display: O.box.style.display }));
    ok('S7 同一次 clear 再调用安全（幂等）', (() => { try { O.ctl.clear(); O.ctl.clear(); return O.box.innerHTML === ''; } catch (e) { return false; } })());
    ok('S8 差异确实来自 cfg.collapseOnClear 参数',
      L.cfg.collapseOnClear === false && O.cfg.collapseOnClear === true
      && L.ctl.collapseOnClear === false && O.ctl.collapseOnClear === true);
  }

  console.log('\n[C] onResponse：渲染 / 替换 / 空结果 / 迟到结果闸门');
  {
    const L = makeCtl('local');
    L.input.value = '唯一';
    const items = [{ id: 't1', title: '唯一', artist: '告五人' }];
    const okR = L.ctl.onResponse(items, '唯一');
    ok('S9 本地响应 → 渲染条目 + items=列表 + 返回 true',
      okR === true && L.ctl.items.length === 1 && L.box.innerHTML.includes('告五人') && L.box.innerHTML.includes('data-add="t1"'));
    ok('S10 本地重复响应 → 替换（不叠加）：第二次只有新结果',
      (() => { L.ctl.onResponse([{ id: 't2', title: '第二首', artist: '乙' }], '二'); return L.ctl.items.length === 1 && L.box.innerHTML.includes('第二首') && !L.box.innerHTML.includes('告五人'); })());
    L.ctl.onResponse([], '没这首歌');
    ok('S11 本地空结果 → 提示「没有搜到「关键词」」+ items 清空',
      L.box.innerHTML.includes('没有搜到「没这首歌」') && L.ctl.items.length === 0, L.box.innerHTML);
    L.box.innerHTML = 'x';
    const g = L.ctl.onResponse('not-array', '坏数据');
    ok('S12 非数组结果 → 当空处理不崩', g === true && L.ctl.items.length === 0 && L.box.innerHTML.includes('没有搜到'), L.box.innerHTML);

    const O = makeCtl('online');
    O.input.value = '唯一';
    O.box.style.display = 'none';
    const oi = [{ name: '唯一', singer: '告五人', duration: 254, source: 'kw' }];
    const okO = O.ctl.onResponse(oi, '唯一');
    ok('S13 在线响应 → 展开显示 + 条目带时长/来源标签/data-online 索引 + items 写入',
      okO === true && O.box.style.display === '' && O.ctl.items.length === 1
      && O.box.innerHTML.includes('4:14') && O.box.innerHTML.includes('酷我') && O.box.innerHTML.includes('data-online="0"'),
      O.box.innerHTML.slice(0, 120));
    O.ctl.onResponse([], '找不到');
    ok('S14 在线空结果（有关键词）→ 展开显示「在线没搜到「关键词」」+ items 清空',
      O.box.style.display === '' && O.box.innerHTML.includes('在线没搜到「找不到」') && O.ctl.items.length === 0, O.box.innerHTML);

    // ★迟到结果闸门★
    const O2 = makeCtl('online');
    O2.input.value = '';
    O2.box.innerHTML = '残留内容'; O2.box.style.display = '';
    O2.ctl.items = [{ name: '旧' }];
    const late = O2.ctl.onResponse(oi, '唯一');
    ok('S15 ★在线迟到★ 输入框空 → 返回 false、不画、display:none、items 清空',
      late === false && O2.box.innerHTML === '' && O2.box.style.display === 'none' && O2.ctl.items.length === 0, O2.box.innerHTML);

    const O3 = makeCtl('online');
    O3.input.value = '   ';
    ok('S16 纯空格的输入框也算「空」→ 迟到结果照样丢弃',
      O3.ctl.onResponse(oi, '唯一') === false && O3.ctl.items.length === 0);

    const L2 = makeCtl('local');
    L2.input.value = '唯一';
    L2.ctl.onResponse([{ id: 't1', title: '唯一', artist: 'A' }], '唯一');   // 先有结果
    L2.input.value = '';                                                      // 用户直接清空（未触发 input 监听也要挡）
    const lateL = L2.ctl.onResponse([{ id: 't9', title: '迟到结果', artist: 'B' }], '唯一');
    ok('S17 ★本地迟到★ 输入框空 → 丢弃且列表回占位（旧结果也清掉，不留残影）',
      lateL === false && L2.ctl.items.length === 0 && L2.box.innerHTML.includes('输入歌名或歌手搜索')
      && !L2.box.innerHTML.includes('唯一'), L2.box.innerHTML);
  }

  console.log('\n[D] 接线：input 清空 / 非空不误伤 / Enter 提交');
  {
    const { ctl, input, box, sent } = makeCtl('local');
    ctl.bind();
    ok('S18 bind 注册 input + keydown 各 1 个监听',
      (input._ev.input || []).length === 1 && (input._ev.keydown || []).length === 1);

    ctl.items = [{ id: 't1', title: '唯一', artist: '告五人' }];
    box.innerHTML = '<div>旧结果</div>';
    input.value = '   ';
    input._ev.input.forEach(fn => fn({ target: { value: '   ' } }));
    ok('S19 触发 input（纯空格）→ clear：items 清空 + 本地占位',
      ctl.items.length === 0 && box.innerHTML.includes('输入歌名或歌手搜索'), box.innerHTML);

    ctl.items = [{ id: 't1', title: '唯一', artist: '告五人' }];
    box.innerHTML = '<div>旧结果</div>';
    input.value = '唯一';
    input._ev.input.forEach(fn => fn({ target: { value: '唯一' } }));
    ok('S20 input 非空 → 不清（不误伤正在打字的人）',
      ctl.items.length === 1 && box.innerHTML === '<div>旧结果</div>');

    let prevented = 0;
    input._ev.keydown.forEach(fn => fn({ key: 'Enter', preventDefault: () => { prevented++; } }));
    ok('S21 Enter → preventDefault + submit 发请求', prevented === 1 && sent.length === 1 && sent[0] === '唯一');
    input._ev.keydown.forEach(fn => fn({ key: 'a', preventDefault: () => { prevented++; } }));
    ok('S22 非 Enter 按键 → 不提交', sent.length === 1 && prevented === 1);

    // 在线：input 清空 → 收起（同一实现，只是参数不同）
    const O = makeCtl('online');
    O.ctl.bind();
    O.box.innerHTML = '旧在线结果'; O.box.style.display = ''; O.ctl.items = [{ name: '唯一' }];
    O.input.value = '';
    O.input._ev.input.forEach(fn => fn({ target: { value: '' } }));
    ok('S23 在线 input 清空 → 同一 clear 走 collapse 分支（innerHTML=\'\' + display:none + items 空）',
      O.box.innerHTML === '' && O.box.style.display === 'none' && O.ctl.items.length === 0);
  }

  console.log('\n[E] 模板转义与文案（cfg 参数化）');
  {
    const L = makeCtl('local');
    L.input.value = 'x';
    L.ctl.onResponse([{ id: 'a"b', title: '<img src=x onerror=alert(1)>', artist: 'A & B' }], 'x');
    ok('S24 本地条目：恶意歌名/歌手/属性全部转义',
      !L.box.innerHTML.includes('<img src=x') && L.box.innerHTML.includes('&lt;img src=x')
      && L.box.innerHTML.includes('A &amp; B') && L.box.innerHTML.includes('data-add="a&quot;b"'),
      L.box.innerHTML.slice(0, 120));
    L.ctl.clear();
    ok('S25 本地空关键词占位 = 输入歌名或歌手搜索（clear 路径）', L.box.innerHTML.includes('输入歌名或歌手搜索'), L.box.innerHTML);

    const O = makeCtl('online');
    O.input.value = 'x';
    O.ctl.onResponse([{ name: '<b>歌</b>', singer: 'S & T', duration: 65, source: 'kg' },
    { name: 'B站曲', singer: '', source: 'bili' }, { name: '未知源', singer: '', source: '<x>' }], 'x');
    const h = O.box.innerHTML;
    ok('S26 在线条目：转义 + 时长 1:05 + 标签映射（kg→酷狗/bili→B站/未知源转义）',
      !h.includes('<b>歌</b>') && h.includes('&lt;b&gt;歌&lt;/b&gt;') && h.includes('S &amp; T')
      && h.includes('1:05') && h.includes('酷狗') && h.includes('B站') && h.includes('&lt;x&gt;'),
      h.slice(0, 160));
    ok('S27 两套空关键词占位文案来自 cfg.emptyHtml（本地/在线各自文案）',
      ctx.__cfgLocal.emptyHtml('').includes('输入歌名或歌手搜索') && ctx.__cfgOnline.emptyHtml('').includes('输入歌名搜索')
      && ctx.__cfgOnline.emptyHtml('').includes('在线没搜到') === false);

    // 兼容包装：旧 renderMusicResults 仍活（check-panel-ids / 旧渲染测试）
    boxes.musicResults = makeEl('');
    ctx.__renderLegacy([], '');
    ok('S28 renderMusicResults 兼容入口 → 仍渲染本地占位',
      boxes.musicResults.innerHTML.includes('输入歌名或歌手搜索'));
    ctx.__renderLegacy([{ id: 'z1', title: '兼容曲', artist: 'A' }], '兼容');
    ok('S28b renderMusicResults 正常条目仍渲染（委托 renderSearchList + LOCAL_SEARCH_CFG）',
      boxes.musicResults.innerHTML.includes('兼容曲') && boxes.musicResults.innerHTML.includes('data-add="z1"'));
  }

  console.log('\n[F] 静态：只剩一处实现（只保留 P3-1 结构）');
  {
    ok('S29 index.html 有两处 makeSearchController 构造（本地 + 在线）',
      (js.split('makeSearchController({').length - 1) === 2);
    ok('S29b handleMusicResult 的 onlineSearch 结果走 onlineSearchCtl.onResponse（2 处：成功/失败）',
      (js.split('onlineSearchCtl.onResponse(').length - 1) === 2);
    // 注意用行首锚定：注释里还写着「原来的 `let onlineCache = []` 已删除」字样
    ok('S30 旧的第二份缓存/双实现已删除（无声明残留）',
      !/^let\s+onlineCache\s*=/m.test(js) && !/^function\s+renderOnlineResults\s*\(/m.test(js)
      && !/^  const\s+clearOnlineResults\s*=/m.test(js) && !/^  const\s+doOnlineSearch\s*=/m.test(js)
      && !/^  const\s+mqDoSearch\s*=/m.test(js));
    ok('S30b onlineSearchCtl 顶层声明（handleMusicResult 能访问），init 内赋值',
      /^let onlineSearchCtl = null;/m.test(js) && js.includes('onlineSearchCtl = makeSearchController({'));
    ok('S30c 两套的发送接线差异保留（本地 limit 30 / 在线 limit 15 + 日志）',
      js.includes("send: kw => mqSend({ type: 'musicSearch', kw, limit: 30 }),")
      && js.includes("mqSend({ type: 'musicOnlineSearch', kw, limit: 15 });")
      && js.includes("addLog('info', '🌐 在线搜索：' + kw);"));
    ok('S31 唯一的迟到结果闸门代码在 makeSearchController.onResponse 里',
      /if \(!this\.keyword\) \{ this\.clear\(\); return false; \}/.test(js));
    ok('S31b 清空监听只挂在控制器 bind()（input 清空 → clear）',
      /input', \(\) => \{\s*if \(!this\.keyword\) this\.clear\(\);/.test(js));
    ok('S32 本地/在线差异仅参数：两处 cfg 常量 + collapseOnClear 只在 cfg 里定义',
      /const LOCAL_SEARCH_CFG = \{\s*collapseOnClear: false,/.test(js)
      && /const ONLINE_SEARCH_CFG = \{\s*collapseOnClear: true,/.test(js));
  }

  console.log('\n' + '='.repeat(86));
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
  console.log('='.repeat(86));
  process.exit(fail === 0 ? 0 : 1);
}

main();
