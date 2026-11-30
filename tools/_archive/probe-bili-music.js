/**
 * B 站视频音乐音源 —— 可行性探针（只验证，不接入）
 *
 * 目的：回答四个问题
 *   1. 游客态能不能搜到 B 站视频（WBI 签名是否可行）
 *   2. 能不能拿到 cid 和 DASH 音频流地址
 *   3. 音频流实际是什么编码、多大、音质如何
 *   4. ★关键★ 现有播放链路（miniaudio）能不能直接解它
 *
 * ★只下前 300KB★ 绝不整首下载，纯粹验文件头和编码。
 *
 * 用法：node tools/probe-bili-music.js "晴天 周杰伦"
 */
'use strict';
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ROOT = path.join(__dirname, '..');
const TMP = path.join(ROOT, 'save', 'tmp', '_probe-bili');
const SAMPLE_BYTES = 300 * 1024;   // 只嗅样本，不下整首

// WBI 混入表（B 站前端公开常量）
const MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

function req(url, hdr = {}, opts = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const r = lib.get(url, {
      headers: Object.assign({ 'User-Agent': UA, Referer: 'https://www.bilibili.com/' }, hdr),
    }, res => {
      // 处理跳转（音频 CDN 会 302 到 upos-* 节点）
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && !opts.noRedirect) {
        res.resume();
        return resolve(req(new URL(res.headers.location, url).href, hdr, opts));
      }
      const chunks = [];
      let got = 0;
      res.on('data', d => {
        chunks.push(d);
        got += d.length;
        if (opts.maxBytes && got >= opts.maxBytes) { res.destroy(); }
      });
      const done = () => resolve({
        code: res.statusCode,
        headers: res.headers,
        buf: Buffer.concat(chunks),
        truncated: !!(opts.maxBytes && got >= opts.maxBytes),
      });
      res.on('end', done);
      res.on('close', done);
      res.on('error', () => done());
    });
    r.on('error', reject);
    r.setTimeout(15000, () => r.destroy(new Error('超时 15s')));
  });
}

// ---------------- WBI 签名 ----------------
let wbiCache = null;

async function getWbiKeys() {
  if (wbiCache && Date.now() - wbiCache.at < 30 * 60 * 1000) return wbiCache;
  const r = await req('https://api.bilibili.com/x/web-interface/nav');
  const j = JSON.parse(r.buf.toString('utf8'));
  if (!j.data || !j.data.wbi_img) throw new Error('拿不到 wbi_img：' + JSON.stringify(j).slice(0, 200));
  const pick = u => u.slice(u.lastIndexOf('/') + 1, u.lastIndexOf('.'));
  wbiCache = { img: pick(j.data.wbi_img.img_url), sub: pick(j.data.wbi_img.sub_url), at: Date.now() };
  return wbiCache;
}

function md5(s) { return crypto.createHash('md5').update(s).digest('hex'); }

async function wbiSign(params) {
  const k = await getWbiKeys();
  const orig = k.img + k.sub;
  const mixinKey = MIXIN_TAB.map(i => orig[i]).join('').slice(0, 32);
  const p = Object.assign({}, params, { wts: Math.floor(Date.now() / 1000) });
  const query = Object.keys(p).sort()
    // B 站要求先滤掉 !'()* 这几个字符，否则签名对不上
    .map(key => `${encodeURIComponent(key)}=${encodeURIComponent(String(p[key]).replace(/[!'()*]/g, ''))}`)
    .join('&');
  return query + '&w_rid=' + md5(query + mixinKey);
}

// ---------------- 步骤 1：搜索 ----------------
async function searchVideo(keyword) {
  const qs = await wbiSign({ search_type: 'video', keyword, page: 1, page_size: 20 });
  const r = await req('https://api.bilibili.com/x/web-interface/wbi/search/type?' + qs);
  let j;
  try { j = JSON.parse(r.buf.toString('utf8')); } catch (e) { throw new Error('搜索返回非 JSON: ' + r.buf.toString('utf8').slice(0, 200)); }
  if (j.code !== 0) throw new Error(`搜索 code=${j.code} msg=${j.message}（-412 是风控）`);
  const list = (j.data && j.data.result) || [];
  return list.map(it => ({
    bvid: it.bvid,
    title: (it.title || '').replace(/<[^>]+>/g, ''),   // 搜索结果标题带 <em> 高亮标签
    author: it.author,
    duration: it.duration,                              // "mm:ss"
    play: it.play,
    pubdate: it.pubdate,
  }));
}

