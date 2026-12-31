'use strict';
// 测试：P3-2 前端最小 store（dmStore / storeSet）—— 抽 index.html 真实现来跑
const fs = require('fs');
const path = require('path');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');   // 静态锚点仍读源码文本

// P4-3b：改为 require 真模块（app.js 底部 module.exports）；DOM 用 global stub 注入
const boxes = { musicResults: { innerHTML: '', style: {} } };
global.document = { getElementById: id => boxes[id] || null, activeElement: null };
const app = require(path.join(__dirname, '..', 'public', 'app.js'));
const ctx = {
  __make: app.makeSearchController, __local: app.LOCAL_SEARCH_CFG, __online: app.ONLINE_SEARCH_CFG,
  __render: app.renderMusicResults, __store: app.dmStore, __set: app.storeSet,
};

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  ok   ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  FAIL ' + n + '  [' + (d || '') + ']'); }
};

const makeEl = v => ({ value: v || '', innerHTML: '', style: {}, addEventListener() {} });
const mk = kind => {
  const input = makeEl(''), box = makeEl('');
  return { input, box, ctl: ctx.__make({ input, box, cfg: kind === 'local' ? ctx.__local : ctx.__online, send: () => {} }) };
};

console.log('\n[T] P3-2 最小 store');
const st = ctx.__store;
ok('T1 dmStore 四段结构初值', st.cfg === null && st.conn && st.conn.state === 'idle' && st.music === null
  && st.search && Array.isArray(st.search.local.items) && Array.isArray(st.search.online.items));

ctx.__set({ cfg: { a: 1 } });
ctx.__set({ conn: { state: 'connected', ok: true } });
ctx.__set({ music: { paused: false } });
ok('T2 storeSet 写 cfg/conn/music', st.cfg.a === 1 && st.conn.state === 'connected' && st.conn.ok === true && st.music.paused === false);
ctx.__set({ conn: { msg: '已连接' } });
ok('T2b conn 局部合并保留旧字段', st.conn.state === 'connected' && st.conn.msg === '已连接');

const L = mk('local');
L.input.value = '唯一';
L.ctl.onResponse([{ id: 't1', title: '唯一' }], '唯一');
ok('T3 local onResponse 写 store.search.local', st.search.local.items.length === 1 && st.search.local.kw === '唯一' && st.search.online.items.length === 0);
L.ctl.clear();
ok('T4 local clear 清 store.search.local', st.search.local.items.length === 0 && st.search.local.kw === '');

const O = mk('online');
O.input.value = '光年';
O.ctl.onResponse([{ name: '光年之外', singer: 'GEM', source: 'bili', duration: 200 }], '光年');
ok('T5 online 写 online 槽、不动 local', st.search.online.items.length === 1 && st.search.online.kw === '光年' && st.search.local.items.length === 0);
O.ctl.clear();
ok('T5b online clear 只清 online', st.search.online.items.length === 0 && st.search.local.items.length === 0);

ctx.__set({ search: { local: { items: [{ id: 't9', title: '店里歌', artist: 'A' }], kw: '店里' } } });
ctx.__render();
ok('T6 renderMusicResults() 缺参从 store 读并渲染', String(boxes.musicResults.innerHTML).includes('店里歌'));
ctx.__render([{ id: 'x1', title: '参数优先曲', artist: 'B' }], '参数');
ok('T6b 显式传参仍优先（兼容旧调用/旧测试）', String(boxes.musicResults.innerHTML).includes('参数优先曲'));

ok('T7 applyCfg 缺参读 store 静态锚', js.includes("if (cfg === undefined && typeof dmStore !== 'undefined') cfg = dmStore.cfg"));
ok('T8 setStatus 缺参读 store 静态锚', /function setStatus\(text, ok\) \{[\s\S]{0,260}typeof dmStore/.test(js));
ok('T9 ws cfg 先 storeSet 再 applyCfg()', js.includes('storeSet({ cfg: msg.cfg || {} });') && js.includes('\n      applyCfg();'));
ok('T10 ws status 写 conn', js.includes('storeSet({ conn: { state: msg.state'));
ok('T11 renderMusicStatus 写 store.music + 缺参读', js.includes('storeSet({ music: st })') && js.includes('dmStore.music : null'));
ok('T12 SearchController 有 slot（local/online 分槽）', js.includes("slot: o.slot || (o.cfg === ONLINE_SEARCH_CFG ? 'online' : 'local')"));

console.log('\n' + '='.repeat(60));
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
