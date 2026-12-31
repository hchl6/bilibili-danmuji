/**
 * B 站视频音源（v5.2+）
 * ============================================================================
 * 思路：把 B 站视频的音频轨当音乐放。曲库比任何正版音乐库都全（冷门歌、翻唱、
 * OST、游戏 BGM 都有），而且免费、接口稳定 —— 洛雪那种公益脚本寿命以小时计，
 * B 站这条能长期活着。定位是**兜底源**，不是主源（慢 1.5~2 秒，要解码）。
 *
 * 三段链路（全部实测过）：
 *   1. 搜索  wbi/search/type?search_type=video   —— 需要 WBI 签名，游客可用
 *   2. 取流  playurl?fnval=16                    —— fnval=16 才是 DASH（音视频分离）
 *   3. 下载  带 Referer 下 m4s                    —— 拿到的全是 AAC，播放器侧靠 PyAV 边播边解
 *
 * ★三个必须记住的坑★
 *   · WBI 签名的 value 要先滤掉 !'()* 再 urlencode，顺序反了 w_rid 对不上
 *   · 搜索结果 duration 是 "mm:ss" 字符串，而且从 15 秒切片到整场直播录像都有
 *     → **必须按时长筛**，不然容易点到切片
 *   · 下载必须带 Referer: https://www.bilibili.com/，否则 CDN 直接 403
 *     （音频 CDN 还会 302 跳到 upos-* 节点，得跟随）
 */
'use strict';
const crypto = require('crypto');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// B 站前端公开的混入表
const MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

// 音频档位：30216=64K 30232=132K 30280=192K 30250=Dolby 30251=Hi-Res FLAC
const QN_NAME = { 30216: '64K', 30232: '132K', 30280: '192K', 30250: 'Dolby', 30251: 'Hi-Res' };

const DEFAULT_MIN_SEC = 100;   // 1分40秒 —— 低于这个基本是切片/前奏
const DEFAULT_MAX_SEC = 480;   // 8分钟 —— 高于这个多半是合集/整场录像/直播回放
const API_TIMEOUT_MS = 15000;

// 明显不是单曲的标题（合集/直播回放/教程等），直接剔掉
const TITLE_BAD = /(直播回放|录播|合集|串烧|一小时|半小时|教程|教学|reaction|reacc|盘点|排行榜|榜单|歌单|连播|\d+\s*小时)/i;

// ★"不是原曲"的标题特征（v5.3，少爷 2026-11-27：B 站搜出来常是翻唱）★
// 为什么必须单独识别：B 站没有"正版音频库"，视频池里**原曲搬运 / 伴奏 / 鼓谱 / 指弹 /
// DJ版 / 游戏还原 / 儿歌**全混在一起，而且这些非原曲的播放量**经常比正曲还高**。
// 实测「孤勇者 陈奕迅」：正曲 323.9万 / 186.8万，但「架子鼓动态鼓谱」18.5万、
// 「伴奏（和声版）」4.5万、「DJ版」2.0万、「儿歌」9270 —— 纯按播放量排，鼓谱会被顶上来。
// 所以先按这层把非原曲沉底，再在剩下的里按播放量排。
//
// ★必须按"大类"分组成组豁免，不能只精确匹配单个词★
// 反例：观众点「孤勇者 伴奏」，标题写「伴奏（和声版）」—— 只豁免"伴奏"的话，
// "和声版"仍会把它判成非原曲，结果观众点伴奏反而给他原曲。同类的词要一起豁免。
const BAD_PICK_GROUPS = [
  ['伴奏', '和声版', '纯音乐', 'instrumental', 'karaoke', 'offvocal', '无人声'],
  ['翻唱', '翻自', 'cover', '唱见', '改编版'],
  ['dj版', 'remix', '电音', '8d', '环绕版'],
  ['降调', '升调', '慢速版', '加速版'],
  ['鼓谱', '架子鼓', '指弹', '吉他', '钢琴', '尤克里里', '口琴', '二胡', '小提琴',
    '古筝', '琵琶', '笛子', '简谱', '买断谱', '音游'],
  ['鬼畜', '音mad'],          // 不用裸 mad：Made 之类会误伤
  ['光遇', '还原'],
  ['儿歌', '童声'],
  ['ai翻唱', 'ai孙燕姿', 'ai生成'],
  // ★v5.4 补一组「同一首歌但不是原唱」★（少爷 2026-11-30）
  // 原来只认标题明写「翻唱/cover」的，实测大量爆款翻唱根本不写这两个字，而是靠
  // 「女声版」「万人合唱」「现场版」这类**唱法/场合标记** —— 播放量还往往压过原唱：
  //   「孤勇者」#2 前方高能！《孤勇者》女声版 超A燃炸！！  3256万（原唱搬运才 324万）
  //   「后来」#3 万人合唱《后来》，不觉泪目！            320万
  // ★刻意不加裸 `live`★ norm 后小写，`Alive` 会被 `live` 命中 —— 点《Alive》直接判非原曲。
  // 要覆盖直播现场就用「现场版/演唱会」这种不会撞车的词。
  ['女声版', '男声版', '女生版', '男生版', '合唱', '演唱会', '现场版'],
];
const BAD_PICK_WORDS = BAD_PICK_GROUPS.reduce((a, g) => a.concat(g), []);

/**
 * 标题是不是"非原曲"（伴奏/鼓谱/翻唱/DJ版/游戏还原…）。
 * ★关键词要的就是某一类时，整类豁免★ —— 观众真想点「孤勇者 伴奏」，
 * 不能把他的目标也沉底，否则点了伴奏反而给他原曲。
 */
function isBadPick(title, keyword) {
  const t = norm(title);
  const kw = norm(keyword);
  for (const g of BAD_PICK_GROUPS) {
    if (g.some(w => kw.includes(w))) continue;   // 关键词本身就要这一类
    if (g.some(w => t.includes(w))) return true;
  }
  return false;
}

