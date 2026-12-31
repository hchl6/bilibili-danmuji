'use strict';
// P4-2a 单测：lib/bili-auth.js（B站扫码登录模块，从 server.js 抽出）—— 注入假 fetch，不联网
const path = require('path');
const fs = require('fs');
const { BiliAuth, mergeCookies, BILI_UA } = require(path.join(__dirname, '..', 'lib', 'bili-auth.js'));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  ok   ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  FAIL ' + n + '  [' + (d || '') + ']'); }
};

// 顺序响应器：每次 fetch 取队列里下一个；记录每次调用的 url/headers
function mkFetch(responses) {
  const calls = [];
  const impl = async (url, opts) => {
    calls.push({ url, headers: (opts && opts.headers) || {}, opts: opts || {} });
    const r = responses.shift();
    if (!r) throw new Error('unexpected fetch ' + url);
    return r;
  };
  return { impl, calls };
}
const jsonResp = (obj, setCookies) => ({
  json: async () => obj,
  headers: { getSetCookie: () => (setCookies || []) },
});

console.log('\n[A] mergeCookies（纯函数）');
{
  ok('A1 追加新 cookie', mergeCookies('a=1', ['b=2']) === 'a=1; b=2', mergeCookies('a=1', ['b=2']));
  ok('A2 覆盖同名 key', mergeCookies('a=1; b=2', ['a=9']) === 'a=9; b=2', mergeCookies('a=1; b=2', ['a=9']));
  ok('A3 Set-Cookie 带属性只取值', mergeCookies('', ['x=abc; Path=/; HttpOnly']) === 'x=abc', mergeCookies('', ['x=abc; Path=/; HttpOnly']));
  ok('A4 空 setCookies 原样返回', mergeCookies('a=1', []) === 'a=1' && mergeCookies('a=1', null) === 'a=1');
}

