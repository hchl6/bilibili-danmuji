/**
 * 在线音乐编排（点歌机 · 在线音源第四层）
 * =================================================
 * 一条链：搜索（lib/music-search）→ 取链（lib/lx-host）→ 下载 → 校验 → 落缓存 → 交给播放器
 *
 * ★为什么必须下载到本地，而不是把远程 URL 丢给播放器★
 *   1. 播放地址**带时效**（URL 里嵌时间戳），点完等几秒就 403。播放器还要 seek/暂停，
 *      一次下载本地播放才稳。
 *   2. 远程 URL 不可信：实测有源返回 200 + 正常 content-type，内容却是 0.18MB 的
 *      「防盗链打击音频」。只看"能拉流"会被骗，**必须校验文件头 + 大小**。
 *
 * ★三道校验★（少一道都会把垃圾当歌播出去）
 *   1. 大小下限 500KB —— 短片段/提示音大多几十到几百 KB
 *   2. 文件头魔数 —— ID3/fLaC/OggS/RIFF/ftyp，不是音频一律作废
 *   3. 缓存先写 .part 再 rename —— 半截文件永远进不了缓存
 *
 * ★缓存键按「歌名+歌手」而不是按源 ID★
 *   同一首歌在酷我、酷狗会各有一个 ID，按 ID 存会白占两份空间。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normalize } = require('./music-library.js');
const { search } = require('./music-search.js');

const MIN_AUDIO_BYTES = 500 * 1024;        // 小于这个基本是片段/提示音
const MAX_AUDIO_BYTES = 120 * 1024 * 1024; // 单曲上限，防黑洞
const DL_TIMEOUT_MS = 90000;
// 连接阶段超时（只在"还有备用节点可换"时启用）。正常 B 站 CDN 200~600ms 就出响应头，
// 给 5 秒足够宽松；坏节点不用再死等 undici 默认的 10 秒。
const CONNECT_TIMEOUT_MS = 5000;
// ★低速切换阈值（v5.4.x）★
// 实测 B 站个别 CDN 节点**连得上、也不断，就是慢**：同一条《后来》9.96MB，取链 142ms 正常，
// 下载却要 14939 / 9691 / 10522ms（三次重测都这样，约 680KB/s）；正常节点 6-8MB 只要几百毫秒
// （16MB/s 量级）。这种节点不会触发连接超时，傻等就是让观众干看十几秒 —— 手上还有备用节点。
// 判据：开头 2 秒收不到 2MB 就换节点（正常节点在这个窗口内早下完了）。
const SLOW_GRACE_MS = 2000;
const SLOW_CHECK_BYTES = 2 * 1024 * 1024;
// 文件本来就小（<3MB）就别折腾了：换个节点省下的时间还不够一次握手。
const SLOW_CHECK_MIN_TOTAL = 3 * 1024 * 1024;
// ★点歌索引（v5.4.x）★
// 缓存只省"下载"，因为要先搜出 bvid/songmid 才能算 key —— 搜索本身还要 400ms 起，
// 上游（洛雪）抖动时实测能到 25 秒。直播间观众反复点同一首歌是常态，所以记一份
// 「关键词 → 上次选中的那条曲目」，下次同关键词直接拿 meta 算 key，命中缓存就
// **完全跳过搜索**。
// 失效：12 小时后自动过期（期间可能出了更好的版本）；优先UP名单一改就整体清空。
const INDEX_FILE = '.keyword-index.json';
const INDEX_TTL_MS = 12 * 3600 * 1000;
const INDEX_MAX = 200;
const DEFAULT_TTL_MS = 7 * 24 * 3600 * 1000;   // 缓存留 7 天
const DEFAULT_MAX_CACHE = 2 * 1024 * 1024 * 1024; // 缓存总量上限 2GB

/** 按文件头判断是不是真音频，顺便给出扩展名 */
function sniffAudio(buf) {
  if (!buf || buf.length < 12) return null;
  const b3 = buf.subarray(0, 3).toString('latin1');
  const b4 = buf.subarray(0, 4).toString('latin1');
  if (b3 === 'ID3') return { ext: '.mp3', fmt: 'mp3' };
  if (b4 === 'fLaC') return { ext: '.flac', fmt: 'flac' };
  if (b4 === 'OggS') return { ext: '.ogg', fmt: 'ogg' };
  if (b4 === 'RIFF') return { ext: '.wav', fmt: 'wav' };
  if (buf.subarray(4, 8).toString('latin1') === 'ftyp') return { ext: '.m4a', fmt: 'm4a' };
  // 裸 MP3 帧同步：0xFF 后三位是 111
  if (buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0) return { ext: '.mp3', fmt: 'mp3' };
  return null;
}

