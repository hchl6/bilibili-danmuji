/**
 * 本地歌库（点歌机 P1）
 * =================================================
 * 设计取舍（少爷 2026-11-12 定）：**手动导入，不自动扫盘**。
 *   - 不扫全盘：慢、可能卡目录、也不该去翻用户其他文件
 *   - 只吃「用户明确给的路径」：某个文件夹，或某一首歌
 *   - 索引持久化到 save/music-library.json，重启不用重新导入
 *
 * 文件名解析策略（保守但搜索友好）：
 *   常见命名 `歌手 - 歌名.mp3` / `歌名 - 歌手.mp3` / `01. 歌名.mp3` / `歌名.mp3`
 *   两段式无法确定谁是谁（没有元数据），所以：按 ` - ` 拆开当 artist/title，
 *   同时把**原始文件名也塞进关键词**，搜的时候 title/artist/filename 全都匹配。
 *   这样猜错顺序也照样搜得到，比"猜对了才搜得到"稳。
 */
const fs = require('fs');
const path = require('path');

// 支持的扩展名（miniaudio 能解的格式；m4a/aac 不一定行，故意不收，免得点了放不出声）
const AUDIO_EXT = new Set(['.mp3', '.flac', '.wav', '.ogg']);
const MAX_TRACKS = 5000;          // 上限，防手抖导入巨大目录把内存吃爆
const MAX_SCAN_DEPTH = 4;         // 递归深度上限
const MAX_SCAN_FILES = 20000;     // 扫描时最多看这么多文件

function makeId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// 全角转半角 + 去空格 + 小写，用于搜索归一化
function normalize(s) {
  return String(s || '')
    .replace(/[\uFF01-\uFF5E]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[\s\-_·、,，.。()（）\[\]【】]/g, '')
    .toLowerCase();
}

// 从文件名推断 歌名/歌手
// ★不猜两段式顺序★：`稻香 - 周杰伦` 和 `周杰伦 - 稻香` 从文件名上无法区分，
// 猜错就会把歌名显示成歌手名（实测确实踩了）。所以：
//   title  = 去掉序号后的**完整名**（显示用它，搜索主字段）
//   artist = 拆出来的第一段，仅作"额外可搜字段"，不参与显示
// 这样搜"稻香"和搜"周杰伦"都能命中，显示也不会撒谎。
function parseName(filePath) {
  const base = path.basename(filePath, path.extname(filePath));
  // 去掉开头的序号：01. / 01 - / [01] / 1、
  const stripped = (base.replace(/^\s*[\[(（]?\d{1,3}[\]）)]?\s*[.\-、_ ]\s*/, '') || base).trim();
  const title = stripped || base;
  let artist = '';
  const m = stripped.split(/\s+[-–—]\s+/);
  if (m.length >= 2) artist = m[0].trim();
  return { title, artist };
}

// ★★v5.6 防崩溃 B2：statSync 不能裸调★★
// `existsSync(p) && statSync(p).isFile()` 这种写法是**典型 TOCTOU**（检查到使用之间，文件被删/改名/移走）。
// statSync 撞上就会抛 ENOENT/EPERM —— 而它跑在 scanMusicDir → importFolder 的同步递归里，
// 一抛就是 uncaughtException，整个弹幕姬进程没（念弹幕也跟着停）。
// 触发场景很日常：面板点「重新扫描」时歌库有几十上百首，扫描期间用户在资源管理器里随手删/移一个文件即可。
// 所以「判断类型」统一走这个不抛的包装，失败一律当"文件没了"，由调用方按跳过处理。
function statQuiet(p) {
  try {
    return fs.statSync(p);
  } catch (e) {
    return null;
  }
}

