'use strict';

/**
 * 测试：B 站搜索「v_voucher 风控」自动降级游客态重试（lib/bili-music.js）
 *
 * 背景（2026-12-20 线上 bug）：
 *   Cookie 失效后 B站 搜索接口回 code=0（不是错误码）但 data 只有 {v_voucher}、没有 result
 *   → `(j.data && j.data.result) || []` 静默拿到空数组 → 面板显示"没搜到"。
 *   修复：检测到 v_voucher + result 空 + 当前带 cookie → 清掉 Cookie 重试一次。
 *
 * 全假网络（stub _json / _wbiSign），不联网。
 */

const path = require('path');
const { BiliMusic } = require(path.join(__dirname, '..', 'lib', 'bili-music.js'));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  \u2713 ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + n + '  [' + (d || '断言失败') + ']'); }
};

const VOUCHER = { code: 0, message: 'OK', data: { v_voucher: 'voucher_test_123' } };
const oneItem = (bvid) => ({
  bvid: bvid || 'BV1test000001', title: '<em class="keyword">唯一</em> 邓紫棋', author: 'UP主',
  duration: '4:16', play: 1000, pubdate: 0,
});
const GOOD = { code: 0, message: 'OK', data: { result: [oneItem('BV1aaaa'), oneItem('BV1bbbb')] } };
const EMPTY_NO_VOUCHER = { code: 0, message: 'OK', data: { result: [] } };

/** 造一个实例：_wbiSign 固定串、_json 由 fn 接管并记录每次调用 */
function mk(cookie, fn) {
  const logs = [];
  const calls = [];
  const bm = new BiliMusic({ log: (m) => logs.push(String(m)), cookie });
  bm._wbiSign = async () => 'search_type=video&keyword=%E5%94%AF%E4%B8%80';
  bm._json = async (url, opts) => {
    const c = { url, opts: opts || {} };
    calls.push(c);
    return fn(calls.length, c);
  };
  return { bm, logs, calls };
}