function safeUnlink(p) {
  try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) { return false; }
  return !fs.existsSync(p);   // 删完复查：被占用/权限不足时 unlink 会抛错或文件仍在，据实返回
}

class OnlineMusic {
  constructor(opts) {
    const o = opts || {};
    this.host = o.host || null;               // LxHost 实例（可为空 = 只能搜不能放）
    this.bili = o.bili || null;               // BiliMusic 实例（B 站兜底源，可为空）
    this.cacheDir = o.cacheDir;
    this.log = typeof o.log === 'function' ? o.log : () => {};
    this.ttlMs = o.ttlMs || DEFAULT_TTL_MS;
    this.maxCache = o.maxCache || DEFAULT_MAX_CACHE;
    // 删除函数可注入：测试用它模拟「文件被占用删不掉」，验证 cleanCache 统计不虚报
    this._unlink = (typeof o.unlink === 'function') ? o.unlink : safeUnlink;
    try { fs.mkdirSync(this.cacheDir, { recursive: true }); } catch (e) { /* 忽略 */ }
  }

  cacheKey(r) {
    // ★把"源内唯一 ID"也算进 key（v5.4.x）★
    // 原来只按「歌名|歌手」算，同一首歌的**两个不同视频**会撞成同一个 key：
    //   `晴天 / 周杰伦`(BV1xx)、`晴天 / 周杰伦`(BV2yy) → 同一个缓存文件。
    // 后果很实际：之前点过这首歌（缓存了 A 版本），后来加了「优先 UP 主」或换了更好的版本，
    // 再点同一首歌时 findCache 直接命中旧文件 —— **连搜索和取流都不做**，优先等于白设。
    // 加了 bvid / songmid / hash 之后就精准了：不同视频各存一份，各播各的。
    // 代价：老的缓存文件 key 对不上，会当过期文件被 TTL/总量清掉，首次点歌重新下一遍（一次性）。
    const uid = r.bvid || r.songmid || r.hash || '';
    return crypto.createHash('md5')
      .update(normalize(r.name) + '|' + normalize(r.singer) + '|' + uid)
      .digest('hex').slice(0, 16);
  }

  // ==================== 点歌索引（关键词 → 上次选中的曲目） ====================

  /** 惰性加载索引；顺手丢掉过期/残缺条目 */
  _loadIndex() {
    if (this._index) return this._index;
    this._index = {};
    let raw = null;
    try { raw = fs.readFileSync(path.join(this.cacheDir, INDEX_FILE), 'utf8'); }
    catch (e) { return this._index; }        // 第一次跑，没有文件
    try {
      const j = JSON.parse(raw);
      if (!j || typeof j !== 'object') return this._index;
      for (const k of Object.keys(j)) {
        const e = j[k];
        if (!e || !e.at || !e.meta || !e.meta.name) continue;
        if (Date.now() - e.at > INDEX_TTL_MS) continue;
        this._index[k] = e;
      }
    } catch (e) {
      // 文件坏了就当空索引重建，不要因为一个可有可无的加速项把点歌搞崩
      this.log('[online] 点歌索引损坏，已重建: ' + e.message);
      this._index = {};
    }
    return this._index;
  }

