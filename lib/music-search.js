/**
 * 在线音乐搜索（点歌机 · 在线音源第一层）
 * =================================================
 * 为什么自己搜，不用聚合 API 的搜索：
 *   实测（2026-11-15）网易云那类聚合源搜索被翻唱严重污染 —— 搜「晴天」50 条里
 *   0 条周杰伦原版（平台没版权，只给翻唱）。而酷我 / 酷狗的公开搜索接口
 *   **第一条就是原版**。所以搜索走酷我/酷狗，取链交给音源脚本（lib/lx-host.js）。
 *
 * 双源回退策略（少爷 2026-11-15 定）：
 *   先搜酷我；结果为空、或排第一的跟关键词里的歌手名对不上，再搜酷狗合并。
 *   两源结果统一格式 + 按「歌名/歌手匹配度」打分排序，挑最像的那条。
 *
 * 统一结果格式（刻意对齐 lx-music 的 musicInfo，取链层不用再翻译）：
 *   { source:'kw'|'kg', songmid, hash, name, singer, album, duration, qualities[], score }
 *
 * 两个接口都是**公开无需鉴权**的，但都不稳定（公益性质），所以：
 *   - 全部带超时，超时当空结果，不往上抛异常
 *   - 解析失败只记日志，不让一条脏数据把整个搜索搞崩
 */
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { normalize } = require('./music-library.js');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT = 12000;

// ---------------- HTTP ----------------
function httpGetText(url, timeout) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('bad url')); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'User-Agent': UA, 'Accept': '*/*' },
      timeout: timeout || DEFAULT_TIMEOUT,
      rejectUnauthorized: false,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let raw = Buffer.concat(chunks);
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc === 'gzip') raw = zlib.gunzipSync(raw);
          else if (enc === 'deflate') raw = zlib.inflateSync(raw);
          else if (enc === 'br') raw = zlib.brotliDecompressSync(raw);
        } catch (e) { /* 解压失败按原始数据用 */ }
        resolve({ status: res.statusCode, text: raw.toString('utf8') });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

// ---------------- 酷我 ----------------
// ★酷我的 rformat=json 不是标准 JSON★：键和值都是**单引号**，直接 JSON.parse 必炸。
// 但它同时也不是 JS 代码（不需要 eval），所以写个容错转换：只把单引号字符串
// 改成双引号并转义里面的双引号。**绝不 eval 远端数据**。
function pseudoToJson(s) {
  let out = '';
  let i = 0;
  let inStr = false;
  let quote = '';
  while (i < s.length) {
    const c = s[i];
    if (inStr) {
      if (c === '\\') {
        const n = s[i + 1];
        // ★坑★：JS 里的 \' 在 JSON 里是**非法转义**，必须降级成裸 '，
        // 否则整个 JSON.parse 挂掉（实测就是这么炸的）。
        if (n === "'") { out += "'"; i += 2; continue; }
        if (n === undefined) { i += 1; continue; }
        out += c + n; i += 2; continue;   // \\ \" \n \uXXXX 原样保留
      }
      if (c === quote) { out += '"'; inStr = false; i++; continue; }
      if (c === '"') { out += '\\"'; i++; continue; }
      out += c; i++; continue;
    }
    if (c === "'" || c === '"') { inStr = true; quote = c; out += '"'; i++; continue; }
    out += c; i++;
  }
  return out;
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/\s+/g, ' ')
    .trim();
}

function kwQualities(formats) {
  const f = String(formats || '').toUpperCase();
  const q = [];
  if (f.includes('MP3128')) q.push('128k');
  if (f.includes('MP3H') || f.includes('MP3320')) q.push('320k');
  if (f.includes('AL') || f.includes('FLAC')) q.push('flac');
  return q.length ? q : ['128k'];
}

function searchKuwo(keyword, limit, timeout) {
  const url = 'http://search.kuwo.cn/r.s?all=' + encodeURIComponent(keyword)
    + '&ft=music&itemset=web_2013&client=kt&pn=0&rn=' + (limit || 20)
    + '&rformat=json&encoding=utf8';
  return httpGetText(url, timeout).then(r => {
    if (r.status !== 200) throw new Error('酷我 HTTP ' + r.status);
    let obj;
    try { obj = JSON.parse(pseudoToJson(r.text)); }
    catch (e) { throw new Error('酷我结果解析失败: ' + e.message); }
    const list = Array.isArray(obj.abslist) ? obj.abslist : [];
    const out = [];
    for (const it of list) {
      const id = String(it.DC_TARGETID || it.MUSICRID || '').replace(/^MUSIC_/, '');
      const name = decodeEntities(it.NAME || it.SONGNAME);
      if (!id || !name) continue;
      out.push({
        source: 'kw',
        songmid: id,
        hash: '',
        name,
        singer: decodeEntities(it.ARTIST),
        album: decodeEntities(it.ALBUM),
        duration: Number(it.DURATION) || 0,
        qualities: kwQualities(it.FORMATS),
        cover: '',
      });
    }
    return out;
  });
}

