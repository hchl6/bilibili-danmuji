/**
 * B 站音源风控 / 稳定性压测
 *
 * 在线音源的老教训：单源必然失效。所以 B 站这条必须回答：
 *   连续搜 6 首、每首取一次流，会不会触发 -412/-352 风控？成功率多少？耗时多少？
 *
 * ★只取流地址，不下载音频★ 压测不该浪费带宽。
 *
 * 用法：node tools/probe-bili-stress.js
 */
'use strict';
const https = require('https');
const crypto = require('crypto');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

function req(url, hdr = {}) {
  return new Promise((resolve, reject) => {
    const r = https.get(url, {
      headers: Object.assign({ 'User-Agent': UA, Referer: 'https://www.bilibili.com/' }, hdr),
    }, res => {
      const cs = [];
      res.on('data', d => cs.push(d));
      res.on('end', () => resolve({ code: res.statusCode, buf: Buffer.concat(cs) }));
    });
    r.on('error', reject);
    r.setTimeout(15000, () => r.destroy(new Error('超时')));
  });
}

const md5 = s => crypto.createHash('md5').update(s).digest('hex');
let wbi = null;

async function wbiSign(params) {
  if (!wbi || Date.now() - wbi.at > 30 * 60 * 1000) {
    const r = await req('https://api.bilibili.com/x/web-interface/nav');
    const j = JSON.parse(r.buf.toString('utf8'));
    const pick = u => u.slice(u.lastIndexOf('/') + 1, u.lastIndexOf('.'));
    wbi = { img: pick(j.data.wbi_img.img_url), sub: pick(j.data.wbi_img.sub_url), at: Date.now() };
  }
  const orig = wbi.img + wbi.sub;
  const mixinKey = MIXIN_TAB.map(i => orig[i]).join('').slice(0, 32);
  const p = Object.assign({}, params, { wts: Math.floor(Date.now() / 1000) });
  const q = Object.keys(p).sort()
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]).replace(/[!'()*]/g, ''))}`)
    .join('&');
  return q + '&w_rid=' + md5(q + mixinKey);
}

const SONGS = [
  '晴天 周杰伦', '孤勇者 陈奕迅', '起风了 买辣椒也用券', '平凡之路 朴树',
  '富士山下 陈奕迅', '海阔天空 Beyond',
];

(async () => {
  console.log('='.repeat(72));
  console.log('B 站音源 · 风控与稳定性压测（只取流，不下载）');
  console.log('='.repeat(72));

  let searchOk = 0, searchFail = 0, flowOk = 0, flowFail = 0;
  const tAll = Date.now();
  const rows = [];

  for (const kw of SONGS) {
    const t0 = Date.now();
    let row = { kw, search: '', searchMs: 0, top: '', dur: '', flow: '', flowMs: 0, quality: '', note: '' };
    try {
      const qs = await wbiSign({ search_type: 'video', keyword: kw, page: 1, page_size: 10 });
      const r = await req('https://api.bilibili.com/x/web-interface/wbi/search/type?' + qs);
      const j = JSON.parse(r.buf.toString('utf8'));
      if (j.code !== 0) throw new Error(`code=${j.code} ${j.message}`);
      const list = (j.data && j.data.result) || [];
      if (!list.length) throw new Error('无结果');
      row.search = 'OK';
      row.searchMs = Date.now() - t0;
      searchOk++;
      const top = list[0];
      row.top = (top.title || '').replace(/<[^>]+>/g, '').slice(0, 34);
      row.dur = top.duration;
      row.bvid = top.bvid;

      // 取 cid
      const pr = await req('https://api.bilibili.com/x/player/pagelist?bvid=' + top.bvid);
      const pj = JSON.parse(pr.buf.toString('utf8'));
      if (pj.code !== 0 || !pj.data || !pj.data.length) throw new Error('pagelist code=' + pj.code);
      const cid = pj.data[0].cid;

      // 取流
      const t1 = Date.now();
      const ur = await req(`https://api.bilibili.com/x/player/playurl?bvid=${top.bvid}&cid=${cid}&fnval=16&fourk=1&fnver=0`);
      const uj = JSON.parse(ur.buf.toString('utf8'));
      if (uj.code !== 0) throw new Error(`playurl code=${uj.code} ${uj.message}`);
      const dash = uj.data && uj.data.dash;
      if (!dash || !dash.audio || !dash.audio.length) throw new Error('无 DASH 音频');
      const best = dash.audio.slice().sort((a, b) => b.bandwidth - a.bandwidth)[0];
      row.flow = 'OK';
      row.flowMs = Date.now() - t1;
      row.quality = `${best.id}/${Math.round(best.bandwidth / 1000)}k/${best.codecs}`;
      row.flac = !!(dash.flac && dash.flac.audio);
      flowOk++;
    } catch (e) {
      if (row.search !== 'OK') { row.search = 'FAIL'; searchFail++; }
      else { row.flow = 'FAIL'; flowFail++; }
      row.note = e.message;
    }
    rows.push(row);
    const st = row.search === 'OK' && row.flow === 'OK' ? '✅' : '❌';
    console.log(`${st} ${kw.padEnd(22)} 搜 ${String(row.searchMs).padStart(4)}ms  流 ${String(row.flowMs).padStart(4)}ms  ${row.dur.padEnd(6)} ${row.quality}${row.flac ? ' FLAC' : ''}`);
    if (row.note) console.log(`     ⚠️ ${row.note}`);
  }

  const totalMs = Date.now() - tAll;
  console.log('\n' + '='.repeat(72));
  console.log('【压测结果】');
  console.log(`  搜索：${searchOk} 成功 / ${searchFail} 失败`);
  console.log(`  取流：${flowOk} 成功 / ${flowFail} 失败`);
  console.log(`  总耗时：${totalMs}ms  平均每首 ${Math.round(totalMs / SONGS.length)}ms`);
  console.log(`  结尾风控检查：最后一次请求仍成功 = ${flowFail === 0 ? '是（未见频控）' : '有失败，可能已触发风控'}`);
  console.log('='.repeat(72));
})();
