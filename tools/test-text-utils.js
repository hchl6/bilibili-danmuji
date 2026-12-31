'use strict';
// P4-2b 单测：lib/text-utils.js（7 个从 server.js 抽出的纯函数）—— 不联网不依赖 state
const path = require('path');
const fs = require('fs');
const T = require(path.join(__dirname, '..', 'lib', 'text-utils.js'));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  ok   ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  FAIL ' + n + '  [' + (d || '') + ']'); }
};

console.log('\n[A] isBlocked(text, words)');
ok('A1 空词表不屏蔽', T.isBlocked('广告来了', []) === false && T.isBlocked('x', null) === false);
ok('A2 命中词即屏蔽', T.isBlocked('这是广告', ['广告']) === true);
ok('A3 没命中放行', T.isBlocked('正常弹幕', ['广告', '芜湖']) === false);
ok('A4 空项忽略不误伤', T.isBlocked('正常弹幕', ['', null]) === false);

console.log('\n[B] isOnlyEmoji(text)');
ok('B1 [表情] 算纯表情', T.isOnlyEmoji('[doge][笑]') === true);
ok('B2 unicode emoji 算纯表情', T.isOnlyEmoji('😀🎉') === true);
ok('B3 文字+表情不算', T.isOnlyEmoji('你好[doge]') === false && T.isOnlyEmoji('abc 😀') === false);
ok('B4 空串/空白不算', T.isOnlyEmoji('') === false && T.isOnlyEmoji('   ') === false && T.isOnlyEmoji(null) === false);

console.log('\n[C] isPrivateUname(name)');
ok('C1 X*** 命中', T.isPrivateUname('X***') === true && T.isPrivateUname('花***') === true);
ok('C2 普通昵称/空值不命中', T.isPrivateUname('正常昵称') === false && T.isPrivateUname('') === false);
ok('C3 纯星号或非字符串不命中', T.isPrivateUname('***') === false && T.isPrivateUname(null) === false);

console.log('\n[D] cleanName(name)');
ok('D1 <%昵称%> 剥壳', T.cleanName('<%花吹_花落%>') === '花吹_花落');
ok('D2 HTML 标签剥掉', T.cleanName('<b>加粗</b> hi') === '加粗 hi');
ok('D3 残留 % <> 去除并 trim（b<c> 被当标签剥掉 → ab）', T.cleanName('  a%b<c> ') === 'ab', JSON.stringify(T.cleanName('  a%b<c> ')));
ok('D4 非字符串原样返回', T.cleanName(null) === null && T.cleanName(123) === 123);

console.log('\n[E] truncateName(name, max)');
ok('E1 超长截断', T.truncateName('1234567890', 4) === '1234');
ok('E2 不超长不动', T.truncateName('abc', 4) === 'abc');
ok('E3 max 缺省/非法按 20', T.truncateName('x'.repeat(25)) === 'x'.repeat(20) && T.truncateName('x'.repeat(25), null) === 'x'.repeat(20));
ok('E4 非字符串原样返回', T.truncateName(42, 3) === 42);

console.log('\n[F] cookieFingerprint(cookie)');
ok('F1 空/无效 → guest', T.cookieFingerprint('') === 'guest' && T.cookieFingerprint('foo=bar') === 'guest' && T.cookieFingerprint(null) === 'guest');
ok('F2 顺序无关', T.cookieFingerprint('SESSDATA=s1; DedeUserID=42') === T.cookieFingerprint('DedeUserID=42; SESSDATA=s1'));
ok('F3 值变化指纹变', T.cookieFingerprint('SESSDATA=s1; DedeUserID=42') !== T.cookieFingerprint('SESSDATA=s2; DedeUserID=42'));

console.log('\n[G] scaleWav(buf, factor)');
{
  const mk = () => { const b = Buffer.alloc(46); b.writeInt16LE(1000, 44); return b; };
  const b0 = mk();
  ok('G1 factor>=1 原样返回', T.scaleWav(b0, 1) === b0);
  ok('G2 太短(<44字节)原样返回', T.scaleWav(Buffer.alloc(10), 0.5).length === 10);
  const b1 = mk();
  const out = T.scaleWav(b1, 0.5);
  ok('G3 采样缩放正确', out.readInt16LE(44) === 500, String(out.readInt16LE(44)));
  ok('G4 不修改原 buffer', b1.readInt16LE(44) === 1000);
  const hi = Buffer.alloc(46); hi.writeInt16LE(32000, 44); T.scaleWav(hi, 2); ok('G5 不溢出（仅<1才缩放）', hi.readInt16LE(44) === 32000);
}

console.log('\n[S] 静态锚点：server.js 改 require 且无重复内联定义');
{
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  ok('S1 require ./lib/text-utils', srv.includes("require('./lib/text-utils')"));
  const inl = ['function isBlocked(', 'function isOnlyEmoji(', 'function cleanName(', 'function isPrivateUname(', 'function truncateName(', 'function cookieFingerprint(', 'function scaleWav(']
    .filter(s => srv.includes(s));
  ok('S2 7 个内联实现均已移除', inl.length === 0, inl.join(','));
  ok('S3 两个 state 薄封装仍在（注入词表/昵称上限）', srv.includes('const isBlocked = (text) => textUtils.isBlocked(text, state.cfg.blockWords);')
    && srv.includes('const truncateName = (name) => textUtils.truncateName(name, state.cfg.enterNameMax ?? 20);'));
  ok('S4 调用点未动（cleanName/isBlocked/isOnlyEmoji 仍在用）', srv.includes('ev.uname = cleanName(ev.uname)') && srv.includes('if (isBlocked(ev.text))') && srv.includes('isOnlyEmoji(ev.text)'));
}

console.log('\n' + '='.repeat(60));
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