  _saveIndex() {
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      // 用 .writing 而不是 .part：.part 是音频半截文件，cleanCache 会无条件删，
      // 两个语义混在一起以后排查会被误导
      const tmp = path.join(this.cacheDir, INDEX_FILE + '.writing');
      fs.writeFileSync(tmp, JSON.stringify(this._index || {}));
      fs.renameSync(tmp, path.join(this.cacheDir, INDEX_FILE));
    } catch (e) {
      this.log('[online] 写点歌索引失败（不影响点歌）: ' + e.message);
    }
  }

  /**
   * 查「这个关键词上次点的是哪条」
   * @param {string} kw
   * @param {object} [opts] { source } —— 只认指定源（B 站分支传 'bili'，别拿到洛雪那条白试一次）
   * @returns {object|null} 曲目 meta
   */
  memoGet(kw, opts) {
    const key = normalize(kw);
    if (!key) return null;
    const e = this._loadIndex()[key];
    if (!e) return null;
    if (opts && opts.source && (!e.meta || e.meta.source !== opts.source)) return null;
    return e.meta;
  }

  /** 记下「这个关键词最终选中的是哪条」，只记成功的那条 */
  memoSet(kw, meta) {
    const key = normalize(kw);
    if (!key || !meta || !meta.name) return;
    const idx = this._loadIndex();
    idx[key] = { at: Date.now(), meta };
    const keys = Object.keys(idx);
    if (keys.length > INDEX_MAX) {
      // 超量就丢最旧的，别让这个文件无限长
      keys.sort((a, b) => (idx[a].at || 0) - (idx[b].at || 0));
      for (const k of keys.slice(0, keys.length - INDEX_MAX)) delete idx[k];
    }
    this._saveIndex();
  }

  /** 清空索引 —— 优先 UP 主名单一变就必须清，否则会一直复用旧版本，等于优先白设 */
  memoClear() {
    this._index = {};
    this._saveIndex();
  }

  /** 已有可用缓存就直接返回（不再联网） */
  findCache(r) {    const key = this.cacheKey(r);
    let names = [];
    try { names = fs.readdirSync(this.cacheDir); } catch (e) { return null; }
    const hit = names.find(n => n.startsWith(key + '.') && !n.endsWith('.part'));
    if (!hit) return null;
    const p = path.join(this.cacheDir, hit);
    try {
      const st = fs.statSync(p);
      if (st.size < MIN_AUDIO_BYTES) { safeUnlink(p); return null; }
      if (this.ttlMs > 0 && Date.now() - st.mtimeMs > this.ttlMs) { safeUnlink(p); return null; }
      return p;
    } catch (e) { return null; }
  }

  /** 下载 + 三道校验，落 .part 再 rename
   *  @param extraHeaders 额外请求头 —— B 站 CDN 不带 Referer 直接 403，必须由调用方塞进来
   */
  /**
   * 下载音频到缓存。★支持备用节点（B 站 backupUrl）★
   * 实测 B 站 CDN 个别节点会 `UND_ERR_CONNECT_TIMEOUT`（连网关都连不上），
   * 同一首歌的主地址超时、备用地址却正常。`getUrl` 一直有返回 backup，
   * 但这里之前只认主地址 → 白浪费一次现成的重试机会，白白换下一条歌。
   * @param {string} url 主地址
   * @param {object} r 曲目元信息
   * @param {object} extraHeaders 额外请求头（B 站必须带 Referer）
   * @param {string[]} altUrls 备用地址列表
   */
  async download(url, r, extraHeaders, altUrls) {
    const urls = [url].concat(Array.isArray(altUrls) ? altUrls : []).filter(Boolean);
    let lastErr = null;
    for (let i = 0; i < urls.length; i++) {
      try {
        // ★还有下一个节点可换时才限连接超时★ 单纯等死没意义，快速失败换节点才是最优。
        // 没有备用节点就老实等全程（只有一次机会，提前掐等于白瞎）。
        const hasNext = i < urls.length - 1;
        return await this._downloadOne(urls[i], r, extraHeaders, hasNext);
      } catch (e) {
        lastErr = e;
        // 文件本身的问题（太大/写不进去）换节点也一样，直接抛，别浪费一次请求
        const worthRetry = i < urls.length - 1 && !/文件过大|写缓存失败/.test(e.message);
        if (!worthRetry) throw e;
        this.log('[online] 下载失败（' + e.message + '），换备用节点重试');
      }
    }
    throw lastErr || new Error('下载失败：没有可用地址');
  }

  /**
   * @param {boolean} quickFail 还有备用节点时给连接阶段设短超时
   */
  async _downloadOne(url, r, extraHeaders, quickFail) {
    const key = this.cacheKey(r);
    const part = path.join(this.cacheDir, key + '.part');
    const t0 = Date.now();
    // ★连接阶段超时★ Node/undici 默认连接超时要等满 10 秒才报 UND_ERR_CONNECT_TIMEOUT。
    // 实测 B 站个别 CDN 节点就是这样：正常节点 200~600ms 就出响应头，坏节点死等 10 秒。
    // 还有备用节点可换时，连接阶段只给 5 秒 —— 快速失败切节点，总耗时从 10s+ 压到 5s 内。
    const ctrl = new AbortController();
    let connTimedOut = false;
    const connTimer = setTimeout(() => { connTimedOut = true; ctrl.abort(); }, quickFail ? CONNECT_TIMEOUT_MS : DL_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(url, {
        headers: Object.assign(
          { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
          extraHeaders || {},
        ),
        signal: ctrl.signal,
      });
    } catch (e) {
      // ★带上底层原因★ 只报 "fetch failed" 排不了障：看不出是连接超时(UND_ERR_CONNECT_TIMEOUT)、
      // ECONNRESET 还是 DNS 挂了。B 站 CDN 超时就是靠这个码认出来的。
      const c = connTimedOut ? '连接超时' : (e.cause && (e.cause.code || e.cause.message));
      throw new Error('下载失败: ' + e.message + (c ? '(' + c + ')' : ''));
    } finally {
      clearTimeout(connTimer);
    }
    if (!resp.ok) throw new Error('下载失败 HTTP ' + resp.status);

    const len = Number(resp.headers.get('content-length') || 0);
    if (len > MAX_AUDIO_BYTES) throw new Error('文件过大(' + Math.round(len / 1048576) + 'MB)，拒绝');

    let buf;
    // 响应头到了不代表传完了 —— 传一半卡住同样会永久挂着，body 阶段单独给全程超时
    const bodyTimer = setTimeout(() => ctrl.abort(), DL_TIMEOUT_MS);
    try {
      // 有备用节点可换、且文件本身不小 → 流式读，边读边看速度，慢了就掐掉换节点。
      // 没得换（quickFail=false）或者文件很小，就老实一次性读完，省得白折腾。
      const worthWatching = quickFail && resp.body && !(len > 0 && len < SLOW_CHECK_MIN_TOTAL);
      buf = worthWatching
        ? await this._readBodyWatchingSpeed(resp, ctrl)
        : Buffer.from(await resp.arrayBuffer());
    } catch (e) {
      // 慢节点是我们自己掐的，别报成"下载中断"让人以为是网络断了
      throw e.slow ? e : new Error('下载中断: ' + e.message);
    } finally { clearTimeout(bodyTimer); }

    // ★先嗅探文件头，再判大小★
    // 反过来的话，一段 34 字节的 HTML 报错会是「内容过小」，看着像网络问题，
    // 实际是拿到了防盗链拦截页 —— 错误信息要把人往正确方向引。
    const sniff = sniffAudio(buf);
    if (!sniff) {
      const preview = buf.subarray(0, 40).toString('utf8').replace(/[^\x20-\x7E\u4e00-\u9fa5]/g, '.');
      throw new Error('不是音频文件（开头: ' + preview.slice(0, 30) + '）');
    }
    if (buf.length < MIN_AUDIO_BYTES) {
      throw new Error('内容过小(' + Math.round(buf.length / 1024) + 'KB)，疑似片段或提示音');
    }
    const finalFile = path.join(this.cacheDir, key + sniff.ext);
    try {
      fs.writeFileSync(part, buf);
      fs.renameSync(part, finalFile);
    } catch (e) {
      safeUnlink(part);
      throw new Error('写缓存失败: ' + e.message);
    }
    return { file: finalFile, bytes: buf.length, fmt: sniff.fmt, ms: Date.now() - t0 };
  }

  /**
   * 流式读 body，顺便盯速度：开头 SLOW_GRACE_MS 收不到 SLOW_CHECK_BYTES 就掐掉，
   * 抛一个带 slow=true 的错，让 download() 换下一个备用节点。
   *
   * ★为什么不能只看"连得上/下得完"★
   *   实测那条慢节点既不超时也不报错，就是稳定 680KB/s，10MB 的歌唱 15 秒。
   *   连接超时、全程超时（90s）都拦不住它 —— 只有"单位时间收了多少字节"能识别。
   *
   * ★为什么阈值定 2 秒 2MB★
   *   正常 B 站 CDN 是 16MB/s 量级，2 秒足够下完 6-8MB 的整首歌（实测 400~1800ms 收工），
   *   所以只要 2 秒还没到 2MB，基本可以断定这个节点不行。
   *   反过来宁可略微误判也要切：切错了顶多多花一次握手，不切就是观众干等十几秒。
   * @returns {Promise<Buffer>}
   */
  async _readBodyWatchingSpeed(resp, ctrl) {
    const reader = resp.body.getReader();
    const chunks = [];
    let got = 0;
    let slowFired = false;
    const slowTimer = setTimeout(() => {
      if (got >= SLOW_CHECK_BYTES) return;
      slowFired = true;
      try { ctrl.abort(); } catch (e) { /* 已经结束，无所谓 */ }
    }, SLOW_GRACE_MS);
    try {
      for (;;) {
        const d = await reader.read();
        if (d.done) break;
        chunks.push(Buffer.from(d.value));
        got += d.value.length;
      }
    } catch (e) {
      if (slowFired) {
        const err = new Error('节点太慢（' + (SLOW_GRACE_MS / 1000) + 's 只收到 '
          + Math.round(got / 1024) + 'KB）');
        err.slow = true;
        throw err;
      }
      throw e;
    } finally {
      clearTimeout(slowTimer);
    }
    return Buffer.concat(chunks, got);
  }

  /** 单独处理一条结果：缓存 → 取链 → 下载校验。失败返回 {ok:false, error}，不抛 */
  async _tryOne(r, quality) {
    const cacheHit = this.findCache(r);
    if (cacheHit) return { ok: true, file: cacheHit, cached: true, from: 'cache' };

    // B 站走自己的取流逻辑（WBI/DASH 那套跟洛雪脚本完全不同），
    // 而且下载必须带 Referer，所以走单独分支而不是硬塞进 host 接口
    let got;
    let dlHeaders;
    if (r.source === 'bili') {
      if (!this.bili) return { ok: false, error: 'B 站音源未初始化' };
      try {
        got = await this.bili.getUrl(r);
      } catch (e) {
        return { ok: false, error: 'B 站取流异常: ' + e.message };
      }
      dlHeaders = this.bili.downloadHeaders();
      if (got.ok) r.cid = r.cid || got.cid;
    } else {
      if (!this.host) return { ok: false, error: '音源宿主未启动' };
      try {
        got = await this.host.getUrl(r.source, r, quality || '320k');
      } catch (e) {
        return { ok: false, error: '取链异常: ' + e.message };
      }
    }
    if (!got.ok) return { ok: false, error: '取链失败: ' + (got.reason || '') };

    try {
      // ★把备用节点一起传下去★ B 站 CDN 单节点偶发连接超时（实测死等 10 秒），
      // backupUrl 通常指向完全不同的域名/节点（如 upos-sz-mirrorzos.bilivideo.com）
      const alts = Array.isArray(got.backups) ? got.backups : (got.backup ? [got.backup] : null);
      const dl = await this.download(got.url, r, dlHeaders, alts);
      this.log('[online] 下载完成 ' + (dl.bytes / 1048576).toFixed(2) + 'MB ' + dl.fmt
        + '，来自 ' + got.from + '，取链 ' + got.ms + 'ms 下载 ' + dl.ms + 'ms');
      return {
        ok: true, file: dl.file, cached: false, from: got.from,
        bytes: dl.bytes, fmt: dl.fmt, linkMs: got.ms, dlMs: dl.ms,
      };
    } catch (e) {
      // ★这里就是假链接的兜底★ 校验没过，调用方换下一条结果再试
      this.log('[online] 「' + r.name + '/' + r.singer + '」下载校验失败: ' + e.message + '，换下一条');
      return { ok: false, error: e.message };
    }
  }

  /** 点用户明确选中的那一条（面板里点第二条）——不再重新搜索，直接用它给的元信息 */
  async resolveOne(meta, opts) {
    const o = opts || {};
    const t0 = Date.now();
    if (!meta || !meta.source || !(meta.songmid || meta.hash || meta.bvid) || !meta.name) {
      return { ok: false, reason: '曲目信息不完整' };
    }
    const r = {
      source: String(meta.source),
      songmid: String(meta.songmid || ''),
      hash: String(meta.hash || ''),
      bvid: String(meta.bvid || ''),     // B 站源用这个定位视频
      cid: meta.cid || null,             // 有就复用，没有取流时再查（省一次请求）
      name: String(meta.name),
      singer: String(meta.singer || ''),
      album: String(meta.album || ''),
      duration: Number(meta.duration) || 0,
      qualities: Array.isArray(meta.qualities) ? meta.qualities : [],
    };
    const res = await this._tryOne(r, o.quality);
    if (!res.ok) return Object.assign({ ok: false, reason: res.error, meta: r, totalMs: Date.now() - t0 }, {});
    return Object.assign({ meta: r, totalMs: Date.now() - t0 }, res);
  }

  /**
   * 点一首在线歌（关键词）：搜 → 取链 → 下载校验 → 返回本地文件
   * 会依次试前 maxTries 条结果，某条拿到假链接就自动换下一条。
   * @param {string} keyword
   * @param {object} opts { limit, quality, maxTries, log }
   */
  async resolveSong(keyword, opts) {
    const o = opts || {};
    const log = typeof o.log === 'function' ? o.log : this.log;
    const maxTries = o.maxTries || 3;
    const t0 = Date.now();

    const s = await search(keyword, { limit: o.limit || 10, log });
    if (!s.ok) return { ok: false, reason: s.reason, tried: s.tried };

    const searchMs = Date.now() - t0;
    const picked = s.results.slice(0, maxTries);
    log('[online] 「' + keyword + '」搜到 ' + s.results.length + ' 条，首条: '
      + picked[0].name + ' / ' + picked[0].singer + '（' + picked[0].source + '）');

    const attempts = [];
    for (const r of picked) {
      const res = await this._tryOne(r, o.quality);
      if (res.ok) {
        return Object.assign({
          meta: r, searchMs, totalMs: Date.now() - t0, attempts,
        }, res);
      }
      attempts.push({ meta: r, error: res.error });
    }

    return {
      ok: false,
      reason: '试了 ' + picked.length + ' 条都没拿到可用音频',
      attempts, searchMs, totalMs: Date.now() - t0,
    };
  }

  /** 缓存统计 + 按 TTL/总量清理 */
  cleanCache() {
    let names = [];
    try { names = fs.readdirSync(this.cacheDir); } catch (e) { return { removed: 0, kept: 0, bytes: 0 }; }
    let removed = 0;
    let failed = 0;
    const unlink = (p) => { try { return !!this._unlink(p); } catch (e) { return false; } };   // 抛错也当删除失败，绝不虚报
    const files = [];
    for (const n of names) {
      const p = path.join(this.cacheDir, n);
      let st;
      try { st = fs.statSync(p); } catch (e) { continue; }
      if (!st.isFile()) continue;
      // ★点歌索引不是音频，别当缓存删★ 它是「关键词 → 曲目」的加速表，
      // 被 TTL/总量清理顺手带走的话，下次点同一首歌又得重新搜一遍。
      // 以 . 开头的（含 .keyword-index.json / .writing 半截）一律不参与缓存清理。
      if (n.startsWith('.')) continue;
      // 半截文件一律清掉；删不掉计入 failed，绝不虚报 removed（被占用时旧逻辑会谎称删了）
      if (n.endsWith('.part')) { if (unlink(p)) removed++; else failed++; continue; }
      files.push({ p, size: st.size, mtime: st.mtimeMs });
    }
    // 先按 TTL 删
    if (this.ttlMs > 0) {
      for (const f of files) {
        if (Date.now() - f.mtime > this.ttlMs) { if (unlink(f.p)) { removed++; f.gone = true; } else { failed++; } }
      }
    }
    // 再看总量，从最旧的开始删
    let alive = files.filter(f => !f.gone);
    let total = alive.reduce((a, f) => a + f.size, 0);
    if (total > this.maxCache) {
      alive.sort((a, b) => a.mtime - b.mtime);
      for (const f of alive) {
        if (total <= this.maxCache) break;
        if (unlink(f.p)) { total -= f.size; removed++; f.gone = true; } else { failed++; }
      }
    }
    alive = alive.filter(f => !f.gone);
    return { removed, kept: alive.length, bytes: total, failed };
  }

  stats() {
    let names = [];
    try { names = fs.readdirSync(this.cacheDir); } catch (e) { return { files: 0, bytes: 0 }; }
    let bytes = 0, files = 0;
    for (const n of names) {
      // 索引文件（.keyword-index.json）不属于音频缓存，别算进"缓存占用 xx MB"里丢人
      if (n.endsWith('.part') || n.startsWith('.')) continue;
      try { bytes += fs.statSync(path.join(this.cacheDir, n)).size; files++; } catch (e) { /* 忽略 */ }
    }
    return { files, bytes };
  }
}

module.exports = { OnlineMusic, sniffAudio, MIN_AUDIO_BYTES };