(async () => {
  console.log('\n[Bili v_voucher 风控降级]');

  console.log('\n[A] 触发降级：带 cookie + 首次 v_voucher → 游客态重试');

  {
    const { bm, logs, calls } = mk('SESSDATA=old; buvid3=x', (n) => (n === 1 ? VOUCHER : GOOD));
    const list = await bm._searchRaw('唯一');
    ok('A1 重试成功拿到 2 条', list.length === 2, 'len=' + list.length);
    ok('A2 恰好请求了 2 次（首发 + 重试）', calls.length === 2, 'calls=' + calls.length);
    ok('A3 首次没带 noCookie', calls[0] && calls[0].opts.noCookie === undefined,
      JSON.stringify(calls[0] && calls[0].opts));
    ok('A4 重试确实带 noCookie:true', calls[1] && calls[1].opts.noCookie === true,
      JSON.stringify(calls[1] && calls[1].opts));
    ok('A5 重试用的是同一个搜索 URL', calls[1] && calls[0] && calls[1].url === calls[0].url);
    ok('A6 日志提示了被风控+游客态重试',
      logs.some(l => l.includes('v_voucher') && l.includes('游客态重试')), JSON.stringify(logs));
    ok('A7 有结果时不打「仍为空」', !logs.some(l => l.includes('仍为空')));
    ok('A8 字段映射正常（name 去标签/bvid）',
      list[0] && list[0].bvid === 'BV1aaaa' && list[0].name === '唯一 邓紫棋' && list[0].rawName === undefined,
      list[0] && list[0].name);
  }

  console.log('\n[B] 不该触发降级的情况');

  {
    // 没 cookie（本来就是游客态）→ 不重试
    const { bm, calls } = mk('', () => VOUCHER);
    const list = await bm._searchRaw('唯一');
    ok('B1 无 cookie 时只请求 1 次（没得降级）', calls.length === 1, 'calls=' + calls.length);
    ok('B2 无 cookie 返回空数组不抛错', Array.isArray(list) && list.length === 0);
  }
  {
    // 首次就正常（有 result）→ 不重试
    const { bm, calls, logs } = mk('SESSDATA=ok', () => GOOD);
    const list = await bm._searchRaw('唯一');
    ok('B3 正常结果只请求 1 次', calls.length === 1 && list.length === 2, 'calls=' + calls.length);
    ok('B4 正常路径无风控日志', !logs.some(l => l.includes('v_voucher')));
  }
  {
    // 真空结果（result:[] 但无 v_voucher）→ 不重试（避免对'真的没结果'白发请求）
    const { bm, calls } = mk('SESSDATA=ok', () => EMPTY_NO_VOUCHER);
    const list = await bm._searchRaw('不存在的歌');
    ok('B5 真空结果（无 v_voucher）不重试', calls.length === 1 && list.length === 0, 'calls=' + calls.length);
  }
  {
    // data 为 null / 缺 result → 不崩、不重试（无 v_voucher）
    const { bm, calls } = mk('SESSDATA=ok', () => ({ code: 0, message: 'OK', data: null }));
    const list = await bm._searchRaw('x');
    ok('B6 data=null 不崩不重试', calls.length === 1 && Array.isArray(list) && list.length === 0);
  }

  console.log('\n[C] 重试的失败路径');

  {
    // 重试仍为空 → 打「仍为空」日志、返回空数组
    const { bm, calls, logs } = mk('SESSDATA=old', () => VOUCHER);
    const list = await bm._searchRaw('唯一');
    ok('C1 重试仍空：请求 2 次', calls.length === 2, 'calls=' + calls.length);
    ok('C2 返回空数组不抛错', Array.isArray(list) && list.length === 0);
    ok('C3 日志有「仍为空」', logs.some(l => l.includes('仍为空')), JSON.stringify(logs));
  }
  {
    // 重试返回风控错误码 → 抛「搜索返回 code=」
    const { bm, calls } = mk('SESSDATA=old', (n) => (n === 1 ? VOUCHER : { code: -412, message: '请求被拦截' }));
    let err = '';
    try { await bm._searchRaw('唯一'); } catch (e) { err = e.message; }
    ok('C4 重试 code=-412 会抛错', err.includes('搜索返回 code=-412'), err || '(没抛)');
    ok('C5 抛错前确实重试了一次', calls.length === 2, 'calls=' + calls.length);
  }
  {
    // 首发 code!=0 → 直接抛（原行为不变）
    const { bm, calls } = mk('SESSDATA=old', () => ({ code: -412, message: '请求被拦截' }));
    let err = '';
    try { await bm._searchRaw('唯一'); } catch (e) { err = e.message; }
    ok('C6 首发非 0 码照旧抛错且不重试', err.includes('-412') && calls.length === 1,
      err.slice(0, 40) + ' calls=' + calls.length);
  }

  console.log('\n[D] _fetch 的 noCookie 行为（stub 全局 fetch）');

  {
    const realFetch = global.fetch;
    let seen = null;
    global.fetch = async (url, init) => {
      seen = Object.assign({}, init && init.headers);
      return { ok: true, status: 200, text: async () => '{}' };
    };
    try {
      const bm = new BiliMusic({ log: () => {}, cookie: 'SESSDATA=abc; buvid3=xx' });
      await bm._fetch('https://api.bilibili.com/x/test');
      ok('D1 默认请求带 Cookie 头', seen && seen.Cookie === 'SESSDATA=abc; buvid3=xx',
        JSON.stringify(seen && seen.Cookie));
      seen = null;
      await bm._fetch('https://api.bilibili.com/x/test', { noCookie: true });
      ok('D2 noCookie:true 时请求头里没有 Cookie', seen && !('Cookie' in seen),
        JSON.stringify(seen && Object.keys(seen)));
      ok('D3 noCookie 不影响其他头（UA/Referer 还在）',
        seen && !!seen['User-Agent'] && seen.Referer === 'https://www.bilibili.com/');
    } finally {
      global.fetch = realFetch;
    }
  }

  console.log('\n[E] 静态：源码里两处锚点都在（防被以后的改动悄悄拆掉）');
  {
    const fs = require('fs');
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'bili-music.js'), 'utf8');
    ok('E1 _fetch 里有 opts.noCookie 守卫', /if\s*\(\s*this\.cookie\s*&&\s*!opts\.noCookie\s*\)/.test(src));
    ok('E2 _searchRaw 里有 v_voucher 检测', /j\.data\.v_voucher/.test(src));
    ok('E3 重试用的是 noCookie: true', /_json\(url,\s*\{\s*noCookie:\s*true\s*\}\)/.test(src));
    ok('E4 v_voucher 只在 result 为空时才生效（不是每次搜索都重试）',
      /!raw\.length\s*&&\s*j\.data\s*&&\s*j\.data\.v_voucher/.test(src));
  }

  console.log('\n' + '='.repeat(60));
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