console.log('\n[B] ensureBuvid（缓存 + 失败兜底）');
(async () => {
  {
    const { impl, calls } = mkFetch([jsonResp({ code: 0, data: { b_3: 'B3', b_4: 'B4' } })]);
    const auth = new BiliAuth({ fetchImpl: impl });
    const v1 = await auth.ensureBuvid();
    const v2 = await auth.ensureBuvid();
    ok('B1 返回 buvid3/buvid4 拼串', v1 === 'buvid3=B3; buvid4=B4', v1);
    ok('B2 第二次走缓存不再发请求', calls.length === 1 && v2 === v1, 'calls=' + calls.length);
    ok('B3 请求头带 UA', calls[0].headers['User-Agent'] === BILI_UA);
  }
  {
    const bad = { json: async () => { throw new Error('net'); } };
    const auth = new BiliAuth({ fetchImpl: async () => bad });
    const v = await auth.ensureBuvid();
    ok('B4 失败不抛，返回空串', v === '');
  }

  console.log('\n[C] qrcodeGenerate（带 Cookie + 保存 jar + 抛错）');
  {
    const { impl, calls } = mkFetch([
      jsonResp({ code: 0, data: { b_3: 'B3', b_4: 'B4' } }),                                   // ensureBuvid
      jsonResp({ code: 0, data: { url: 'https://qr/x', qrcode_key: 'KEY1' } }, ['jar=J1; Path=/']),
    ]);
    const auth = new BiliAuth({ fetchImpl: impl });
    const g = await auth.qrcodeGenerate();
    ok('C1 返回 {url,key}', g.url === 'https://qr/x' && g.key === 'KEY1', JSON.stringify(g));
    ok('C2 generate 请求带了 buvid Cookie', calls[1].headers.Cookie === 'buvid3=B3; buvid4=B4', calls[1].headers.Cookie);
    ok('C3 Set-Cookie 存进 qrCookieJar（与 buvid 合并）', auth.qrCookieJar.includes('jar=J1') && auth.qrCookieJar.includes('buvid3=B3'), auth.qrCookieJar);
  }
  {
    const { impl } = mkFetch([
      jsonResp({ code: 0, data: { b_3: 'B3', b_4: 'B4' } }),
      jsonResp({ code: -400, message: 'bad' }),
    ]);
    const auth = new BiliAuth({ fetchImpl: impl });
    let err = '';
    try { await auth.qrcodeGenerate(); } catch (e) { err = e.message; }
    ok('C4 非 0 码抛「获取二维码失败」', err.includes('获取二维码失败'), err);
  }

  console.log('\n[D] qrcodePoll（状态码 / 成功取 cookie / 清 jar / crossDomain）');
  {
    const logs = [];
    const { impl, calls } = mkFetch([
      jsonResp({ code: 0, data: { b_3: 'B3', b_4: 'B4' } }),    // ensureBuvid
      jsonResp({ code: 0, data: { code: 86101, message: '未扫码' } }),
    ]);
    const auth = new BiliAuth({ fetchImpl: impl, log: (...a) => logs.push(a.join(' ')) });
    await auth.ensureBuvid();
    const r = await auth.qrcodePoll('KEY1');
    ok('D1 未扫码：返回 code=86101 + message', r.code === 86101 && r.message === '未扫码', JSON.stringify(r));
    ok('D2 打了「扫码poll: 状态码 86101」日志', logs.some(l => l.includes('扫码poll: 状态码 86101')), JSON.stringify(logs));
  }
  {
    const { impl } = mkFetch([
      jsonResp({ code: 0, data: { b_3: 'B3', b_4: 'B4' } }),
      jsonResp({ code: 0, data: { url: 'https://q/x', qrcode_key: 'K' } }, ['jar=J1; Path=/']),
      jsonResp({ code: 0, data: { code: 0, url: 'https://cross?DedeUserID=42&DedeUserID__ckMd5=md5&SESSDATA=sd&bili_jct=jct&sid=s&buvid3=b3&other=x' } }),
    ]);
    const auth = new BiliAuth({ fetchImpl: impl });
    await auth.qrcodeGenerate();
    const r = await auth.qrcodePoll('K');
    ok('D3 成功：query 里提取 6 个 cookie、code=0', r.code === 0 && r.got === 6 && r.cookie.includes('DedeUserID=42') && r.cookie.includes('SESSDATA=sd'), JSON.stringify(r).slice(0, 120));
    ok('D4 成功后 qrCookieJar 清空', auth.qrCookieJar === '');
  }
  {
    // crossDomain 路径：url 不带 cookie query → 直接请求拿 Set-Cookie
    const { impl, calls } = mkFetch([
      jsonResp({ code: 0, data: { b_3: 'B3', b_4: 'B4' } }),
      jsonResp({ code: 0, data: { code: 0, url: 'https://passport/cross?ticket=1' } }),
      jsonResp({}, ['SESSDATA=sd2; Path=/', 'DedeUserID=77; Path=/']),
    ]);
    const auth = new BiliAuth({ fetchImpl: impl });
    await auth.ensureBuvid();
    const r = await auth.qrcodePoll('K');
    ok('D5 crossDomain 走 second fetch（redirect:manual）', calls[2].url.includes('passport/cross') && calls[2].opts.redirect === 'manual', JSON.stringify(calls[2].opts));
    ok('D6 从 Set-Cookie 拿到 cookie 且 got=2', r.code === 0 && r.got === 2 && r.cookie.includes('SESSDATA=sd2') && r.cookie.includes('DedeUserID=77'), JSON.stringify(r));
  }

  console.log('\n[S] 静态锚点：server.js 已改为 require 使用本模块');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  ok('S1 server.js require ./lib/bili-auth', srv.includes("require('./lib/bili-auth')"));
  ok('S2 server.js 不再内联实现 ensureBuvid/mergeCookies', !srv.includes('async function ensureBuvid') && !srv.includes('function mergeCookies'));
  ok('S3 server.js 保留同名薄封装调用点不变', srv.includes('const ensureBuvid = () => biliAuth.ensureBuvid();') && srv.includes('const biliQrcodePoll = (key) => biliAuth.qrcodePoll(key);'));
  ok('S4 BILI_UA 仍从模块导出（server 其它处还用）', typeof BILI_UA === 'string' && BILI_UA.includes('Chrome/120'));

  console.log('\n' + '='.repeat(60));
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