// ---------------- 步骤 2：取 cid ----------------
async function getCid(bvid) {
  const r = await req('https://api.bilibili.com/x/player/pagelist?bvid=' + encodeURIComponent(bvid));
  const j = JSON.parse(r.buf.toString('utf8'));
  if (j.code !== 0 || !j.data || !j.data.length) throw new Error('pagelist 失败 code=' + j.code);
  return { cid: j.data[0].cid, pages: j.data.length, part: j.data[0].part };
}

// ---------------- 步骤 3：取 DASH 音频流 ----------------
async function getPlayurl(bvid, cid) {
  // fnval=16 才是 DASH（16 = dash 标志位），不给就退回 durl 的整段 mp4
  const url = `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&fnval=16&fourk=1&fnver=0`;
  const r = await req(url);
  const j = JSON.parse(r.buf.toString('utf8'));
  if (j.code !== 0) throw new Error(`playurl code=${j.code} msg=${j.message}（-404 无版权/-403 地区/87008 需登录）`);
  const dash = j.data && j.data.dash;
  if (!dash || !dash.audio || !dash.audio.length) {
    // 没 dash 说明该视频只有 durl（老视频/番剧），退回整段 mp4
    return { type: 'durl', durl: (j.data && j.data.durl) || [], accept: j.data && j.data.accept_description };
  }
  const audio = dash.audio.map(a => ({
    id: a.id,
    // 30216=64K 30232=132K 30280=192K 30250=Dolby 30251=Hi-Res FLAC
    name: ({ 30216: '64K', 30232: '132K', 30280: '192K', 30250: 'Dolby', 30251: 'Hi-Res' })[a.id] || ('id' + a.id),
    bandwidth: a.bandwidth,
    codecs: a.codecs,
    mimeType: a.mimeType,
    baseUrl: a.baseUrl || a.base_url,
    backupUrl: (a.backupUrl || a.backup_url || [])[0] || null,
  })).sort((a, b) => b.bandwidth - a.bandwidth);
  return { type: 'dash', audio, flac: !!(dash.flac && dash.flac.audio) };
}

// ---------------- 步骤 4：嗅文件头 + 试解码 ----------------
function sniff(buf) {
  if (buf.length < 12) return '数据过短(' + buf.length + 'B)';
  const hex = buf.slice(4, 8).toString('latin1');
  if (buf.slice(4, 8).toString('latin1') === 'ftyp') {
    const brand = buf.slice(8, 12).toString('latin1');
    return 'ISO-BMFF/MP4 (ftyp=' + brand + ') → m4a/m4s，大概率 AAC';
  }
  if (buf.slice(0, 3).toString('latin1') === 'ID3') return 'ID3v2 → MP3';
  if (buf.slice(0, 4).toString('latin1') === 'fLaC') return 'FLAC 无损';
  if (buf.slice(0, 4).toString('latin1') === 'OggS') return 'Ogg';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF') return 'WAV';
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'MPEG 帧同步 → 裸 MP3/AAC';
  return '未知（前 16 字节 hex: ' + buf.slice(0, 16).toString('hex') + '）';
}

function tryDecode(file) {
  const py = path.join(ROOT, 'runtime', 'python', 'python.exe');
  if (!fs.existsSync(py)) return { ok: false, reason: '找不到 runtime/python/python.exe' };
  const code = `
import sys, json
try:
    import miniaudio
except Exception as e:
    print(json.dumps({"ok": False, "reason": "miniaudio 不可用: %s" % e})); sys.exit(0)
p = sys.argv[1]
try:
    info = miniaudio.get_file_info(p)
    print(json.dumps({"ok": True, "nchannels": info.nchannels, "sample_rate": info.sample_rate,
                      "duration": round(info.duration, 2)}))
except Exception as e:
    print(json.dumps({"ok": False, "reason": type(e).__name__ + ": " + str(e)}))
`;
  const r = spawnSync(py, ['-c', code, file], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
    timeout: 30000,
  });
  try { return JSON.parse((r.stdout || '').trim().split('\n').pop()); }
  catch (e) { return { ok: false, reason: '解码探测无输出: ' + (r.stderr || '').slice(0, 200) }; }
}

