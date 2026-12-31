'use strict';
// 测试：P4-1 面板 JS 从 index.html 抽成了独立静态文件 public/app.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  ok   ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  FAIL ' + n + '  [' + (d || '') + ']'); }
};

// index.html：只有外链 script、没有大段内联脚本
const inlineTags = html.match(/<script(?![^>]*\bsrc=)[^>]*>/gi) || [];
const srcTags = html.match(/<script[^>]*\bsrc=["']app\.js[^"']*["'][^>]*>/gi) || [];
ok('S1 index.html 只留一条外链 app.js 的 script 标签', srcTags.length === 1 && inlineTags.length === 0,
  'src=' + srcTags.length + ' inline=' + inlineTags.length);
ok('S2 script 标签带缓存版本参数', /<script\s+src="app\.js\?v=[^"]+"><\/script>/.test(html));
ok('S3 index.html 体积已瘦身（JS 已不在里面）', html.length < 60000, html.length + ' chars');
ok('S4 app.js 存在且足够大（含着全部前端逻辑）', app.length > 50000, app.length + ' chars');

// app.js 是合法 JS 且关键函数都在
let syntaxOk = true;
try { new vm.Script(app); } catch (e) { syntaxOk = false; }
ok('S5 app.js 是合法 JS', syntaxOk);
const need = ['const dmStore', 'function storeSet(', 'function makeSearchController(', 'function renderMusicResults(',
  'function applyCfg(', 'function setStatus(', 'function handleMusicResult(', 'function renderMusicStatus(', 'function connectWs('];
const miss = need.filter(n => !app.includes(n));
ok('S6 app.js 含关键函数/常量', miss.length === 0, miss.length ? ('缺: ' + miss.join(',')) : need.length + ' 项');

// index.html 的 HTML 结构还在（只抽了 JS）
const ids = ['id="musicSearch"', 'id="onlineSearch"', 'id="musicResults"', 'id="onlineResults"', 'id="status"', 'id="colRight"'];
const missId = ids.filter(s => !html.includes(s));
ok('S7 index.html 的 DOM 结构未受影响', missId.length === 0, missId.length ? ('缺: ' + missId.join(',')) : '6 个关键 id 在');

// 服务端：app.js 与 html 一样 no-cache（旧 HTML 不能配到缓存旧 JS）
ok('S8 server.js 对 .js 也发 no-cache', srv.includes("ext === '.html' || ext === '.js'") && srv.includes('Cache-Control'));
ok('S9 静态服务 MIME 已支持 .js', srv.includes("'.js': 'text/javascript"));

// ★P4-3b★ app.js 改成"浏览器自动跑 / Node 可 require"双栖：守卫必须认 typeof module、导出必须齐
ok('S10 6 处顶层自动执行都用 typeof module 守卫', (app.match(/typeof module === 'undefined'/g) || []).length >= 6,
  '计数=' + (app.match(/typeof module === 'undefined'/g) || []).length);
ok('S11 module.exports 块存在', app.includes('if (typeof module !== \'undefined\' && module.exports)'));
{
  const exported = require(path.join(ROOT, 'public', 'app.js'));
  const needExp = ['mqEsc', 'fmtDur', 'renderSearchList', 'makeSearchController', 'renderMusicResults', 'renderMusicStatus',
    'musicSetLibraryInfo', 'npRender', 'setSpeaking', 'setSpeakEnd', 'dmStore', 'storeSet', 'LOCAL_SEARCH_CFG',
    'ONLINE_SEARCH_CFG', 'escapeHtml', 'toast', 'applyCfg', 'initRightFold', 'cfgViewHooks'];
  const miss = needExp.filter(k => !(k in exported));
  ok('S12 Node require 成功且导出齐全（测试全部走模块，不再抽源码）', miss.length === 0, miss.length ? ('缺: ' + miss.join(',')) : (Object.keys(exported).length + ' 个导出'));
}

console.log('\n' + '='.repeat(60));
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