class MusicLibrary {
  constructor(storePath) {
    this.storePath = storePath;
    this.tracks = [];   // {id, path, title, artist, filename, ext, addedAt}
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.storePath)) {
        const raw = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
        if (Array.isArray(raw.tracks)) {
          // 只保留文件仍然存在的（用户可能把歌删了/移了）
          this.tracks = raw.tracks.filter(t => t && t.path && fs.existsSync(t.path));
        }
      }
    } catch (e) {
      this.tracks = [];
    }
    return this.tracks;
  }

  save() {
    try {
      const dir = path.dirname(this.storePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.storePath, JSON.stringify({ version: 1, tracks: this.tracks }, null, 2), 'utf8');
      return true;
    } catch (e) {
      return false;
    }
  }

  // 已存在判重：按绝对路径（大小写不敏感，Windows）
  _exists(p) {
    const low = path.resolve(p).toLowerCase();
    return this.tracks.some(t => path.resolve(t.path).toLowerCase() === low);
  }

  addFile(filePath) {
    const abs = path.resolve(filePath);
    // v5.6 B2：走 statQuiet（见其注释）。顺带去掉 existsSync —— statSync 本身就能判存在，
    // 少一次系统调用，也彻底消掉「先检查再使用」那个时间窗。
    const st = statQuiet(abs);
    if (!st || !st.isFile()) return { ok: false, reason: '文件不存在' };
    const ext = path.extname(abs).toLowerCase();
    if (!AUDIO_EXT.has(ext)) return { ok: false, reason: '不支持的格式 ' + ext };
    if (this._exists(abs)) return { ok: false, reason: '已在歌库中' };
    if (this.tracks.length >= MAX_TRACKS) return { ok: false, reason: '歌库已满（上限 ' + MAX_TRACKS + ' 首）' };
    const { title, artist } = parseName(abs);
    const track = {
      id: makeId(),
      path: abs,
      title,
      artist,
      filename: path.basename(abs),
      ext,
      addedAt: Date.now(),
    };
    this.tracks.push(track);
    return { ok: true, track };
  }

  // 导入一个文件夹（递归，限深度）
  importFolder(dirPath) {
    const abs = path.resolve(dirPath);
    // v5.6 B2：同样走 statQuiet。目录本身在扫描前被移走/断网盘掉线都会让裸 statSync 抛。
    const st = statQuiet(abs);
    if (!st || !st.isDirectory()) {
      return { ok: false, reason: '目录不存在', added: 0, skipped: 0 };
    }
    let added = 0;
    let skipped = 0;
    let seen = 0;
    const walk = (dir, depth) => {
      if (depth > MAX_SCAN_DEPTH || seen >= MAX_SCAN_FILES || this.tracks.length >= MAX_TRACKS) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        return;
      }
      for (const ent of entries) {
        if (seen >= MAX_SCAN_FILES || this.tracks.length >= MAX_TRACKS) return;
        seen++;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
          walk(full, depth + 1);
        } else if (AUDIO_EXT.has(path.extname(ent.name).toLowerCase())) {
          const r = this.addFile(full);
          if (r.ok) added++;
          else skipped++;
        }
      }
    };
    walk(abs, 0);
    return { ok: true, added, skipped, total: this.tracks.length };
  }

  remove(id) {
    const i = this.tracks.findIndex(t => t.id === id);
    if (i < 0) return false;
    this.tracks.splice(i, 1);
    return true;
  }

  clear() {
    const n = this.tracks.length;
    this.tracks = [];
    return n;
  }

  // 关键词搜索：先精确包含，再退化为"所有词都命中"（空格分词，允许乱序）
  search(keyword, limit = 8) {
    const kw = normalize(keyword);
    if (!kw) return [];
    const scored = [];
    for (const t of this.tracks) {
      const hay = normalize(t.title) + '|' + normalize(t.artist) + '|' + normalize(t.filename);
      let score = -1;
      if (normalize(t.title) === kw) score = 100;
      else if (normalize(t.title).startsWith(kw)) score = 80;
      else if (normalize(t.title).includes(kw)) score = 60;
      else if (normalize(t.artist).includes(kw)) score = 40;
      else if (hay.includes(kw)) score = 30;
      else {
        // 分词：每个词都要能命中任意字段（允许"晴天 周杰伦"这种顺序反的）
        const parts = String(keyword).trim().split(/\s+/).map(normalize).filter(Boolean);
        if (parts.length > 1 && parts.every(p => hay.includes(p))) score = 20;
      }
      if (score >= 0) scored.push({ t, score });
    }
    scored.sort((a, b) => b.score - a.score || a.t.title.localeCompare(b.t.title, 'zh'));
    return scored.slice(0, limit).map(s => s.t);
  }

  get(id) {
    return this.tracks.find(t => t.id === id) || null;
  }

  list() {
    return this.tracks;
  }
}

module.exports = { MusicLibrary, parseName, normalize, AUDIO_EXT };