// ---------------- 酷狗 ----------------
function kgQualities(it) {
  const q = ['128k'];
  if (Number(it['320filesize']) > 0 || (it['320hash'] && it['320hash'] !== '0')) q.push('320k');
  if (Number(it['sqfilesize']) > 0 || (it['sqhash'] && it['sqhash'] !== '0')) q.push('flac');
  return q;
}

function searchKugou(keyword, limit, timeout) {
  const url = 'http://mobilecdn.kugou.com/api/v3/search/song?keyword=' + encodeURIComponent(keyword)
    + '&page=1&pagesize=' + (limit || 20) + '&showtype=1';
  return httpGetText(url, timeout).then(r => {
    if (r.status !== 200) throw new Error('酷狗 HTTP ' + r.status);
    let obj;
    try { obj = JSON.parse(r.text); } catch (e) { throw new Error('酷狗结果解析失败'); }
    const list = (obj.data && Array.isArray(obj.data.info)) ? obj.data.info : [];
    const out = [];
    for (const it of list) {
      const hash = String(it.hash || '');
      const name = decodeEntities(it.songname);
      if (!hash || !name) continue;
      out.push({
        source: 'kg',
        songmid: '',
        hash,
        name,
        singer: decodeEntities(it.singername),
        album: decodeEntities(it.album_name),
        duration: Number(it.duration) || 0,
        qualities: kgQualities(it),
        cover: String(it.img || ''),
      });
    }
    return out;
  });
}

// ---------------- 打分 ----------------
// 关键词可能是「晴天」「晴天 周杰伦」「周杰伦 晴天」任意顺序。
// ★两条实测教训★
// 1. 「歌名等于整串关键词」不能给高分：酷我有 `晴天---（周杰伦）/ 十二月` 这种脏数据，
//    歌名恰好把歌手名抄进去了，给 200 分就把真原唱（180）压下去了。
//    → 改成按 token 匹配，且歌手命中权重最高（歌手才是分辨原唱/翻唱的关键）。
// 2. 点歌要的是**录音室原版**，不是 KTV伴奏 / Live / DJ版 / 翻唱。
//    → 标题里带这些词的直接扣分，否则搜「晴天」第一名常常是伴奏。
const VERSION_BAD = /(伴奏|伴唱|ktv|live|现场|演唱会|翻唱|cover|remix|dj版|钢琴版|吉他版|纯音乐|铃声|版\)|版）|\(\s*版)/i;
const ARTIST_BAD = /群星|未知|佚名|网络歌手/;

// 歌名匹配度。★这是必要条件，不是加分项★
// 踩过的坑：不加这个约束时，搜「孤勇者 陈奕迅」第一名是《淘汰》——
// 因为「淘汰」的歌手也叫陈奕迅，歌手命中 100 分就压过了歌名对但歌手没对的结果。
// 观众点《孤勇者》放出来是《淘汰》，比搜不到更糟。
function nameScoreOf(r, tokens, fullN) {
  const nameN = normalize(r.name);
  if (!nameN) return 0;
  if (tokens.some(t => nameN === normalize(t))) return 120;                                  // 歌名完全等于某个关键词片段
  if (tokens.some(t => normalize(t).length >= 2 && nameN.includes(normalize(t)))) return 60; // 歌名包含片段（带后缀/前缀）
  if (fullN && fullN === nameN) return 40;                                                   // 整串相同（脏数据常见形态）
  return 0;
}

function scoreResult(r, keyword) {
  const tokens = String(keyword || '').trim().split(/\s+/).filter(Boolean);
  const fullN = normalize(keyword);
  const singerN = normalize(r.singer);
  const ns = nameScoreOf(r, tokens, fullN);
  if (ns === 0) return 0;   // 歌名完全不沾边 → 0 分，不许靠歌手名混进候选

  let s = ns;

  // 歌手匹配：分辨原唱/翻唱的关键（权重高，但只在歌名已经对上的前提下加分）
  const singerHit = tokens.find(t => normalize(t).length >= 2 && singerN
    && (singerN === normalize(t) || singerN.includes(normalize(t))));
  if (singerHit) s += (singerN === normalize(singerHit)) ? 100 : 90;

  if ((r.qualities || []).includes('320k')) s += 10;
  if (VERSION_BAD.test(r.name)) s -= 30;
  if (ARTIST_BAD.test(r.singer || '')) s -= 20;
  return s;
}