/**
 * 匹配强度（排序第一层）：2 = 关键词所有 token 都命中，或整串命中；1 = 只命中一部分；0 = 不沾边。
 * 用途：「晴天 周杰伦」里两半都在标题上的，比只沾「周杰伦」的更可能是正曲。
 * ★跟 titleMatches 的分工★ titleMatches 只管"要不要收进来"（宽松），
 * matchRank 管"收进来之后谁排前面"（严格），别把两者混成一个。
 */
function matchRank(title, keyword) {
  const kw = String(keyword || '').trim();
  if (!kw) return 0;
  const t = norm(title);
  const kwNorm = norm(kw.replace(/\s+/g, ''));
  if (kwNorm && t.includes(kwNorm)) return 2;
  const tokens = kw.split(/\s+/).map(norm).filter(x => x.length >= 2);
  if (!tokens.length) return 0;
  const hit = tokens.filter(tk => t.includes(tk)).length;
  if (!hit) return 0;
  return hit === tokens.length ? 2 : 1;
}

function md5(s) {
  return crypto.createHash('md5').update(s).digest('hex');
}

/** "mm:ss" / "hh:mm:ss" → 秒。解析不了返回 0 */
function durToSec(s) {
  if (typeof s === 'number') return s;
  if (!s) return 0;
  const parts = String(s).split(':').map(Number);
  if (parts.some(n => !Number.isFinite(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** 剥掉搜索结果标题里的 <em class="keyword"> 高亮标签 */
function stripTag(t) {
  return String(t || '').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim();
}

/**
 * 解析「优先 UP 主」名单。面板里填的一串名字，用逗号/分号/空格隔开都认。
 * 支持星号通配：`JLRS*` 会把整个系列号都算进来（JLRS-LeoFM / JLRS-jayfm / JLRS日落fm）。
 * ★上限 5 个★ 每个 UP 主都要多发一次搜索请求，配一堆等于点一首歌等半天。
 */
function parsePreferUps(v) {
  const arr = Array.isArray(v) ? v : String(v == null ? '' : v).split(/[,，;；、\s]+/);
  const out = [];
  for (const x of arr) {
    const n = String(x || '').trim();
    // 单个 `*` 没意义（会把所有 UP 主都算优先），长度判定顺手把它挡掉
    if (n.length >= 2 && !out.includes(n)) out.push(n);
    if (out.length >= 5) break;
  }
  return out;
}

/**
 * 某个 UP 主名是不是命中了优先名单里的一条。
 * 不含 `*` = 精确相等（★不能用 includes★ 否则填 JLRS-LeoFM 会把 JLRS-jayfm 也认成自家）；
 * 含 `*` = 通配（`JLRS*` → 前缀匹配，`*录音棚*` 这种中间通配也认）。
 * ★不区分大小写★ 面板手输 `jlrs*` 也该能用。
 */
function upMatch(name, pattern) {
  const n = String(name || '');
  const p = String(pattern || '').trim();
  if (!n || !p) return false;
  if (!p.includes('*')) return n === p;
  const body = p.split('*')
    .map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  try {
    return new RegExp('^' + body + '$', 'i').test(n);
  } catch (e) {
    return false;
  }
}

/** 这批 UP 主名里有没有命中优先名单的（给排序打 upRank 用） */
function isPreferUp(name, ups) {
  if (!Array.isArray(ups) || !ups.length) return false;
  return ups.some(p => upMatch(name, p));
}

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\-_/\\|,.、，。！!？?（）()【】\[\]《》<>"'’‘“”:：;；·~+*#@&—–]/g, '');
}

/**
 * 标题是否跟关键词沾边。沾边 = 整串（去空格）包含，或任意一个 token 包含。
 * ★刻意宽松到"沾一个词就算"★：B 站标题由 UP 主自己写，错别字/加前后缀很常见
 * （实测有把「晴天」写成「睛天」的），只要歌名或歌手名有一个对上就算候选。
 * 判定逻辑集中在这里，测试也复用这一个函数，别在两处各写一套口径。
 */
function titleMatches(title, keyword) {
  const kw = String(keyword || '').trim();
  if (!kw) return false;
  const t = norm(title);
  const kwNorm = norm(kw.replace(/\s+/g, ''));
  if (kwNorm && t.includes(kwNorm)) return true;
  const tokens = kw.split(/\s+/).map(norm).filter(x => x.length >= 2);
  return tokens.some(tk => t.includes(tk));
}

/**
 * ★v5.4 判定「这是不是这首歌」+ 歌手投票（少爷 2026-11-30 要求再优化点歌）★
 * ============================================================================
 * 解决的问题：`isBadPick` 只能认出"明写了翻唱/伴奏"的，认不出**压根不是这首歌**的。
 * 实测「勇气」：`【原神】勇气戴于心上/隐藏成就…`（游戏任务攻略）、`《勇气大爆发》`（另一首歌）、
 * `七美德之勇气`（不是歌）全都和 `梁静茹《勇气》` 一样 matchRank=2，再按播放量比大小，
 * 原神攻略 262 万就把正曲位占了。同理「大鱼」混进《小男孩在田野抓鱼，抓到肥美大鱼》、
 * 「演员」混进《琴酒巅峰第一晋级赛误入演员盛宴》。
 *
 * ★书名号是最干净的信号★ B 站音乐类标题有强惯例：书名号里括的就是**这首歌的歌名**。
 *   `梁静茹《勇气》…`          → 括号里正好是「勇气」 → 是这首歌
 *   `《勇气大爆发》完整版`       → 括号里是「勇气大爆发」≠「勇气」 → **不是这首歌**
 *   `【原神】勇气戴于心上…《如狮子寻找勇气…》` → 括号里没一个是「勇气」 → 不是这首歌
 *   注意「有一个对上就算」：`《孤勇者》（《英雄联盟：双城之战》…）` 两个书名号，第一个对得上就行。
 *
 * ★歌手不用额外发请求★ 从**同一批搜索结果的标题**里投票就能拿到（标题格式高度规整：
 *   `梁静茹《勇气》`、`周杰伦 - 晴天`、`陈奕迅-孤勇者`）。实测 10 个关键词里 8 个投票第一名
 *   就是真歌手（梁静茹 22.2 票、周杰伦 9.5~11.2 票，都远超第二名 4.0）。
 *   ★投票不超过 2 票就不用★ 「起风了」这种翻唱比原唱火的（林俊杰 2553 万 > 原唱买辣椒也用券），
 *   每条标题歌手都不一样、全是 1 票 → 判不出来 → 自动降级回纯播放量排序，不会瞎猜。
 *
 * ★歌手只做"加分"不做"必需品"★ 反例：「孤勇者」官方原版标题
 *   `《孤勇者》（《英雄联盟：双城之战》动画剧集中文主题曲）` 里**根本没有「陈奕迅」三个字**。
 *   要是硬要求"标题必须含歌手"，官方原版第一个被砍掉。
 */

/** 提取标题里所有书名号内容（`《甲》《乙》` → ['甲','乙']） */
function bracketNames(title) {
  const out = [];
  const re = /《([^》]{1,40})》/g;
  const t = stripTag(title);
  let m;
  while ((m = re.exec(t))) out.push(m[1]);
  return out;
}

// 歌手提取时要去掉的噪声：这些都是标题里的修饰语，不是人名
// ★末尾那个裸 `res` 是 `Hi-Res` 的残片★ 标题 `【Hi-Res无损】梁静茹-勇气` 用「X-歌名」正则
// 匹配时，`X` 从分隔符 `-` 之后开始取，`Hi-` 被切掉只剩 `Res 梁静茹`，不清掉就会污染投票。
const SINGER_NOISE = /(百万豪装录音棚大声听|录音棚|大声听|前方高能|前方核能|注入灵魂|超A燃炸|燃炸|超燃|无损|无损音质|杜比音效|杜比|Hi-?res|动态歌词|完整版|高清|修复|1080P|4K|60FPS|MV|官方|原版|现场|演唱会|女声版|男声版|翻唱|纯享|收藏级|合集|超清|音质|耳机|循环|单曲|燃到|深情|送给|来了|res)/gi;

/** 把「在 刘若英」这种带口头语的片段洗成人名；洗不干净就返回空串（宁缺勿错） */
function cleanSinger(x) {
  if (!x) return '';
  let v = String(x)
    .replace(/[《》【】\[\]（）()「」“”"'']/g, ' ')
    .replace(SINGER_NOISE, ' ')
    .replace(/^(在|听|看|带给|送给|来自|演唱|歌手)\s*/g, '')   // 「在百万豪装…听刘若英」洗剩「在 刘若英」
    .replace(/[|｜·,，、。!！?？~～—–]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (v.length < 2 || v.length > 16) return '';
  return v;
}

/** 从单条标题里抠歌手候选（`X《歌名》` 的 X、`X - 歌名` 的 X、`《歌名》- X` 的 X） */
function singerCandidates(title, song, opt) {
  const t = stripTag(title);
  if (!song) return [];
  const out = [];
  const NO_SEP = '\\s\\-–—｜|《》【\\[\\]（()）「」‖';
  const songN = norm(song);
  const bracketOnly = !!(opt && opt.bracketOnly);

  // A/D. 围绕**书名号**两头找：`歌手《歌名》` 和 `《歌名》- 歌手`
  // ★必须用 nameSimilar 而不是正则精确匹配★ 观众/UP 主写的歌名常常差一两个字
  // （`我好像在哪见过你` vs 关键词 `我好像在哪里见过你`），精确匹配会把整条漏掉。
  for (const b of bracketNames(t)) {
    if (!nameSimilar(norm(b), songN)) continue;
    const idx = t.indexOf('《' + b + '》');
    if (idx < 0) continue;
    // A. 书名号前面那段（最多回看 16 字，遇到【《等停）
    if (idx > 0) {
      const before = t.slice(Math.max(0, idx - 16), idx);
      const mb = before.match(new RegExp('([^' + NO_SEP + ']{2,16})$'));
      if (mb) out.push(cleanSinger(mb[1]));
    }
    // D. 书名号后面紧跟的（`《歌名》- 薛之谦`）
    const after = t.slice(idx + b.length + 2);
    const ma = after.match(new RegExp('^\\s*[-–—｜|]?\\s*([^' + NO_SEP + ']{2,12})'));
    if (ma) out.push(cleanSinger(ma[1]));
  }

  // B/C. 「歌手 - 歌名」/「歌名 - 歌手」
  // ★opts.bracketOnly 时整段跳过★ 见 pickSinger：书名号是硬信号，先只用它投票，
  // 票数够了就不放开这一层。放开的话，拿「歌手」这个 token 当歌名去切分隔符会切出
  // 一堆 genre / 描述词（实测 `《我好像在哪见过你》薛之谦｜蒸汽波 Citypop 改编`
  // 投出「蒸汽波」一票）。
  // ★只抹包装符《》「」，不能抹 ‖★ ‖ 是分隔符（`薛之谦‖所以到哪里`），
  // 抹掉之后下面的 `[^NO_SEP]{2,12}` 就停不下来，会把整句歌词当成歌手名。
  const plain = t.replace(/【[^】]*】/g, '').replace(/[「」《》]/g, '');
  const parts = bracketOnly ? [] : plain.split(/[-–—|｜]/);
  // ★必须是"歌名紧贴分隔符"才算，而且窗口宽度就是歌名长度★
  // 用"包含"会误伤：`《我好像在哪见过你》薛之谦｜蒸汽波 Citypop 改编` 按 ｜ 切开后
  // 左边也含歌名，于是右边开头的「蒸汽波」被当成歌手投了一票 —— genre 名不是人名。
  // 窗口留余量同样会误伤（书名号 + 后面的歌手名一起被套进来），必须是严格贴边。
  // ★贴边判定不能用 textHasSong★ 它靠滑动窗口兜错字（9 字歌名拿 7 字窗口
  // 命中 6 字就算过），放在这种只有几个字的贴边场景里立刻就松了：
  // `像在哪见过你薛之谦` 也能算"含歌名"，于是「蒸汽波」被当成歌手。
  // 贴边就老老实实整段比：长度差不超过 2 字，且逐字重合 ≥80%。
  const edgeHit = (win) => {
    const w = norm(win);
    if (!w || w.length < songN.length - 2) return false;
    return nameSimilar(w, songN);
  };
  const headOf = s => String(s || '').trim().slice(0, songN.length);
  const tailOf = s => String(s || '').trim().slice(-songN.length);
  for (let i = 0; i < parts.length - 1; i++) {
    const left = parts[i];
    const right = parts[i + 1];
    if (!left || !right) continue;
    if (edgeHit(tailOf(left))) {                           // 歌名贴在左边末尾 → 右边开头是歌手
      const ma = right.match(new RegExp('^\\s*([^' + NO_SEP + ']{2,12})'));
      if (ma) out.push(cleanSinger(ma[1]));
    } else if (edgeHit(headOf(right))) {                   // 歌名贴在右边开头 → 左边末尾是歌手
      const mb = left.match(new RegExp('([^' + NO_SEP + ']{2,16})\\s*$'));
      if (mb) out.push(cleanSinger(mb[1]));
    }
  }

  return out.filter(Boolean);
}

/**
 * 两个名字是不是"同一个"（已 norm）。
 * ★为什么需要容错★ 观众打歌名经常多字少字，实测点「我好像在哪里见过你 薛之谦」
 * （多一个"里"），而 B 站标题都写《我好像在哪见过你》—— 用 `完全相等` 判断的话，
 * 909 万播放的正主会被判成"另一首歌"沉到底，反而把 1.9 万的搬运顶上第一位。
 *
 * 判据三条，缺一不可：
 *   ① 完全相等                     → 是
 *   ② 书名号内容是 token 的一部分   → 是（token 带了歌手名，书名号只括歌名）
 *   ③ 长度相差 ≤25% 且字符重叠 ≥80% → 是（容错一两个字的错别字）
 *
 * ★为什么不许"书名号包含 token"★ 反过来就出事：《勇气大爆发》包含「勇气」，
 * 但那是**另一首歌**，直接算命中会把《勇气大爆发》当成《勇气》的正主。
 */
function nameSimilar(b, tk) {
  if (!b || !tk) return false;
  if (b === tk) return true;
  if (tk.includes(b)) return true;
  const lo = Math.min(b.length, tk.length);
  const hi = Math.max(b.length, tk.length);
  if (lo < 2) return false;
  if ((hi - lo) / hi > 0.25) return false;   // 长度差太多，肯定不是同一首
  let hit = 0;
  const pool = tk.split('');
  for (const c of b) {
    const i = pool.indexOf(c);
    if (i >= 0) { hit++; pool.splice(i, 1); }
  }
  return hit / lo >= 0.8;
}

/**
 * 从一批搜索结果里投票选出这首歌的歌手。返回 { singer, top }：
 *   singer —— 可信歌手名；票数不足 2 或为空串
 *   top    —— 完整排行（面板/调试想看谁得了多少票时用）
 * ★keyword 可能带歌手名★（「孤勇者 陈奕迅」），但不知道哪半是歌名 —— 所以每个 token 都试一遍。
 * 拿歌手名当歌名去试不会误伤：书名号里写的是歌名（`陈奕迅《孤勇者》`），方向反的，匹配不上。
 *
 * ★必须滤掉"候选其实就是歌名"★ 实测点「我好像在哪里见过你 薛之谦」：
 * 标题 `【4K Hi-Res】我好像在哪见过你-薛之谦` 若按"歌名-歌手"套，方向反了就会把
 * **歌名本身**当成歌手，票数够了还被采信 → 日志打出「歌手投票 我好像在哪见过你」。
 * 用 nameSimilar 拦掉与当前歌名 token 相似的候选。
 */
function pickSinger(list, keyword, maxN) {
  const rows = Array.isArray(list) ? list.slice(0, maxN || 15) : [];
  const songs = String(keyword || '').split(/\s+/).filter(x => x.length >= 2);

  const tally = (bracketOnly) => {
    const votes = {};
    for (const song of songs) {
      const songN = norm(song);
      for (const v of rows) {
        for (const n of new Set(singerCandidates(v.name || v.title, song, { bracketOnly }))) {
          // ★只跳过"跟当前这个 token 长得一样"的候选★ 那说明 token 本身就是歌名被误当歌手。
          // ★不能跟"所有 token"比★ 反例：搜「我好像在哪里见过你 薛之谦」时，
          // 「薛之谦」这个**真歌手**跟另一个 token 完全相同 → 会被当成歌名一起滤掉，
          // 投票就永远是"不足"，接着 songFit 分不清歌名/歌手，把《彩券》当《我好像在哪见过你》抬上来。
          if (nameSimilar(norm(n), songN)) continue;
          votes[n] = (votes[n] || 0) + 1;
        }
      }
    }
    return Object.keys(votes).map(n => [n, votes[n]]).sort((a, b) => b[1] - a[1]);
  };

  // ★两轮投票★ 第一轮只认书名号（硬信号：UP 主自己把歌名括起来，歌手就贴在旁边）。
  // 票数够了就收工；不够才放开「歌手-歌名」这种靠分隔符猜的写法。
  // 为什么不全放开：拿「歌手」这个 token 当歌名去切分隔符，会从
  // `《我好像在哪见过你》薛之谦｜蒸汽波 Citypop 改编` 切出「蒸汽波」这种 genre 词来投票。
  let top = tally(true);
  if (!top[0] || top[0][1] < 2) {
    const all = tally(false);
    if (all[0] && all[0][1] > (top[0] ? top[0][1] : 0)) top = all;
  }
  const best = top[0];
  return { singer: best && best[1] >= 2 ? best[0] : '', top };
}

// 作品条目标题的痕迹：分隔符 / 空格 / 括号。见 containsSongName 里的说明。
const LOOKS_SONG = /[-–—_|｜/／()（）\[\]【】《》\s]/;

/**
 * 歌名在不在这一小段文字里（允许错 1~2 个字）。
 * ★为什么不能用 nameSimilar 直接比★ nameSimilar 是"两串整体像不像"，长串比短串会被
 * 长度差判死：`晴天mv2160p修复版` vs `晴天` → 差 82% → false。这里要的是"包含"语义。
 */
function textHasSong(s, songN) {
  const t = norm(s);
  if (!t || !songN) return false;
  if (t.includes(songN)) return true;
  // 滑动窗口：允许比歌名少 1~2 个字（漏字/错字），也允许等长
  for (let L = Math.max(2, songN.length - 2); L <= songN.length; L++) {
    for (let i = 0; i + L <= t.length; i++) {
      if (nameSimilar(t.slice(i, i + L), songN)) return true;
    }
  }
  return false;
}

/**
 * 标题正文里有没有出现这首歌的歌名（允许错一两个字）。
 * ★为什么单靠"标题含歌手"不够★ 那只能证明是同一位歌手的作品，证明不了是**这首歌**。
 * 实测点「我好像在哪里见过你 薛之谦」：
 *   `【4K60FPS无损】彩券-薛之谦`         ← 另一首歌（《彩券》），9.0万播放
 *   `【4K Hi-Res】我好像在哪见过你-薛之谦` ← 正主，1.9万播放
 * 两条都含「薛之谦」、都没书名号，只按歌手判就同档，然后按播放量把《彩券》顶到前面。
 */
function containsSongName(title, nameTokens) {
  const raw = stripTag(title);
  // ★先过「这标题像不像一个作品条目」这道闸★
  // 规范的歌名写法一定带分隔符/空格/括号：「歌名-歌手」「《歌名》」「歌名 歌手」。
  // 反例（实测踩到）：`小男孩在田野抓鱼，抓到肥美大鱼，开心到口水直流` —— 正文里
  // 确实有「大鱼」两个字，但这是句大白话，不是《大鱼》这首歌。
  // ★刻意不把「，。、」算作分隔符★ 那正是句子的断句符，放进来这道闸就白设了。
  if (!LOOKS_SONG.test(raw)) return false;
  if (!nameTokens || !nameTokens.length) return false;
  for (const tk of nameTokens) {
    if (tk && tk.length >= 2 && textHasSong(raw, tk)) return true;
  }
  return false;
}

/**
 * 判定这条结果跟关键词的关系。
 * 返回 { songIn, songOut }：
 *   songOut=1 → **不是这首歌**（有书名号，但书名号里一个都不等于歌名）→ 最该沉底
 *   songIn   → 0=判不出 1=只对上歌手（可能是别的歌） 2=确实对上了歌名（书名号命中或正文含歌名）
 * 两个都是 0 = 判不出来，交给后面的 matchRank + 播放量决定，不瞎猜。
 */
function songFit(title, keyword, singer) {
  const t = stripTag(title);
  const tokens = String(keyword || '').split(/\s+/).map(norm).filter(x => x.length >= 2);
  if (!tokens.length) return { songIn: 0, songOut: 0 };

  // 歌手名之外的 token 才可能是歌名（「孤勇者 陈奕迅」里，「陈奕迅」不该拿去比歌名）
  const nameTokens = tokens.filter(tk => !singer || !norm(singer).includes(tk));

  let songIn = 0;
  const bs = bracketNames(t).map(norm).filter(b => b.length >= 2);
  if (bs.length) {
    // ★必须用 nameSimilar 而不是 `完全相等`★ 观众打错一个字（「我好像在哪里见过你」
    // 多一个"里"）时，完整相等判定会把 909 万播放的正主判成"另一首歌"沉底，
    // 反而把 1.9 万的搬运顶到第一。实测踩到的。
    const hit = bs.some(b => tokens.some(tk => nameSimilar(b, tk)));
    // 书名号里明写着另一首歌的名字（《勇气大爆发》≠《勇气》）→ 到此为止，沉底
    // ★这里必须 return★ 否则后面 containsSongName 会因为标题含「勇气」两个字又把它浮上来
    if (!hit) return { songIn: 0, songOut: 1 };
    songIn = 2;
  }
  // 正文里直接出现了歌名（没书名号的标题靠这条）
  if (!songIn && containsSongName(t, nameTokens.length ? nameTokens : tokens)) songIn = 2;
  // 只对上歌手 → 弱信号：同一位歌手，但可能是别的歌
  if (!songIn && singer && norm(t).includes(norm(singer))) songIn = 1;
  return { songIn, songOut: 0 };
}

class BiliMusic {
  constructor(opts) {
    const o = opts || {};
    this.log = typeof o.log === 'function' ? o.log : () => {};
    this.cookie = o.cookie || '';       // 可选：带上能拿更高音质档，游客态也能用
    this.minSec = o.minSec || DEFAULT_MIN_SEC;
    this.maxSec = o.maxSec || DEFAULT_MAX_SEC;
    // 优先 UP 主（少爷 2026-11-30 要求）：这些 UP 主的投稿在"确实是这首歌"的前提下排最前。
    // 也支持每次 search() 用 opts.preferUps 临时覆盖（面板改完即时生效，不用重建实例）。
    this.preferUps = parsePreferUps(o.preferUps);
    this._wbi = null;
    this._wbiAt = 0;
  }

  /** 换优先 UP 主名单（面板改配置时调） */
  setPreferUps(v) {
    this.preferUps = parsePreferUps(v);
  }

  /**
   * 换 B 站 Cookie。
   * ★v5.4.x 修 bug★ 原来 server.js 构造本实例时读的是 `state.cfg.cookie`，
   * 而那个字段**从来没被赋过值**（Cookie 实际只走 type:'connect' → state.lastCookie，
   * 只给弹幕协议用）→ 这里永远是游客态，面板填了大会员 Cookie 也拿不到无损档。
   * 现在连接直播间时由 connectRoom 把完整 Cookie 同步进来。
   */
  setCookie(v) {
    this.cookie = String(v || '');
  }

  async _fetch(url, opts = {}) {
    const headers = Object.assign({
      'User-Agent': UA,
      Referer: 'https://www.bilibili.com/',
    }, opts.headers || {});
    if (this.cookie && !opts.noCookie) headers.Cookie = this.cookie;
    const resp = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(opts.timeout || API_TIMEOUT_MS),
      redirect: 'follow',
    });
    return resp;
  }

  async _json(url, opts) {
    const r = await this._fetch(url, opts);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const txt = await r.text();
    try {
      return JSON.parse(txt);
    } catch (e) {
      throw new Error('返回非 JSON（' + txt.slice(0, 60).replace(/\s+/g, ' ') + '）');
    }
  }

  /** 拿 WBI 密钥（游客态 code=-101 但 wbi_img 照给），缓存 30 分钟 */
  async _getWbi() {
    if (this._wbi && Date.now() - this._wbiAt < 30 * 60 * 1000) return this._wbi;
    const j = await this._json('https://api.bilibili.com/x/web-interface/nav');
    if (!j.data || !j.data.wbi_img) throw new Error('拿不到 wbi_img（B 站接口可能改版了）');
    const pick = u => u.slice(u.lastIndexOf('/') + 1, u.lastIndexOf('.'));
    this._wbi = { img: pick(j.data.wbi_img.img_url), sub: pick(j.data.wbi_img.sub_url) };
    this._wbiAt = Date.now();
    return this._wbi;
  }

  async _wbiSign(params) {
    const k = await this._getWbi();
    const orig = k.img + k.sub;
    const mixinKey = MIXIN_TAB.map(i => orig[i]).join('').slice(0, 32);
    const p = Object.assign({}, params, { wts: Math.floor(Date.now() / 1000) });
    const query = Object.keys(p).sort()
      // ★顺序不能反★ 先滤 !'()*，再 urlencode。反了 w_rid 就永远对不上
      .map(key => `${encodeURIComponent(key)}=${encodeURIComponent(String(p[key]).replace(/[!'()*]/g, ''))}`)
      .join('&');
    return query + '&w_rid=' + md5(query + mixinKey);
  }

  /** 搜一轮，返回映射后的原始结果（不筛选、不排序）。失败抛错，由 search 统一兜住 */
  async _searchRaw(keyword) {
    const qs = await this._wbiSign({ search_type: 'video', keyword, page: 1, page_size: 30 });
    const url = 'https://api.bilibili.com/x/web-interface/wbi/search/type?' + qs;
    let j = await this._json(url);
    if (j.code !== 0) {
      // -412/-352 是风控，-1200 是被降级过滤
      throw new Error(`搜索返回 code=${j.code} ${j.message || ''}`.trim());
    }
    let raw = (j.data && j.data.result) || [];
    // ★v6.2.x 修 bug：带失效 Cookie 时 B站 会回 code=0（不是错误码！）但 data 只有 v_voucher
    // （人机验证凭证）、没有 result → 这里会静默拿到空数组，面板就显示"没搜到"。
    // 实测本地日志：12/13 Cookie 有效时「我好像在哪见过你」31 条/766ms，12/20 Cookie 失效后
    // 同词 0 条/111ms，且「连接Cookie字段」完全一样；同时弹幕连接报 cookie_invalid。
    // 搜索本身不需要登录（游客态实测正常 30 条），所以这里清掉 Cookie 再试一次。
    if (!raw.length && j.data && j.data.v_voucher && this.cookie) {
      this.log('[bili] 搜索被风控（code=0 但只有 v_voucher），改用游客态重试「' + keyword + '」');
      j = await this._json(url, { noCookie: true });
      if (j.code !== 0) throw new Error(`搜索返回 code=${j.code} ${j.message || ''}`.trim());
      raw = (j.data && j.data.result) || [];
      if (!raw.length) this.log('[bili] 游客态重试仍为空「' + keyword + '」');
    }
    return raw.map(it => {
      const sec = durToSec(it.duration);
      return {
        source: 'bili',
        bvid: it.bvid,
        name: stripTag(it.title),
        singer: it.author || '',
        duration: sec,
        durationText: it.duration || '',
        play: it.play || 0,
        pubdate: it.pubdate || 0,
        // 让上层能当成"歌名/歌手"用（缓存 key、面板展示都靠这两个）
        artist: it.author || '',
      };
    });
  }

  /** 搜视频。返回统一格式（跟 LxHost 的搜索结果字段对齐，方便上层混用） */
  async search(keyword, opts = {}) {
    const kw = String(keyword || '').trim();
    if (!kw) return { ok: false, reason: '关键词为空', list: [] };
    const minSec = opts.minSec != null ? opts.minSec : this.minSec;
    const maxSec = opts.maxSec != null ? opts.maxSec : this.maxSec;
    const ups = parsePreferUps(opts.preferUps != null ? opts.preferUps : this.preferUps);
    const t0 = Date.now();

    // ★双路并发搜索（v5.4.x，少爷 2026-11-30 要求优先高音质 UP 主）★
    // 主路：正常搜「歌名 歌手」。副路：每个优先 UP 主再搜一次「歌名 歌手 <UP名>」。
    //   为什么非要副路：B 站全站搜索前 30 条里经常压根没有他（实测点《我好像在哪里见过你》，
    //   前 8 条一条都不是他的），只在结果里加权等于永远不生效。把 UP 名拼进关键词后
    //   命中率就上来了（实测「晴天 JLRS-LeoFM」30 条里 11 条是他的）。
    // ★必须并发★ 两路一起发，总耗时≈最慢那路；串行就变成点一首歌等两遍。
    // ★副路失败绝不能拖垮点歌★ 一律 catch 成空数组，主路照常能用。
    const extraP = ups.map(u => this._searchRaw(kw + ' ' + u.replace(/\*/g, ''))
      // ★精确/通配判定，不用 includes★ 填 JLRS-LeoFM 时「JLRS-jayfm」不算自家；
      // 填 JLRS* 时才算（少爷 2026-11-30 选的通配方案）。
      .then(list => list.filter(v => upMatch(v.singer, u)))
      .catch(e => {
        this.log('[bili] 优先UP「' + u + '」这路失败，已忽略: ' + e.message);
        return [];
      }));

    let all;
    try {
      all = await this._searchRaw(kw);
    } catch (e) {
      return { ok: false, reason: '搜索失败: ' + e.message, list: [] };
    }

    // 合并去重（按 bvid，主路已有的不重复加）
    let extraHits = 0;
    if (extraP.length) {
      const seen = new Set(all.map(v => v.bvid).filter(Boolean));
      for (const arr of await Promise.all(extraP)) {
        for (const v of arr) {
          if (!v.bvid || seen.has(v.bvid)) continue;
          seen.add(v.bvid);
          all.push(v);
          extraHits++;
        }
      }
    }

    // 时长筛选：必须先做，B 站结果里切片和长合集混在一起
    const inRange = all.filter(v => v.duration >= minSec && v.duration <= maxSec);
    const notBad = inRange.filter(v => !TITLE_BAD.test(v.name));

    // 歌名匹配：标题里至少要沾上关键词的某个词，避免搜"孤勇者 陈奕迅"点上别的
    const matched = notBad.filter(v => titleMatches(v.name, kw));

    const base = matched.length ? matched : notBad.length ? notBad : inRange;

    // ★v5.4 歌手投票（零额外请求）★ 从这批结果自己的标题里投票，票数不够就返回空串，
    // 后面 songFit 自动降级成只靠书名号判定，不会瞎猜歌手。
    const singerPick = pickSinger(base, kw, 15);

    const list = base
      .map(v => {
        const fit = songFit(v.name, kw, singerPick.singer);
        const badPick = isBadPick(v.name, kw);
        return {
          ...v,
          matchRank: matchRank(v.name, kw),
          badPick,
          songIn: fit.songIn,
          songOut: fit.songOut,
          // 沉底等级：0=干净候选 1=非原曲(伴奏/鼓谱/翻唱) 2=明显不是这首歌(原神攻略/另一首同名) 3=两者都占
          sink: (fit.songOut ? 2 : 0) + (badPick ? 1 : 0),
          upRank: isPreferUp(v.singer, ups) ? 1 : 0,   // 是不是"优先 UP 主"发的
          quality: '',   // 取流时才知道真实档位
        };
      })
      // ★五层排序（v5.4.x）★
      //   ① 沉底等级：**「不是这首歌」比「是这首歌的翻唱」更该沉**
      //      实测「勇气」：`【原神】勇气戴于心上/隐藏成就…`(262万) 和 `《勇气大爆发》`(112万)
      //      压根不是这首歌，却和 `梁静茹《勇气》`(500万) 一样 matchRank=2 → 靠播放量挤上第 2、第 4。
      //      女声版翻唱至少还是这首歌，能听；原神攻略念出来是灾难。所以 songOut 权重(2) > badPick(1)。
      //   ② 确定是这首歌的（书名号对得上 / 标题含歌手）上浮
      //   ③ 优先 UP 主上浮 —— ★必须排在 ② 之后★ 点《孤勇者》时他的《孤独患者》
      //      只对上歌手（songIn=1），不能被"是他发的"顶到"确实是《孤勇者》"的前面去
      //   ④ 关键词覆盖更全的靠前
      //   ⑤ 最后才比播放量 —— 前四层都一样时才用播放量决胜
      .sort((a, b) =>
        a.sink - b.sink
        || b.songIn - a.songIn
        || b.upRank - a.upRank
        || b.matchRank - a.matchRank
        || (b.play || 0) - (a.play || 0));

    const top = list[0];
    const fmtPlay = n => (n >= 10000 ? (n / 10000).toFixed(1) + '万' : String(n || 0));
    this.log('[bili] 搜索「' + kw + '」原始 ' + all.length + ' 条'
      + (ups.length ? '（含优先UP主 ' + ups.join('/') + ' 补充 ' + extraHits + ' 条）' : '')
      + ' → 时长内 ' + inRange.length + ' → 剔合集 ' + notBad.length + ' → 歌名匹配 ' + matched.length
      + '，' + (Date.now() - t0) + 'ms'
      + (singerPick.singer ? '｜歌手投票 ' + singerPick.singer : '｜歌手投票不足，仅靠书名号')
      + (top ? '｜首条 ' + fmtPlay(top.play) + ' 播放'
        + (top.upRank ? '(优先UP:' + top.singer + ')' : '')
        + (top.badPick ? '(非原曲)' : '') + (top.songOut ? '(疑似不是这首歌)' : '') : ''));

    return {
      ok: list.length > 0,
      reason: list.length ? '' : '没搜到合适时长的结果（已在 ' + minSec + '~' + maxSec + ' 秒内筛选）',
      list,
      stats: { total: all.length, inRange: inRange.length, matched: matched.length, extraHits },
      ms: Date.now() - t0,
    };
  }

  async _getCid(bvid) {
    const j = await this._json('https://api.bilibili.com/x/player/pagelist?bvid=' + encodeURIComponent(bvid));
    if (j.code !== 0 || !j.data || !j.data.length) {
      throw new Error('查分P失败 code=' + j.code + ' ' + (j.message || ''));
    }
    return { cid: j.data[0].cid, pages: j.data.length };
  }

  /**
   * 取音频流地址。r 需要 { bvid, cid? }
   * 返回 { ok, url, quality, codecs, ms } —— url 带时效，**取到就立刻下，不许缓存**
   */
  async getUrl(r, opts = {}) {
    if (!r || !r.bvid) return { ok: false, reason: '缺少 bvid' };
    const t0 = Date.now();
    let cid = r.cid;
    try {
      if (!cid) {
        const info = await this._getCid(r.bvid);
        cid = info.cid;
        r.cid = cid;   // 回填，同一条结果再取就不用再查
      }
      // ★fnval 位标志★ 16=DASH 是必须的。再把位标志放宽到 4048（含 4K/HDR/杜比/8K 等位），
      // 带大会员 Cookie 时才会在返回里多出 `dash.flac` 段。
      // 实测【游客态】4048 和 16 返回完全一样（都只有 64K/132K/192K 三档），
      // 所以放宽对游客零影响；但不放宽的话，就算 Cookie 接进来了也永远拿不到无损。
      // ★4048 拿不到可用音频时退回 16 再试★ 老视频/番剧对位标志敏感，不能只赌一轮。
      const fetchPlay = (fnval) => this._json(
        `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(r.bvid)}`
        + `&cid=${cid}&fnval=${fnval}&fourk=1&fnver=0`);
      const usable = x => !!x && x.code === 0 && !!x.data
        && !!((x.data.dash && (x.data.dash.audio || x.data.dash.flac))
          || (x.data.durl && x.data.durl.length));
      let j = await fetchPlay(4048);
      if (!usable(j)) {
        const j16 = await fetchPlay(16);
        if (usable(j16) || j.code !== 0) j = j16;
      }
      if (j.code !== 0) {
        const hint = j.code === -404 ? '（视频不存在/已删除）'
          : j.code === -403 ? '（地区限制）'
            : j.code === 87008 ? '（需要登录，账号 Cookie 缺失或失效）' : '';
        return { ok: false, reason: `playurl code=${j.code} ${j.message || ''}${hint}` };
      }
      const data = j.data || {};
      const dash = data.dash;

      // ★优先 Hi-Res 无损（30251 / FLAC）★ 只有带大会员 Cookie 才给。
      // miniaudio 和 PyAV 都能解 flac，所以能拿到就用。
      // ★刻意跳过杜比（dash.dolby.audio）★ 那是 EC-3/AC-3 编码，miniaudio **不支持**，
      // 选了会直接没声音（跟 v5.0 那次 WASAPI 格式不匹配的静默失败同一类坑）。
      // 宁可用 192K AAC，也不要一个解不开的"更高级"档位。
      const flac = dash && dash.flac && dash.flac.audio;
      const flacUrl = flac && (flac.baseUrl || flac.base_url);
      if (flacUrl) {
        return {
          ok: true,
          url: flacUrl,
          backup: (flac.backupUrl || flac.backup_url || [])[0] || null,
          backups: (flac.backupUrl || flac.backup_url || []).slice(0, 3),
          quality: 'Hi-Res无损',
          qn: flac.id || 30251,
          codecs: flac.codecs || 'fLaC',
          lossless: true,
          ms: Date.now() - t0,
        };
      }

      if (!dash || !dash.audio || !dash.audio.length) {
        // 老视频/番剧只有 durl
        const durl = data.durl || [];
        if (durl.length) {
          return { ok: true, url: durl[0].url, quality: 'durl', codecs: 'unknown', lossless: false, ms: Date.now() - t0 };
        }
        return { ok: false, reason: '没有可用的音频流' };
      }
      // 从高到低挑实际能拿到的最高档。游客态多半给 30280(192K)，
      // 有些视频只给 30232(132K)；FLAC 要大会员（上面已经单独判过）
      const sorted = dash.audio.slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
      const best = sorted[0];
      const base = best.baseUrl || best.base_url;
      if (!base) return { ok: false, reason: '音频流地址为空' };
      return {
        ok: true,
        url: base,
        backup: (best.backupUrl || best.backup_url || [])[0] || null,
        // ★全部备用节点★ B 站会给 1~3 个不同 CDN 的地址，单节点偶发连接超时（实测 10 秒才报错），
        // 多拿几个能让下载层快速切换，而不是眼睁睁等超时
        backups: (best.backupUrl || best.backup_url || []).slice(0, 3),
        quality: QN_NAME[best.id] || ('id' + best.id),
        qn: best.id,
        codecs: best.codecs || '',
        lossless: false,
        ms: Date.now() - t0,
      };
    } catch (e) {
      return { ok: false, reason: '取流异常: ' + e.message };
    }
  }

  /** 给下载层用：B 站 CDN 必须带 Referer，否则 403 */
  downloadHeaders() {
    const h = { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' };
    if (this.cookie) h.Cookie = this.cookie;
    return h;
  }
}

module.exports = {
  BiliMusic, durToSec, stripTag, titleMatches, norm, QN_NAME,
  isBadPick, matchRank, BAD_PICK_WORDS, BAD_PICK_GROUPS,
  // v5.4 排序增强：书名号判定 + 歌手投票
  bracketNames, cleanSinger, singerCandidates, pickSinger, songFit, nameSimilar,
  // v5.4.x 优先 UP 主
  parsePreferUps, upMatch, isPreferUp,
};