// ---------------- 主流程 ----------------
(async () => {
  const keyword = process.argv[2] || '晴天 周杰伦';
  console.log('═'.repeat(70));
  console.log('B 站视频音乐音源 · 可行性探针');
  console.log('关键词：' + keyword);
  console.log('═'.repeat(70));

  fs.mkdirSync(TMP, { recursive: true });
  const t0 = Date.now();

  // 1 搜索
  console.log('\n[1] WBI 签名搜索（游客态）');
  let list;
  try {
    list = await searchVideo(keyword);
    console.log('  ✅ 搜索成功，返回 ' + list.length + ' 条，耗时 ' + (Date.now() - t0) + 'ms');
  } catch (e) {
    console.log('  ❌ ' + e.message);
    process.exit(1);
  }
  list.slice(0, 6).forEach((v, i) => {
    console.log(`  ${i + 1}. [${v.duration}] ${v.title}  —— ${v.author}  播放 ${v.play}`);
  });
  if (!list.length) { console.log('  ❌ 无结果，终止'); process.exit(1); }

  // 2 取 cid
  const pick = list[0];
  console.log('\n[2] 取 cid：' + pick.bvid);
  let cidInfo;
  try {
    cidInfo = await getCid(pick.bvid);
    console.log(`  ✅ cid=${cidInfo.cid}  分P数=${cidInfo.pages}  分P名=${cidInfo.part}`);
  } catch (e) { console.log('  ❌ ' + e.message); process.exit(1); }

  // 3 取流
  console.log('\n[3] playurl 取 DASH 音频流');
  let pu;
  try {
    pu = await getPlayurl(pick.bvid, cidInfo.cid);
  } catch (e) { console.log('  ❌ ' + e.message); process.exit(1); }

  if (pu.type === 'durl') {
    console.log('  ⚠️ 该视频没有 DASH，只有 durl（' + pu.durl.length + ' 段）');
    if (!pu.durl.length) { console.log('  ❌ durl 也为空，取不到流'); process.exit(1); }
  } else {
    console.log('  ✅ DASH 音频 ' + pu.audio.length + ' 档：' + (pu.flac ? '（含 FLAC 无损）' : ''));
    pu.audio.forEach(a => console.log(`     ${a.name.padEnd(8)} ${String(Math.round(a.bandwidth / 1000)).padStart(4)}kbps  ${a.codecs}  ${a.mimeType}`));
  }

  // 4 下载样本
  const target = pu.type === 'dash' ? pu.audio[0] : { name: 'durl', baseUrl: pu.durl[0].url, codecs: 'unknown' };
  const FULL = process.argv.includes('--full');
  const limit = FULL ? 0 : SAMPLE_BYTES;
  console.log('\n[4] 下载' + (FULL ? '完整音频（转码实测用）' : '前 ' + (SAMPLE_BYTES / 1024) + 'KB 样本（不整首下）'));
  const t1 = Date.now();
  let dl;
  try {
    dl = await req(target.baseUrl, {}, limit ? { maxBytes: limit } : {});
  } catch (e) { console.log('  ❌ 下载失败：' + e.message); process.exit(1); }
  const dlMs = Date.now() - t1;
  console.log(`  HTTP ${dl.code}  拿到 ${(dl.buf.length / 1024).toFixed(1)}KB  耗时 ${dlMs}ms  ${dl.truncated ? '(已按上限截断)' : '(完整)'}`);
  console.log('  Content-Type: ' + (dl.headers['content-type'] || '(无)'));
  console.log('  Content-Length: ' + (dl.headers['content-length'] || '(无)') + '（→ 估算全曲 ' + (dl.headers['content-length'] ? (dl.headers['content-length'] / 1024 / 1024).toFixed(2) + 'MB' : '未知') + '）');

  if (dl.code !== 200 && dl.code !== 206) { console.log('  ❌ 状态码异常，音频 CDN 拒绝'); }
  console.log('  文件头嗅探：' + sniff(dl.buf));

  // 5 试解码
  console.log('\n[5] ★关键★ miniaudio 能否直接解码（决定要不要转码）');
  const samplePath = path.join(TMP, FULL ? 'full.m4s' : 'sample' + (pu.type === 'dash' ? '.m4s' : '.mp4'));
  fs.writeFileSync(samplePath, dl.buf);
  console.log('  样本已存：' + samplePath);
  const dec = tryDecode(samplePath);
  if (dec.ok) {
    console.log(`  ✅ 能解码！声道=${dec.nchannels} 采样率=${dec.sample_rate} 时长=${dec.duration}s`);
  } else {
    console.log('  ❌ 解不了：' + dec.reason);
    console.log('     → 结论：B 站音频流必须转码后才能进现有播放链路');
  }

  // 6 汇总
  console.log('\n' + '═'.repeat(70));
  console.log('【可行性汇总】');
  console.log('  搜索：' + (list.length ? '✅ 游客可用（WBI 签名）' : '❌'));
  console.log('  取流：' + (pu.type === 'dash' ? '✅ DASH 多档可选' : '⚠️ 仅 durl 整段'));
  console.log('  下载：' + (dl.code === 200 || dl.code === 206 ? '✅ 可下（需 Referer + UA）' : '❌ ' + dl.code));
  console.log('  播放：' + (dec.ok ? '✅ 现有链路能直接播' : '❌ 需转码才能播'));
  console.log('  总耗时：' + (Date.now() - t0) + 'ms');
  console.log('═'.repeat(70));
})();