// ---------------- 对外：双源回退搜索 ----------------
/**
 * @param {string} keyword 用户输入（歌名 / 歌名 歌手 / 歌手 歌名）
 * @param {object} opts { limit, timeout, log }
 * @returns {Promise<{ok:boolean, results:Array, tried:string[], reason?:string}>}
 */
async function search(keyword, opts) {
  const o = opts || {};
  const kw = String(keyword || '').trim();
  if (!kw) return { ok: false, results: [], tried: [], reason: '关键词为空' };
  const limit = o.limit || 15;
  const log = typeof o.log === 'function' ? o.log : () => {};
  const tried = [];
  let all = [];

  // 第一源：酷我
  tried.push('kw');
  try {
    const r = await searchKuwo(kw, limit, o.timeout);
    all = all.concat(r);
    log('[search] 酷我返回 ' + r.length + ' 条');
  } catch (e) {
    log('[search] 酷我失败: ' + e.message);
  }

  // ★回退判据：看「歌名有没有真的对上」，不看有没有分数★
  // 踩过的坑：原来只要最佳结果 score>=50 就不回退，结果搜「晴天 周杰伦」时
  // 酷我给的是一堆「晴天 (KTV版伴奏)」「新歌前奏+Julia+晴天」这种，歌名只是**包含**
  // （60 分）却足以通过判定 → 永远不去问酷狗，而酷狗第一条就是干净的《晴天》。
  // 现在要求歌名**完全等于**某个关键词片段（120 分）才算真搜到，否则补搜酷狗再合并排序。
  const tokens = kw.split(/\s+/).filter(Boolean);
  const fullN = normalize(kw);
  const kwBest = all.slice().sort((a, b) => scoreResult(b, kw) - scoreResult(a, kw))[0];
  const kwBestName = kwBest ? nameScoreOf(kwBest, tokens, fullN) : 0;
  const needFallback = !all.length || kwBestName < 120;

  if (needFallback) {
    tried.push('kg');
    if (all.length) log('[search] 酷我结果歌名对不上（最佳仅 ' + kwBestName + ' 分），补搜酷狗');
    try {
      const r2 = await searchKugou(kw, limit, o.timeout);
      all = all.concat(r2);
      log('[search] 酷狗返回 ' + r2.length + ' 条' + (all.length ? '（已合并）' : ''));
    } catch (e) {
      log('[search] 酷狗失败: ' + e.message);
    }
  }

  // 同一首歌可能在两源都有：按 歌名+歌手 去重，保留分高的那条
  const seen = new Map();
  for (const r of all) {
    const k = normalize(r.name) + '|' + normalize(r.singer);
    const s = scoreResult(r, kw);
    const prev = seen.get(k);
    if (!prev || s > prev.score) seen.set(k, Object.assign({}, r, { score: s }));
  }
  // ★0 分直接剔掉，不给用户看★
  // 酷我/酷狗对无意义关键词也会返回一堆不相干的歌（实测搜乱码串能返 8 条）。
  // 这些结果放进点歌候选里，观众一点就播错歌，比"搜不到"更糟。
  //
  // ★超短音频也剔掉★（实测踩到）：酷我里有一堆「新歌前奏 + Julia + 晴天」这种
  // duration=15 秒的试听片段，歌名恰好包含「晴天」，得分能压过一堆正常结果。
  // 观众点《晴天》听到 15 秒前奏然后没了，比搜不到更让人火大。
  // 45 秒以下基本不可能是要点播的完整歌（儿歌/纯音乐通常也 60 秒以上）。
  const MIN_DURATION = 45;
  const results = Array.from(seen.values())
    .filter(r => r.score > 0)
    .filter(r => !(r.duration > 0 && r.duration < MIN_DURATION))
    .sort((a, b) => b.score - a.score);

  if (!results.length) {
    return { ok: false, results: [], tried, reason: '没搜到「' + kw + '」的可用版本' };
  }
  return { ok: true, results, tried };
}

module.exports = { search, searchKuwo, searchKugou, scoreResult, pseudoToJson, decodeEntities };
