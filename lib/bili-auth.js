'use strict';

/**
 * B站扫码登录 —— P4-2 从 server.js 抽出的第一个可 require 模块
 * 负责：buvid 游客指纹获取/缓存、Cookie 合并、登录二维码生成与轮询。
 * 只依赖 fetch 与注入的 log/UA，不碰 server 的 state/session。
 * 行为与原 server.js 内的 ensureBuvid / mergeCookies / biliQrcodeGenerate / biliQrcodePoll 逐字一致。
 */

const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';

/** 合并 cookie（Set-Cookie 追加/覆盖） */
function mergeCookies(base, setCookies) {
  if (!setCookies || !setCookies.length) return base;
  const map = new Map();
  (base || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) map.set(p.slice(0, i).trim(), p.slice(i + 1).trim()); });
  setCookies.forEach(sc => {
    const i = sc.indexOf('=');
    if (i > 0) map.set(sc.slice(0, i).trim(), sc.slice(i + 1, sc.indexOf(';') > 0 ? sc.indexOf(';') : undefined).trim());
  });
  return [...map].map(([k, v]) => `${k}=${v}`).join('; ');
}

class BiliAuth {
  /** @param {{log?: Function, fetchImpl?: Function}} [opts] */
  constructor(opts) {
    const o = opts || {};
    this.log = typeof o.log === 'function' ? o.log : () => {};
    this._fetch = typeof o.fetchImpl === 'function' ? o.fetchImpl : (...a) => fetch(...a);
    this.buvidCookie = '';
    this.qrCookieJar = '';   // 生成接口的 Set-Cookie 需回传轮询（保持会话完整）
  }

  async ensureBuvid() {
    if (this.buvidCookie) return this.buvidCookie;
    try {
      const r = await this._fetch('https://api.bilibili.com/x/frontend/finger/spi', { headers: { 'User-Agent': BILI_UA } });
      const j = await r.json();
      if (j.code === 0 && j.data) this.buvidCookie = `buvid3=${j.data.b_3}; buvid4=${j.data.b_4}`;
    } catch (e) { /* 忽略 */ }
    return this.buvidCookie;
  }

  async qrcodeGenerate() {
    const buvid = await this.ensureBuvid();
    const headers = {
      'User-Agent': BILI_UA,
      'Referer': 'https://www.bilibili.com/',
      'Origin': 'https://www.bilibili.com',
      'Accept': 'application/json, text/plain, */*',
    };
    if (buvid) headers['Cookie'] = buvid;
    const res = await this._fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', { headers });
    // 保存 Set-Cookie 到会话
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    if (setCookies.length) this.qrCookieJar = mergeCookies(this.qrCookieJar || buvid, setCookies);
    const j = await res.json();
    if (j.code !== 0 || !j.data) throw new Error('获取二维码失败: ' + (j.message || j.code));
    return { url: j.data.url, key: j.data.qrcode_key };
  }

  async qrcodePoll(key) {
    await this.ensureBuvid();
    const headers = {
      'User-Agent': BILI_UA,
      'Referer': 'https://www.bilibili.com/',
      'Origin': 'https://www.bilibili.com',
      'Accept': 'application/json, text/plain, */*',
    };
    if (this.qrCookieJar) headers['Cookie'] = this.qrCookieJar;
    const res = await this._fetch(`https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${key}&source=main-fe-header`, { headers });
    const j = await res.json();
    // ★v5.6 安全 A5★ 原来 log 整个响应体：data.url 里可能嵌着登录 Cookie（下面"方式1/方式2"的
    // 注释本身就写了这点）→ 凭证进 diagnose.log，再被导出就泄漏。只记状态码足够排查了。
    const pollStatus = (j.data && typeof j.data.code === 'number') ? j.data.code : j.code;
    this.log('扫码poll: 状态码 ' + pollStatus);
    // B站状态码在 data.code（外层 code 恒为 0）：86101 未扫码 / 86090 已扫未确认 / 86038 过期 / 0 成功
    const status = (j.data && typeof j.data.code === 'number') ? j.data.code : j.code;
    if (status === 0 && j.data && j.data.url) {
      // 方式1：从 url query 提取 Cookie
      let parts = [];
      try {
        const u = new URL(j.data.url);
        for (const [k, v] of u.searchParams) {
          if (/^(SESSDATA|bili_jct|DedeUserID|DedeUserID__ckMd5|sid|buvid3|buvid4)$/.test(k)) parts.push(`${k}=${v}`);
        }
      } catch (e) { /* 忽略 */ }
      // 方式2：crossDomain/ticket 形式——直接请求拿 Set-Cookie（不跟随重定向）
      if (!parts.length && j.data.url.startsWith('http')) {
        try {
          const r2 = await this._fetch(j.data.url, {
            headers: { 'User-Agent': BILI_UA, 'Referer': 'https://www.bilibili.com/', 'Origin': 'https://www.bilibili.com' },
            redirect: 'manual',
          });
          const sc = typeof r2.headers.getSetCookie === 'function' ? r2.headers.getSetCookie() : [];
          const map = new Map();
          sc.forEach(c => {
            const i = c.indexOf('=');
            if (i > 0) map.set(c.slice(0, i).trim(), c.slice(i + 1, c.indexOf(';') > 0 ? c.indexOf(';') : undefined).trim());
          });
          for (const [k, v] of map) {
            if (/^(SESSDATA|bili_jct|DedeUserID|DedeUserID__ckMd5|sid)$/.test(k)) parts.push(`${k}=${v}`);
          }
        } catch (e) { this.log('crossDomain获取cookie失败:', e.message); }
      }
      this.qrCookieJar = '';
      return { code: 0, cookie: parts.join('; '), got: parts.length };
    }
    return { code: status, message: (j.data && j.data.message) || j.message || '扫码状态' };
  }
}

module.exports = { BiliAuth, mergeCookies, BILI_UA };
