// B站语音弹幕姬 — 主服务
// 职责：HTTP 提供控制面板 + WebSocket 推送音频 + 弹幕协议 + 过滤/限频 + Edge TTS 合成队列
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const QRCode = require('qrcode');
const { BiliDanmaku, resolveRoom, getDanmuInfo, encodePacket, fetchRoomStats } = require('./lib/bilibili');
const edge = require('./lib/edge-tts');
const azure = require('./lib/azure-tts');
const sapi = require('./lib/sapi');
const { MusicService } = require('./lib/music-service');
const { createMusicCommand } = require('./lib/music-command');
// 在线音源（v5.2）：搜索层 → 音源脚本宿主 → 下载校验缓存
const { search: onlineSearch } = require('./lib/music-search');
const { LxHost } = require('./lib/lx-host');
const { OnlineMusic } = require('./lib/online-music');
// B 站视频音源（v5.2+）：兜底源。不走洛雪脚本，脚本全废时它照样能用
const { BiliMusic } = require('./lib/bili-music');
const { PANEL_OP_TYPES, wsIsLocal, isLocalAddress, panelOpAllowed: panelOpAllowedByPwd } = require('./lib/panel-auth');

const PORT = process.env.PORT || 3000;
const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';

// ---------------- B站扫码登录 ----------------
let buvidCookie = '';
let qrCookieJar = '';   // 生成接口的 Set-Cookie 需回传轮询（保持会话完整）

async function ensureBuvid() {
  if (buvidCookie) return buvidCookie;
  try {
    const r = await fetch('https://api.bilibili.com/x/frontend/finger/spi', { headers: { 'User-Agent': BILI_UA } });
    const j = await r.json();
    if (j.code === 0 && j.data) buvidCookie = `buvid3=${j.data.b_3}; buvid4=${j.data.b_4}`;
  } catch (e) { /* 忽略 */ }
  return buvidCookie;
}

// 合并 cookie（Set-Cookie 追加/覆盖）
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

async function biliQrcodeGenerate() {
  const buvid = await ensureBuvid();
  const headers = {
    'User-Agent': BILI_UA,
    'Referer': 'https://www.bilibili.com/',
    'Origin': 'https://www.bilibili.com',
    'Accept': 'application/json, text/plain, */*',
  };
  if (buvid) headers['Cookie'] = buvid;
  const res = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', { headers });
  // 保存 Set-Cookie 到会话
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  if (setCookies.length) qrCookieJar = mergeCookies(qrCookieJar || buvid, setCookies);
  const j = await res.json();
  if (j.code !== 0 || !j.data) throw new Error('获取二维码失败: ' + (j.message || j.code));
  return { url: j.data.url, key: j.data.qrcode_key };
}

async function biliQrcodePoll(key) {
  await ensureBuvid();
  const headers = {
    'User-Agent': BILI_UA,
    'Referer': 'https://www.bilibili.com/',
    'Origin': 'https://www.bilibili.com',
    'Accept': 'application/json, text/plain, */*',
  };
  if (qrCookieJar) headers['Cookie'] = qrCookieJar;
  const res = await fetch(`https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${key}&source=main-fe-header`, { headers });
  const j = await res.json();
  // ★v5.6 安全 A5★ 原来 log 整个响应体：data.url 里可能嵌着登录 Cookie（下面"方式1/方式2"的
  // 注释本身就写了这点）→ 凭证进 diagnose.log，再被导出就泄漏。只记状态码足够排查了。
  const pollStatus = (j.data && typeof j.data.code === 'number') ? j.data.code : j.code;
  log('扫码poll: 状态码 ' + pollStatus);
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
        const r2 = await fetch(j.data.url, {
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
      } catch (e) { log('crossDomain获取cookie失败:', e.message); }
    }
    qrCookieJar = '';
    return { code: 0, cookie: parts.join('; '), got: parts.length };
  }
  return { code: status, message: (j.data && j.data.message) || j.message || '扫码状态' };
}

// ---------------- 设置（前端可改） ----------------
const state = {
  cfg: {
    readDanmaku: true,    // 朗读弹幕
    readEnter: true,      // 朗读进场
    onlyGuardEnter: false,// 只念大航海进房
    readUsername: true,   // 读用户名（xx说：）
    readGift: false,      // 朗读礼物
    readSC: false,        // 朗读醒目留言
    readGuard: true,      // 朗读大航海
    priorityGift: true,   // 打赏插队：礼物/SC/大航海插到普通弹幕前优先念（付费互动不被刷屏淹没；默认开）
    tailWord: '喵',        // 自定义尾词：弹幕朗读末尾自动追加（例："你好"→"你好喵"），默认"喵"
    giftThreshold: 0.1,   // 礼物金额阈值(元)
    scThreshold: 0,       // SC金额阈值(元)
    blockWords: [],          // 屏蔽词列表（数组，每项独立匹配——"广告"和"芜湖"是两个词分别屏蔽）
    voice: '晓晓(女·普通话)',
    // 分事件音色（可选）：'' = 跟随上面 voice；设置后该类事件用专属音色（仅晓晓引擎生效，SAPI 无音色概念）
    voiceDanmaku: '',     // 弹幕音色
    voiceEnter: '',       // 进场/关注音色
    voiceGift: '',        // 礼物音色
    voiceSC: '',          // 醒目留言音色
    voiceGuard: '',       // 大航海音色
    rate: 0,              // 语速 ±50%
    pitch: 0,             // 音调 ±50Hz
    engine: 'edge',       // 朗读引擎：edge=微软晓晓(免费无限)，azure=Azure官方(音色48+含方言)，sapi=系统内置(离线兜底)
    azureRegion: 'eastasia',  // Azure 区域（Key 不落盘，见 SENSITIVE_FIELDS；Key 由前端 localStorage 下发）
    azureRateLimit: 20,       // Azure F0 免费层限流：官方 20 次/60 秒。超了自动降级 Edge（不丢弹幕）
    azureHighValueOnly: false, // Azure 额度分级（v4.1）：true = 只有礼物/SC/上舰走 Azure，普通弹幕走 Edge（省额度），false = 全部走 Azure
    dedupWindowMs: 30000, // 防刷屏窗口（毫秒，0=不防刷屏；默认 30 秒——同一用户 N 秒内重复弹幕只读一次）
    queueCapacity: 5,     // 合成队列容量（满后新弹幕挤掉最旧的，默认 5）
    maxTextLength: 30,    // 弹幕最长字数（与前端默认一致；B站直播弹幕上限30字）
    enterNameMax: 20,     // 进场昵称可听长度（1-20，B站昵称上限20字；V2协议实测给完整昵称，默认 20）
    volume: 50,           // 播报音量 0-100（默认 50）
    filterEmptyDanmaku: true,   // 过滤空弹幕（纯空白跳过）
    filterEmojiDanmaku: false,  // 过滤只有表情的弹幕（[大哭] 或 emoji 占满）
    readFollowOnly: false,      // 仅朗读粉丝牌/房管（开关开启：没戴本直播间粉丝牌又不是房管的弹幕跳过。舰长上舰必有牌自动包含。默认关）
    readFollowing: false,       // 仅朗读关注（开关开启：先确认发弹幕者关注了你才念。判定=粉丝列表快照+关注事件叠加，有延迟。默认关）
    firstRunDone: false,        // 首次启动自检是否已完成（前端首开自动体检后 POST 置 true 写回 config.json）
    danmakuMode: 'list',        // 弹幕小窗显示模式：list=列表（底部堆叠）/ fly=飘屏（横向滚动）——通过 cfg 广播同步给透明窗/OBS
    danmakuFontSize: 32,        // 弹幕小窗字号 px（12-96）——同步透明窗/OBS
    danmakuColor: '#ffffff',    // 弹幕文字颜色（固定色；danmakuRandomColor 开时忽略）
    danmakuRandomColor: false,  // 随机颜色弹幕：每条弹幕随机一个颜色（覆盖固定色）
    danmakuFont: 'Microsoft YaHei',  // 弹幕字体（宋体/黑体/微软雅黑等系统字体）
    // ---- 点歌机（P1）----
    musicEnabled: false,       // 音乐播放总开关（关掉时音乐进程不接收 PLAY，也不压弹幕音量）
    musicVolume: 80,           // 音乐主音量 0-100
    musicDuckLevel: 4,         // 【已弃用 v5.0】闪避等级改由 lib/music-service.js 的 DEFAULT_DUCK(4) 固定，本字段仅存档兼容
    musicUserCooldown: 120,    // 同一观众两次点歌间隔（秒）
    musicUserMax: 1,           // 同一观众同时最多排几首（★含正在播的那首★；可设 1-10）
    musicQueueMax: 20,         // 点歌队列总容量（少爷 2026-11-13 定：总池子上限 20 首）
    musicTrackCooldown: 0,     // 同一首歌重复点冷却（分钟，0=不限制）
    musicBlockTitles: [],      // 歌曲黑名单（关键词）
    musicBlockArtists: [],     // 歌手黑名单
    musicReadDanmaku: true,    // 【已弃用 v5.0】旧的「点歌结果语音播报」总开关，拆成下面两个细分开关
    musicTtsOk: true,          // 提示音·成功类（点歌成功 / 切歌 / 暂停 / 音量…）
    musicTtsFail: true,        // 提示音·失败类（没找到 / 冷却中 / 队列满 / 没权限…）
    musicAllowSameSong: false, // 允许相同歌曲（含正在放的那首也能再点），默认关
    // ---- 点歌来源：本地 / 在线 分开（v5.3，少爷 2026-11-27 要求）----
    // 观众弹幕点歌先搜哪儿：
    //   开（默认）= 先搜本地歌库，本地没命中再走在线回落（跟改造前完全一致）
    //   关        = 跳过本地，直接走在线
    // ★默认开是有意的★ 升级不能悄悄改变老行为；而且本地命中是同步的、零延迟零流量，
    // 关掉等于把本来一秒都不用等的歌也拖去联网。
    // 只影响「观众弹幕点歌」的搜索路径，不影响面板上手动搜/点本地歌库（那是主播自己操作）。
    musicLocalEnabled: true,
    // ---- 在线音源（v5.2，少爷 2026-11-15 定）----
    // ★默认关★ 在线音源要联网、要跑第三方脚本，还涉及版权，不能偷偷帮少爷打开。
    // 面板上勾开才启动（重启生效）。
    musicOnlineEnabled: false,
    musicOnlineQuality: '320k',   // 直播用 320k 足够；flac 省不了事还占带宽
    // v5.4：3 → 5。洛雪暂存后 B 站是唯一源，没有兜底了，多试两条换成功率。
    // 注意 dmOnlineFallback 里还有一道 `Math.max(5, tries)` 兜底 —— 老用户 config.json
    // 里存着 3，光改这里的默认值对他们不生效，两处都要改。
    musicOnlineMaxTries: 5,
    // B 站兜底源（v5.2+）：搜B站视频的音频轨当音源。
    // 时长筛选是刚需 —— B 站结果从 15 秒切片到整场直播录像都有，
    // 不筛就容易点到切片。默认 100~480 秒（1分40秒 ~ 8分钟）。
    musicBiliEnabled: true,       // 跟随 musicOnlineEnabled；单独关可以只留常规源
    musicBiliMinSec: 100,
    musicBiliMaxSec: 480,
    // 优先 UP 主（v5.4.x，少爷 2026-11-30 定）：这些 UP 主的投稿在「确实是这首歌」的前提下排最前。
    // JLRS-LeoFM 是专门发高音质音乐视频的号（470 万粉，专业录音棚试听/同期录音），
    // 音频几乎都稳定在 192K 档，源母带质量比一般搬运好。
    // 填法：多个用逗号/空格隔开，最多 5 个（每个都要多发一次搜索请求）。留空 = 关闭优先。
    // ★支持星号通配★ 少爷 2026-11-30 选的：填 `JLRS*` 会把整个矩阵号都算自家
    // （LeoFM / jayfm / 日落fm …）。只填 `JLRS-LeoFM` 就只认他一个，别的同前缀号不算。
    musicPreferUps: 'JLRS*',
    // 观众弹幕点歌：本地歌库没命中时自动去在线音源找（v5.2+，少爷 2026-11-24 要求）。
    // 依赖 musicOnlineEnabled —— 在线总开关不开，这个开也没用。
    // 默认开：少爷要的就是"弹幕能点到冷门歌"。嫌观众乱点就面板关掉，行为退回"没找到"。
    musicDmOnlineFallback: true,
    // 点歌权限（v5.0）：默认三个全勾 —— 保持"所有人都能点歌"的原状，想收紧自己取消
    musicPermAdd: { admin: true, fan: true, guest: true },
    // ---- 点歌机操作权限矩阵（v4.4，少爷 2026-11-13 定）----
    // 切歌 / 暂停 / 清空队列 各三个身份勾选：admin=房管或主播、fan=关注了主播的粉丝、guest=其他人
    // 默认只勾房管（最安全），面板上勾上谁谁才有权限
    musicPermSkip: { admin: true, fan: false, guest: false },
    musicPermPause: { admin: true, fan: false, guest: false },
    musicPermClear: { admin: true, fan: false, guest: false },
    // 音量口令单独一组（v4.4）：观众喊「大声点/小声点」改的是音乐音量，每次 ±10%
    musicPermVolume: { admin: true, fan: false, guest: false },
    // 面板操作口令：本机(127.0.0.1)访问免口令；局域网/其他设备做写操作必须带对口令。
    // 空 = 远端一律禁止操作（安全默认，绝不默认放行）
    musicOpPassword: '',
  },
  // ★P2-2 已删死字段 state.client★ 原来这里有个 `client: null`，只在设值和清理处出现，
  // 真正的消息发送走的是 wss.clients 遍历，从没有任何地方读取它 —— 纯占位，删掉不影响行为。
  browserGone: false, // 浏览器页面是否已关闭（关闭期间静默播报）
  danmaku: null,      // B站弹幕连接
  synthQueue: [],     // 合成队列
  synthesizing: false,
  pumpTimer: null,    // 节流等待定时器（v4.2：只保留一个，避免每个事件都堆一个 setTimeout）
  lastSynthEnd: 0,    // 上次晓晓合成完成时间戳（连发时最小间隔节流，防 v2 端点 429）
  enterBuffer: [],    // 进场合并缓冲
  enterTimer: null,
  giftBuffer: new Map(), // 礼物连击合并缓冲 key=uid|giftName → {uname,giftName,num,total,timer}（3秒窗口防连击刷屏）
  lastCookie: '',     // 暂存登录 Cookie（仅 DM_DEBUG 调试接口用）
  myUid: 0,           // 主播自身 uid（从连接 Cookie 的 DedeUserID 提取，"仅朗读关注"粉丝列表查询用）
  fanCache: { ids: null, ts: 0 },  // 粉丝列表快照 ids=Set(uid)（"仅朗读关注"用，120s TTL 惰性刷新）
  fanRecent: new Map(),            // 关注事件叠加 uid→ts（兜底"刚关注还没进下一轮快照"的窗口，刷新成功即清空）
  roomStatsTimer: null, // 房间元数据 30 秒刷新定时器
  // ★链路健康度统计（v3.10）★ 解决"连上了但一条弹幕都没有，到底是不对劲还是房间没人说话"
  // 在任何过滤之前计数 —— 这是"通道确实收到东西"的唯一硬证据
  dmStats: { danmaku: 0, total: 0, lastTs: 0, lastType: '' },
  dmStatsTimer: null, // 健康度 5 秒推送定时器
  dmStatsSince: 0,    // 本次连接起始时间（算"已监听 N 分钟"）
  likeCounter: 0,     // 本场新增点赞计数（ws LIKE_INFO_V3_CLICK 累计）
  sessionId: 0,       // 会话代数：每次 stopAll/换房间 +1，异步放行（仅朗读关注）落地前比对，防旧会话事件在新会话出声
  connectSeq: 0,      // connectRoom 调用代次（v5.6 C4）：每次调用 +1；每个 await 落地后比对，被取代的那次自己收摊退出
};

// ---------------- 运行数据目录 ----------------
// 所有运行时数据统一收进 save/（tmp 临时音频 + config.json 配置 + events.log 事件日志）——分享/卸载时整体排除
// ★DM_SAVE_DIR 环境变量可覆盖（v4.4）★ 自动化测试用它把配置/日志写到临时目录。
// 踩过的坑：一开始只改了下面那处 SAVE_DIR，却漏了这个文件里还有个**独立的** CONFIG_PATH
// 也硬编码成 __dirname/save/config.json —— 结果测试照样把 volume=0 的静音配置写进用户真实配置。
// 现在 CONFIG_PATH 一律从 SAVE_DIR 派生，只有这一个真相来源。
const SAVE_DIR = process.env.DM_SAVE_DIR
  ? path.resolve(process.env.DM_SAVE_DIR)
  : path.join(__dirname, 'save');
if (process.env.DM_SAVE_DIR) {
  console.log('[config] DM_SAVE_DIR 生效，运行数据目录 =', SAVE_DIR);
}

// ---------------- 配置文件持久化（不存敏感字段，分享排除此文件 → 朋友用默认） ----------------
const CONFIG_PATH = path.join(SAVE_DIR, 'config.json');
// azureKey 同 cookie 一样属隐私凭据：不写 config.json，由前端 localStorage 持有并通过 cfg 消息下发
const SENSITIVE_FIELDS = ['blockWords', 'cookie', 'roomId', 'azureKey', 'musicOpPassword']; // 不写入 config.json（用户隐私，分享隔离）

// ★广播黑名单跟落盘黑名单不是一个概念，别混★
// 落盘黑名单的目的是"分享隔离"（blockWords 也不能落盘）；广播黑名单只针对真凭证。
// blockWords / roomId 面板要靠 cfg 广播回填（applyCfg 里读 cfg.blockWords 渲染屏蔽词），
// 一起砍会直接把屏蔽词列表清空 —— 所以只剔真凭证。
const NO_BROADCAST_FIELDS = ['cookie', 'azureKey', 'musicOpPassword'];

/**
 * 广播给客户端的 cfg 副本：剔掉凭证字段。
 * 口令/密钥/登录态一律不出服务端边界 —— 之前三处直接发 state.cfg 全文，
 * 等于把面板口令、B 站 cookie、Azure Key 明文推给每一个连上来的设备（含局域网其它机器）。
 * 这三个字段前端本来就只认本机 localStorage（applyCfg 不回写它们），剔掉不影响任何回显。
 */
function broadcastCfg() {
  const out = Object.assign({}, state.cfg);
  for (const k of NO_BROADCAST_FIELDS) delete out[k];
  return out;
}
/**
 * ★v5.6 防崩溃 B4★ 配置数值清洗（唯一入口）。
 *
 * 为什么抽出来：这套兜底原来**只写在收 WS config 的分支里**，而 config.json 是启动时
 * 由 loadConfig() 直接灌进 state.cfg 的 —— 数值完全没校验。
 * 最典型的炸法：queueCapacity 写成 0 → pumpSynth 里
 *   `while (state.synthQueue.length >= state.cfg.queueCapacity)` 在空数组上恒真
 *   → 死循环 → 第一条弹幕就把整个进程冻死（CPU 100%、面板无响应、日志停在最后一行）。
 * 而且是**启动即冻**，根本看不出是配置的锅；手改过 config.json、断电写坏、旧版本残留都可能撞上。
 *
 * 规矩：loadConfig() 之后、收 config 之后，都必须过这一个函数。别再各写一份 —— 两份必然漂移，
 * 到时候又会出现"面板改了有效、改配置文件无效"这种谁也说不清的毛病。
 */
function sanitizeConfig() {
  // 防刷屏窗口兜底：非法值恢复默认 0（不防刷屏）
  const dw = state.cfg.dedupWindowMs;
  if (typeof dw !== 'number' || isNaN(dw) || dw < 0 || dw > 999000) state.cfg.dedupWindowMs = 0;
  // 音量兜底：非法值恢复 50
  const v = state.cfg.volume;
  if (typeof v !== 'number' || isNaN(v) || v < 0 || v > 100) state.cfg.volume = 50;
  // 屏蔽词兜底：非数组恢复 []（空列表=不屏蔽）
  if (!Array.isArray(state.cfg.blockWords)) state.cfg.blockWords = [];
  // 尾词兜底：非字符串/超长恢复 '喵'
  if (typeof state.cfg.tailWord !== 'string' || state.cfg.tailWord.length > 10) state.cfg.tailWord = '喵';
  // 弹幕小窗模式兜底：非 list/fly 恢复 list
  if (state.cfg.danmakuMode !== 'list' && state.cfg.danmakuMode !== 'fly') state.cfg.danmakuMode = 'list';
  // 弹幕小窗外观兜底
  const dfs = state.cfg.danmakuFontSize;
  if (typeof dfs !== 'number' || isNaN(dfs) || dfs < 12 || dfs > 96) state.cfg.danmakuFontSize = 32;
  if (typeof state.cfg.danmakuColor !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(state.cfg.danmakuColor)) state.cfg.danmakuColor = '#ffffff';
  if (typeof state.cfg.danmakuRandomColor !== 'boolean') state.cfg.danmakuRandomColor = false;
  if (typeof state.cfg.danmakuFont !== 'string' || !state.cfg.danmakuFont.trim()) state.cfg.danmakuFont = 'Microsoft YaHei';
  // 队列容量兜底：1-999 整数；非法恢复 5
  const qc = state.cfg.queueCapacity;
  if (typeof qc !== 'number' || isNaN(qc) || qc < 1 || qc > 999) state.cfg.queueCapacity = 5;
  // 最长字数兜底：1-30 整数；非法恢复 30（与前端默认一致）
  const mtl = state.cfg.maxTextLength;
  if (typeof mtl !== 'number' || isNaN(mtl) || mtl < 1 || mtl > 30) state.cfg.maxTextLength = 30;
  // 进场昵称长度兜底：1-20 整数；非法恢复 20
  const enm = state.cfg.enterNameMax;
  if (typeof enm !== 'number' || isNaN(enm) || enm < 1 || enm > 20) state.cfg.enterNameMax = 20;
  // 过滤规则开关兜底：非布尔恢复默认（空弹幕 on / 表情 off / 仅关注 on）
  if (typeof state.cfg.filterEmptyDanmaku !== 'boolean') state.cfg.filterEmptyDanmaku = true;
  if (typeof state.cfg.filterEmojiDanmaku !== 'boolean') state.cfg.filterEmojiDanmaku = false;
  if (typeof state.cfg.readFollowOnly !== 'boolean') state.cfg.readFollowOnly = false;
  if (typeof state.cfg.readFollowing !== 'boolean') state.cfg.readFollowing = false;
  if (typeof state.cfg.priorityGift !== 'boolean') state.cfg.priorityGift = true; // 打赏插队默认开
  // Azure 额度分级兜底：非布尔恢复 false（默认全部走 Azure）
  if (typeof state.cfg.azureHighValueOnly !== 'boolean') state.cfg.azureHighValueOnly = false;
  // Azure 区域兜底：非字符串/空 → eastasia（填错区域会导致全部 403）
  if (typeof state.cfg.azureRegion !== 'string' || !state.cfg.azureRegion.trim()) state.cfg.azureRegion = 'eastasia';
  // Azure 限流兜底：1-200 整数
  const arl = Number(state.cfg.azureRateLimit);
  if (!Number.isFinite(arl) || arl < 1 || arl > 200) state.cfg.azureRateLimit = 20;
  // 音色兜底（全局 + 分事件统一）：非法/不存在的音色名拉回合法值，防历史假音色残留导致合成失败落 SAPI
  sanitizeVoiceConfig();
  // ---- 点歌机配置兜底（非法值一律拉回默认，防前端传脏数据把队列规则搞乱）----
  // ★注意本函数的边界★：这里只做「数值/类型归一化」，不产生任何副作用。
  // 「开关变了要通知音乐进程」（musicService.stop/setVolume）属于联动，留在收 config 的分支里做，
  // 因为它需要对比 oldMusicEnabled / oldMusicVolume —— 那是调用方的上下文，函数里拿不到。
  if (typeof state.cfg.musicEnabled !== 'boolean') state.cfg.musicEnabled = false;
  const mv = Number(state.cfg.musicVolume);
  state.cfg.musicVolume = (Number.isFinite(mv) && mv >= 0 && mv <= 100) ? Math.round(mv) : 80;
  // 【已弃用 v5.0】闪避等级固定 4%，这里只做存档归一化，运行时不再读它
  const mdl = Number(state.cfg.musicDuckLevel);
  state.cfg.musicDuckLevel = (Number.isFinite(mdl) && mdl >= 0 && mdl <= 100) ? Math.round(mdl) : 4;
  const muc = Number(state.cfg.musicUserCooldown);
  state.cfg.musicUserCooldown = (Number.isFinite(muc) && muc >= 0 && muc <= 3600) ? Math.round(muc) : 120;
  const mum = Number(state.cfg.musicUserMax);
  // 每人上限 1-10（少爷 2026-11-13 定：每人最多 10 首）
  state.cfg.musicUserMax = (Number.isFinite(mum) && mum >= 1 && mum <= 10) ? Math.round(mum) : 1;
  const mqm = Number(state.cfg.musicQueueMax);
  // 总池子上限 20 首
  state.cfg.musicQueueMax = (Number.isFinite(mqm) && mqm >= 1 && mqm <= 20) ? Math.round(mqm) : 20;
  const mtc = Number(state.cfg.musicTrackCooldown);
  state.cfg.musicTrackCooldown = (Number.isFinite(mtc) && mtc >= 0 && mtc <= 1440) ? Math.round(mtc) : 0;
  if (!Array.isArray(state.cfg.musicBlockTitles)) state.cfg.musicBlockTitles = [];
  if (!Array.isArray(state.cfg.musicBlockArtists)) state.cfg.musicBlockArtists = [];
  // v5.0：旧总开关 → 两个细分开关。老配置里如果 musicReadDanmaku=false（他关过播报），
  // 两个新开关继承为 false，别让升级后突然开始念；之后只认新字段。
  if (typeof state.cfg.musicReadDanmaku !== 'boolean') state.cfg.musicReadDanmaku = true;
  if (typeof state.cfg.musicTtsOk !== 'boolean') state.cfg.musicTtsOk = state.cfg.musicReadDanmaku !== false;
  if (typeof state.cfg.musicTtsFail !== 'boolean') state.cfg.musicTtsFail = state.cfg.musicReadDanmaku !== false;
  if (typeof state.cfg.musicAllowSameSong !== 'boolean') state.cfg.musicAllowSameSong = false;
  // 权限矩阵兜底：字段缺失/类型不对一律回到「只勾房管」（绝不能因为脏数据变成默认放开）
  ['musicPermSkip', 'musicPermPause', 'musicPermClear', 'musicPermVolume'].forEach(k => {
    const v = (state.cfg[k] && typeof state.cfg[k] === 'object') ? state.cfg[k] : {};
    state.cfg[k] = {
      admin: typeof v.admin === 'boolean' ? v.admin : true,
      fan: typeof v.fan === 'boolean' ? v.fan : false,
      guest: typeof v.guest === 'boolean' ? v.guest : false,
    };
  });
  // 点歌权限单独兜底：★默认三个全开★，因为 v4.5 之前点歌对所有人开放，
  // 跟着上面那套默认（只勾房管）会把观众的嘴一下堵上 —— 那是行为倒退，不是修复。
  {
    const pa = (state.cfg.musicPermAdd && typeof state.cfg.musicPermAdd === 'object') ? state.cfg.musicPermAdd : {};
    state.cfg.musicPermAdd = {
      admin: typeof pa.admin === 'boolean' ? pa.admin : true,
      fan: typeof pa.fan === 'boolean' ? pa.fan : true,
      guest: typeof pa.guest === 'boolean' ? pa.guest : true,
    };
  }
  if (typeof state.cfg.musicOpPassword !== 'string') state.cfg.musicOpPassword = '';
  state.cfg.musicOpPassword = state.cfg.musicOpPassword.slice(0, 32);
}

let saveCfgTimer = null;
function loadConfig() {
  try {
    // ★v5.6 B4★ 这里原来是 `if (!fs.existsSync(CONFIG_PATH)) return;` —— 直接 return 会绕过
    // 下面那次 sanitizeConfig()。虽然"没有配置文件"时 state.cfg 是默认值、本来就合法，
    // 但默认值以后一改（或者别处在 loadConfig 前动过 state.cfg）就会漏清洗，属于埋雷，改成 if 包裹。
    if (fs.existsSync(CONFIG_PATH)) {
      const data = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
      Object.keys(data).forEach(k => {
        if (SENSITIVE_FIELDS.includes(k)) return; // 跳过敏感字段
        if (k in state.cfg) state.cfg[k] = data[k];
      });
      if (process.env.DM_DEBUG) log('配置已从 config.json 加载');
    }
  } catch (e) {
    log('config.json 加载失败:', e.message);
  }
  // ★v5.6 防崩溃 B4★ 从 config.json 加载完必须过一遍数值清洗。
  // 以前这里只校音色，数值（queueCapacity 等）的兜底**只写在收 WS config 的分支里**，
  // 于是启动读到的脏配置直接生效。queueCapacity=0 就会让 pumpSynth 在空数组上空转死循环。
  // sanitizeConfig() 内部已含 sanitizeVoiceConfig()，不用再单独调一次。
  sanitizeConfig();
}
// 音色兜底（单一数据源 voices.json）：全局 voice 必须是合法音色，非法恢复首个（晓晓）；
// 分事件音色必须是 ''(跟随默认) 或合法音色，非法拉回 ''。防历史假音色（晓辰/晓梦）残留导致合成失败落 SAPI。
// 音色校验：非法/不存在的音色名拉回合法值，防历史假音色残留导致合成失败落 SAPI
// ★★ 必须按当前引擎选表（v4.1 修复）★★
// 曾经这里固定写死 edge.VOICES（只有 14 个），导致 Azure 独占的 34 个音色
// （四川/河南/山东/广西话、吴语、粤语简体等）一选就被判非法、重置回晓晓。
// 用户看到的现象是「方言选了没反应、选完自己又跳回去」—— 而且每次收到配置都会重置一次。
// 教训：接新引擎时，凡是「校验音色是否存在」的地方都得跟着换表，只改 /api/voices 是不够的。
function sanitizeVoiceConfig() {
  let validVoices;
  if (state.cfg.engine === 'azure') {
    validVoices = Object.keys(azure.VOICES);   // 48 个中文音色
  } else if (state.cfg.engine === 'sapi') {
    return;  // 系统内置无音色概念：完全跳过校验，保留用户选择（切回在线引擎时不丢）
  } else {
    validVoices = Object.keys(edge.VOICES);    // 14 个免费音色
  }

  if (typeof state.cfg.voice !== 'string' || !validVoices.includes(state.cfg.voice)) {
    state.cfg.voice = validVoices[0] || '晓晓(女·普通话)';
  }
  ['voiceDanmaku', 'voiceEnter', 'voiceGift', 'voiceSC', 'voiceGuard'].forEach(k => {
    if (typeof state.cfg[k] !== 'string' || (state.cfg[k] && !validVoices.includes(state.cfg[k]))) state.cfg[k] = '';
  });
}
function saveConfig() {
  try {
    const cfgToSave = {};
    Object.keys(state.cfg).forEach(k => {
      if (SENSITIVE_FIELDS.includes(k)) return; // 敏感字段不写
      cfgToSave[k] = state.cfg[k];
    });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfgToSave, null, 2));
  } catch (e) {
    log('config.json 保存失败:', e.message);
  }
}
function saveConfigDebounced() {
  // 拖动滑块/输入框会高频触发，防抖 800ms 避免频繁写文件
  if (saveCfgTimer) clearTimeout(saveCfgTimer);
  saveCfgTimer = setTimeout(saveConfig, 800);
}

// ---------------- 事件日志（save/events.log，3 天滚动） ----------------
// 只保留 3 天内的弹幕事件：超过 3 天再打开弹幕姬（服务启动）时自动清空
function checkEventsLog() {
  try {
    if (!fs.existsSync(EVENTS_LOG)) return;
    const stat = fs.statSync(EVENTS_LOG);
    const days = (Date.now() - stat.mtimeMs) / 86400000;
    if (days > 3) {
      fs.writeFileSync(EVENTS_LOG, '');
      if (process.env.DM_DEBUG) log('事件日志超过 3 天未使用，已清空');
    }
  } catch (e) { /* 忽略 */ }
}
let eventWriteCount = 0; // 运行中轮转计数：每 500 次写检查一次体积（防连续直播几天撑爆 2MB）
function appendEventLog(line) {
  try {
    fs.appendFileSync(EVENTS_LOG, line + '\n');
  } catch (e) { /* 写入失败忽略 */ }
  if (++eventWriteCount % 500 === 0) rotateEventsLog();
}
// 事件日志体积轮转：超 2MB 归档为 events.old.log（保留最近一份。
// 与"3 天未用清空"互补：3 天清空管"放着不用"，体积轮转管"连续直播用得狠"）
function rotateEventsLog() {
  try {
    if (fs.existsSync(EVENTS_LOG) && fs.statSync(EVENTS_LOG).size > 2 * 1024 * 1024) {
      fs.renameSync(EVENTS_LOG, path.join(SAVE_DIR, 'events.old.log'));
      log('事件日志超 2MB，已归档为 events.old.log');
    }
  } catch (e) { /* 忽略 */ }
}

// 屏蔽词：数组遍历每项独立匹配（"广告"/"芜湖"是两个词分别屏蔽）
function isBlocked(text) {
  const words = state.cfg.blockWords;
  if (!Array.isArray(words) || !words.length) return false;
  return words.some(w => w && text.includes(w));
}

// 判断弹幕是否"只有表情"：B站 [xxx] 表情 + Unicode emoji 占满整条（空格忽略）
function isOnlyEmoji(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  const cleaned = s.replace(/\[[^\]]*\]/g, '').replace(/\s+/g, '');
  if (!cleaned) return true; // 去掉 [表情] 后为空 → 纯表情
  const noEmoji = cleaned.replace(/\p{Extended_Pictographic}/gu, '').replace(/[\u200d\ufe0f]/g, '');
  return noEmoji.length === 0; // 去掉 emoji 后为空 → 纯 emoji
}

// ---------------- 合成队列（串行，防打爆 Edge） ----------------
function sendClient(obj) {
  // 广播给所有客户端（控制面板 + 弹幕小窗等），弹幕事件/状态两者都要收；本地 localhost，量级无压力
  const msg = JSON.stringify(obj);
  let sent = false;
  for (const c of wss.clients) {
    if (c.readyState === WebSocket.OPEN) {
      try { c.send(msg); sent = true; } catch (e) { log('sendClient 发送失败:', e.message.slice(0, 50)); }
    }
  }
  return sent;
}

// 控制台排障日志 → 同时写入 save/diagnose.log（无条件落盘，不依赖 DM_DEBUG）
// 诊断日志定位：朋友电脑出问题 → 前端「导出日志」按钮 → 下载 txt 发回 → 据此判断
let logWriteCount = 0; // 运行中轮转计数：每 2000 次写检查一次文件大小（防连续播报几天撑爆 512KB）
function log(...args) {
  const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const line = '[' + new Date().toLocaleString('zh-CN', { hour12: false }) + '] ' + args.map(String).join(' ');
  console.log(ts, ...args);
  try { fs.appendFileSync(path.join(SAVE_DIR, 'diagnose.log'), line + '\n'); } catch (e) { /* 写盘失败忽略 */ }
  // 低频轮转检查（每 2000 次写约几 KB 检查一次，statSync 开销可忽略）
  if (++logWriteCount % 2000 === 0) rotateDiagnoseLog();
}
// 诊断日志轮转：超过 512KB 时归档为 diagnose.old.log（保留最近一次）
function rotateDiagnoseLog() {
  try {
    const f = path.join(SAVE_DIR, 'diagnose.log');
    if (fs.existsSync(f) && fs.statSync(f).size > 512 * 1024) {
      fs.renameSync(f, path.join(SAVE_DIR, 'diagnose.old.log'));
    }
  } catch (e) { /* 忽略 */ }
}
// 启动时输出环境诊断块（OS/Node/Python/端口/关键文件/配置摘要）——快速定位环境问题
function logEnvironment() {
  const probe = p => fs.existsSync(p) ? 'OK' : '缺失';
  log('═══════ 环境诊断 ═══════');
  log('时间:', new Date().toLocaleString('zh-CN', { hour12: false }));
  log('系统:', process.platform, process.arch, '(' + os.release() + ')');
  log('Node:', process.version);
  log('项目路径:', __dirname);
  log('监听端口:', actualPort);
  log('Python:', findPython(), '| player.py:', probe(PLAYER_PY), '| tts.py:', probe(path.join(__dirname, 'tts.py')));
  log('runtime/python:', probe(path.join(__dirname, 'runtime', 'python', 'python.exe')));
  log('node_modules/ws:', probe(path.join(__dirname, 'node_modules', 'ws')));
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    // ★v5.6 安全 A5★ 原来只遮 cookie/blockWords：旧版本配置里可能残留 azureKey/musicOpPassword/roomId
    // 这些 SENSITIVE_FIELDS 字段，照样会被打出来进日志。统一按 SENSITIVE_FIELDS 脱敏。
    const safe = {};
    for (const k of Object.keys(c)) {
      if (SENSITIVE_FIELDS.includes(k)) {
        const v = c[k];
        safe[k] = Array.isArray(v) ? (v.length + ' 条')
          : (v ? '(已设置 ' + String(v).length + ' 字符)' : v);
      } else {
        safe[k] = c[k];
      }
    }
    log('配置摘要:', JSON.stringify(safe));
  } catch (e) { log('配置读取失败:', e.message); }
  log('═══════════════════════');
}

// ---------------- 系统播放器（晓晓WAV直出，绕开浏览器自动播放策略，免点击出声） ----------------
const PLAYER_PY = path.join(__dirname, 'player.py');
// SAVE_DIR 已在文件上方定义（配置持久化那一段），这里只补派生路径
const TMP_DIR = path.join(SAVE_DIR, 'tmp');
const EVENTS_LOG = path.join(SAVE_DIR, 'events.log');
let player = null;

// 查找 Python 解释器（绿色版优先，依次探测）：
// 1. 环境变量 DM_PYTHON 显式指定（最高优先）
// 2. 绿色版：本项目 runtime/python/python.exe（打包便携运行时）
// 3. 系统 PATH 的 python / py（本机已装时直接用）
// 4. 兜底：旧版硬编码路径
function findPython() {
  if (process.env.DM_PYTHON) return process.env.DM_PYTHON;
  const bundled = path.join(__dirname, 'runtime', 'python', 'python.exe');
  if (fs.existsSync(bundled)) return bundled;
  try {
    const { spawnSync } = require('child_process');
    for (const cmd of ['python', 'py']) {
      // ★中文兼容★ -X utf8 强制 UTF-8 模式：系统 Python 装在中文路径时，print(sys.executable)
      // 默认按 locale(cp936) 输出字节，直接 toString() 按 UTF-8 解 → 乱码路径 → spawn 必 ENOENT。
      const r = spawnSync(cmd, ['-X', 'utf8', '-c', 'import sys; print(sys.executable)'], { windowsHide: true, timeout: 3000 });
      if (r.status === 0 && r.stdout) {
        const raw = r.stdout;
        const utf8 = raw.toString('utf8');
        if (!utf8.includes('\ufffd')) return utf8.trim();
        // 仍含替换字符（说明还是 cp936 输出）→ 按 GBK 兜底解码
        try { return new TextDecoder('gbk').decode(raw).trim(); } catch (e) { return utf8.trim(); }
      }
    }
  } catch (e) { /* 忽略 */ }
  return 'python'; // 极端兜底：以上全缺时让 spawn 报错信息直白（正常包必带 runtime/python，走不到这里）
}

// ★中文兼容总开关（v3.9）★ 所有 Python 子进程统一带上这个环境变量
// 为什么必须强制：标准中文 Windows 的 Python 默认按 locale(cp936/GBK) 编解码 stdio，
// 而 Node 端一律按 UTF-8 读写管道。开发机若开了 Win11「UTF-8 全球语言支持」，
// preferredencoding 就是 utf-8 —— 这类 bug 在开发机永远复现不了，只有朋友那种 cp936 机器才炸：
//   · stdin 按 GBK 解中文路径 → 路径乱码 → os.path.isfile()=False → 任务静默丢弃（没声音）
//   · stderr 按 GBK 输出 → Node 按 UTF-8 读 → 日志乱码，远程排查看不懂
// PYTHONUTF8=1 让 Python 全局进入 UTF-8 模式（等价命令行 -X utf8），
// PYTHONIOENCODING 再兜一层，PYTHONLEGACYWINDOWSFSENCODING=0 保证文件系统 API 也用 Unicode。
function pyEnv() {
  return Object.assign({}, process.env, {
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONLEGACYWINDOWSFSENCODING: '0',
  });
}

function initPlayer() {
  try { fs.mkdirSync(TMP_DIR, { recursive: true }); } catch (e) { /* 忽略 */ }
  const py = findPython();
  log('播放器 Python:', py); // 启动时输出路径（排查"播放进程不可用"关键）
  try {
    // env: pyEnv() 强制 UTF-8 模式——中文路径/中文设备名不再受系统 locale 影响（见 pyEnv 注释）
    player = spawn(py, ['-u', PLAYER_PY], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: pyEnv() });
  } catch (e) {
    log('播放进程启动失败:', e.message); // 去掉 DM_DEBUG 门控——播放失败必须可见
    player = null;
    return;
  }
  // ★v4.2 中文兼容★ 必须用 setEncoding('utf8')（内部是 StringDecoder），不能用 chunk.toString('utf8')。
  // 原因：一个汉字在 UTF-8 里占 3 字节，管道 chunk 边界可能正好切在汉字中间 ——
  // 两个 chunk 各自 toString('utf8') 就会各吐一个 `�`(U+FFFD)，中文设备名/日志随机变乱码。
  // 而且这种 bug 只在数据量大、chunk 多的时候偶发，小样本测不出来（v3.9 漏的就是这层）。
  // setEncoding 会把凑不齐的尾部字节留在解码器内部，等下一块到了拼完整再吐出。
  // ★★v5.6 防崩溃 B1：stdin 必须挂 error 监听，把 EPIPE 吞掉★★
  // 下面 1118 行的 playSpeakFile() 只 try/catch 了 write() 的同步异常；
  // 子进程退出后管道破裂，EPIPE 是**异步** 'error' 事件 → 无 listener 直接 uncaughtException。
  // 触发场景：播放器崩了/被杀，恰好来一条朗读或 __PURGE__（点歌起播时会发）→ 整个服务进程没。
  // 只吞错记日志，恢复交给下面的 exit 处理器（它已经会 5 秒重启 initPlayer）。
  player.stdin.on('error', e => {
    log('播放进程 stdin 出错（管道已断，等自动重启）:', e.message);
  });
  player.stdout.setEncoding('utf8');
  player.stderr.setEncoding('utf8');
  // 同样逐行：多条 DONE 合并到达时（"DONE\nDONE"），原来的 s === 'DONE' 判定会失败 → speakEnd 漏发
  player.stdout.on('data', chunk => {
    String(chunk).split(/\r?\n/).forEach(line => {
      if (line.trim() === 'DONE') { sendClient({ type: 'speakEnd' }); musicUnduck(); }
    });
  });
  // player stderr 可能一次到达多行（管道缓冲合并）：逐行处理，避免整块 slice 把后面的行截掉。
  player.stderr.on('data', chunk => {
    String(chunk).split(/\r?\n/).forEach(line => {
      const s = line.trim();
      if (s) log('[player]', s.slice(0, 500)); // 去掉 DM_DEBUG 门控
    });
  });
  player.on('exit', code => {
    log('播放进程退出 code=' + code + ', 5秒后重启'); // 去掉 DM_DEBUG 门控
    player = null;
    setTimeout(initPlayer, 5000);
  });
  player.on('error', e => {
    log('播放进程错误:', e.message); // 去掉 DM_DEBUG 门控
    player = null;
  });
  log('系统播放器已就绪'); // 去掉 DM_DEBUG 门控
}

// ---------------- 点歌机（P1）：音乐服务接线 ----------------
// 音乐单独一个进程 + 单独一个服务类（见 lib/music-service.js），
// 与弹幕朗读完全解耦：音乐这边出任何问题都不该影响念弹幕。
let musicService = null;

// ★★v5.1：本地点歌机锁定到「save/music」★★（少爷 2026-11-15 定）
// 为什么锁死而不是让用户每次手填路径：
//   歌库是主播的常用资产，路径跟着程序走才不会因为挪目录/重装/清理临时工作区而丢；
//   而且"填路径"本身就是负担 —— 谁记得上次填的是哪个盘哪个文件夹。
// ★为什么放在 save/ 下面而不是程序根目录★（少爷实际就把歌放这儿了，顺着他来，而且技术上更优）：
//   1. save/ 本来就在分享包排除列表里 → 音乐天然不进分享包，不用再加一条排除规则；
//   2. 它从 SAVE_DIR 派生 → 测试一设 DM_SAVE_DIR，歌库目录**自动跟着隔离**，
//      不用再单独维护一个开关（跟 CONFIG_PATH 从 SAVE_DIR 派生是同一个「唯一真相来源」原则）。
//
// DM_MUSIC_DIR 仍可显式覆盖 —— 少数场景（比如把歌库放别的盘）用得上，测试也靠它精确定位。
const MUSIC_DIR = process.env.DM_MUSIC_DIR
  ? path.resolve(process.env.DM_MUSIC_DIR)
  : path.join(SAVE_DIR, 'music');
if (process.env.DM_MUSIC_DIR) {
  console.log('[music] DM_MUSIC_DIR 生效，歌库目录 =', MUSIC_DIR);
}

/**
 * 扫描锁定的 music 目录并入歌库。
 * 目录不存在就**自动建一个空的** —— 让"歌该放哪"有个明确答案，
 * 而不是报一句"目录不存在"让用户自己猜。
 * @param {string} why 触发原因（写日志用：启动 / 手动重扫）
 */
function scanMusicDir(why) {
  if (!musicService) return { ok: false, reason: '音乐服务未启动', added: 0, skipped: 0, total: 0, dir: MUSIC_DIR };
  try {
    if (!fs.existsSync(MUSIC_DIR)) {
      fs.mkdirSync(MUSIC_DIR, { recursive: true });
      log('[music] 已创建歌库目录: ' + MUSIC_DIR);
    }
  } catch (e) {
    log('[music] 创建歌库目录失败:', e.message);
  }
  // ★v5.6 防崩溃 B2★ 再兜一层异常边界。
  // importFolder 内部已用 statQuiet 消掉了 statSync 的 TOCTOU，但 path.resolve/parseName 等
  // 仍可能因畸形路径抛；而这个函数会被面板「重新扫描」按钮和启动流程直接调用，
  // 抛出去就是 uncaughtException 崩整个进程（念弹幕一起停）。
  // 失败就返回 ok:false 让面板显示原因，比崩掉强。
  let r;
  try {
    r = musicService.importFolder(MUSIC_DIR);
  } catch (e) {
    log('[music] 扫描歌库失败:', e.message);
    return { ok: false, reason: '扫描失败: ' + e.message, added: 0, skipped: 0, total: musicService.list().length, dir: MUSIC_DIR };
  }
  const total = musicService.list().length;
  log('[music] ' + why + '扫描歌库: 新增', r.added, '跳过', r.skipped, '共', total, '首');
  return Object.assign({}, r, { total, dir: MUSIC_DIR });
}

function initMusicService() {
  try {
    musicService = new MusicService({
      root: __dirname,
      // ★歌库必须跟着 SAVE_DIR 走★（v5.0 修）：不传 storePath 时 MusicService 默认
      // path.join(root,'save','music-library.json')，root 是 __dirname —— 这个路径
      // 绕过了 DM_SAVE_DIR，测试的「清空歌库 + 导入测试曲」会直接打进用户真实歌库。
      // 跟当初 CONFIG_PATH 硬编码是同一个坑，别再让第二处漏网。
      storePath: path.join(SAVE_DIR, 'music-library.json'),
      log: (...a) => log(...a),
      pyEnv: pyEnv,
      findPython: findPython,
      getCfg: () => state.cfg,
      // 带上 dir：面板要显示"歌库锁定在哪个绝对路径"，前端自己推不出来
      onStatus: st => sendClient({ type: 'musicStatus', status: Object.assign({ dir: MUSIC_DIR }, st) }),
    });
    musicService.start();
    if (state.cfg.musicEnabled) {
      musicService.setVolume(state.cfg.musicVolume);
      log('[music] 点歌已开启，音乐音量 ' + state.cfg.musicVolume + '%');
    } else {
      log('[music] 点歌未开启（面板打开开关后生效）');
    }
    // ★启动自动扫描锁定目录★：新歌丢进 music/ 重启即生效，不用手动点导入
    scanMusicDir('启动');
  } catch (e) {
    log('[music] 初始化失败（音乐功能关闭）:', e.message);
    musicService = null;
  }
}

// ---------------- 在线音源（v5.2）----------------
// 分层：music-search（搜酷我/酷狗）→ lx-host（第三方音源脚本，子进程）→ online-music（下载校验缓存）
// ★默认关闭★ 涉及联网、第三方脚本执行、版权，不在少爷没勾的情况下自己启动。
//
// ★★v5.4 洛雪方案暂存（少爷 2026-11-30 定）★★
// 点歌只留「本地歌库 + B站」两个源。洛雪那套默认不再启动，收益三样：
//   ① 启动省 1~9 秒（原来 3 个脚本各要 1~3 秒）
//   ② 少 3 个常驻子进程
//   ③ 砍掉最不稳定的一环 —— 公益音源脚本寿命以小时计，说没就没
// ★文件一个没删★ lib/lx-host.js / lx-worker.js / music-search.js / save/music-sources/ 全在。
// 想恢复：把 LX_PAUSED 改成 false 即可 —— initOnlineMusic 会重新拉起宿主，
// dmOnlineFallback 里的「常规源兜底」也会自动重新生效（两处都认这个开关）。
const LX_PAUSED = true;

let lxHost = null;
let onlineMusic = null;
let onlineReady = null;
let biliMusic = null;

/**
 * B 站搜索参数（4 个调用点共用一份口径）。
 * ★必须每次都从 state.cfg 现读★ 少爷在面板上改「优先UP主」后要即时生效，
 * 不能像 minSec/maxSec 那样只在构造实例时读一次。
 */
function biliSearchOpts() {
  return {
    minSec: Number(state.cfg.musicBiliMinSec) || 100,
    maxSec: Number(state.cfg.musicBiliMaxSec) || 480,
    preferUps: state.cfg.musicPreferUps,
  };
}

function initOnlineMusic() {
  if (!state.cfg.musicOnlineEnabled) {
    log('[online] 在线音源未开启（面板勾选后重启生效）');
    return;
  }
  const srcDir = path.join(SAVE_DIR, 'music-sources');
  const cacheDir = path.join(SAVE_DIR, 'music-cache');

  // ★B 站源独立于洛雪脚本★ 它不需要任何音源脚本、不需要子进程，只要联网就能用。
  // 这正是把它当"兜底源"的意义：哪天洛雪那批公益脚本全废（这种事一直在发生），
  // 在线点歌仍然能用。所以它建在这里，而不是建在 lxHost 成功之后。
  try {
    biliMusic = new BiliMusic({
      // ★优先用 state.lastCookie★ 那才是真正填进来的登录态（state.cfg.cookie 永远是空，
      // 见 setCookie 那里的说明）。音源重建时会话可能已经连上了，直接把 Cookie 接过来。
      cookie: state.lastCookie || state.cfg.cookie || '',   // 有登录态能拿更高音质档，游客也能用
      minSec: Number(state.cfg.musicBiliMinSec) || 100,
      maxSec: Number(state.cfg.musicBiliMaxSec) || 480,
      preferUps: state.cfg.musicPreferUps,
      log: (...a) => log(...a),
    });
    log('[online] B 站源就绪（游客态可用，时长筛选 '
      + (Number(state.cfg.musicBiliMinSec) || 100) + '~' + (Number(state.cfg.musicBiliMaxSec) || 480) + ' 秒'
      + (biliMusic.preferUps.length ? '，优先UP主 ' + biliMusic.preferUps.join('/') : '') + '）');
  } catch (e) {
    log('[online] B 站源初始化失败:', e.message);
    biliMusic = null;
  }

  // ---- 洛雪脚本宿主（v5.4 起默认暂存）----
  if (!LX_PAUSED) {
    try {
      lxHost = new LxHost({
        dir: srcDir,
        log: (...a) => log(...a),
        // 脚本自己的 console 输出很吵（混淆代码会 print 一堆），只在调试模式放出来
        debugLog: (...a) => { if (process.env.DM_DEBUG === '1') log(...a); },
      });
    } catch (e) {
      log('[online] 洛雪脚本宿主初始化失败:', e.message);
      lxHost = null;
    }
  } else {
    lxHost = null;
    log('[online] 洛雪方案已暂存 —— 点歌只走 本地歌库 + B站（恢复把 LX_PAUSED 改成 false）');
  }

  try {
    // host 为 null 时 OnlineMusic 只会用 B 站源（resolveSong 那条洛雪链不会被调用）
    onlineMusic = new OnlineMusic({ host: lxHost, bili: biliMusic, cacheDir, log: (...a) => log(...a) });
    if (lxHost) {
      // ★后台启动，别卡住服务★ 每个脚本要 1-3 秒，3 个就是 9 秒，服务不能等它
      onlineReady = lxHost.startAll()
        .then(r => {
          log('[online] 音源脚本就绪 ' + r.ready + '/' + r.total + '，缓存目录 = ' + cacheDir);
          if (r.ready === 0) log('[online] 没有可用音源脚本，在线点歌会失败（把脚本放进 ' + srcDir + '）');
          const c = onlineMusic.cleanCache();
          if (c.removed) log('[online] 清理过期缓存 ' + c.removed + ' 个，剩 ' + c.kept + ' 个（' + Math.round(c.bytes / 1048576) + 'MB）');
          return r;
        })
        .catch(e => { log('[online] 启动异常:', e.message); return { total: 0, ready: 0 }; });
    } else {
      const c = onlineMusic.cleanCache();
      if (c.removed) log('[online] 清理过期缓存 ' + c.removed + ' 个，剩 ' + c.kept + ' 个（' + Math.round(c.bytes / 1048576) + 'MB）');
      onlineReady = Promise.resolve({ total: 0, ready: 0 });
    }
  } catch (e) {
    log('[online] 在线音源初始化失败（全部关闭）:', e.message);
    onlineMusic = null;
  }
}

function onlineStatusPayload() {
  if (!state.cfg.musicOnlineEnabled) return { enabled: false };
  const cache = onlineMusic ? onlineMusic.stats() : { files: 0, bytes: 0 };
  return {
    enabled: true,
    cacheDir: path.join(SAVE_DIR, 'music-cache'),
    sourceDir: path.join(SAVE_DIR, 'music-sources'),
    cache,
    sources: lxHost ? lxHost.list() : [],
    // B 站兜底源：面板要能看出它活没活（脚本全废时它是唯一还能用的）
    bili: {
      ok: !!biliMusic && state.cfg.musicBiliEnabled !== false,
      minSec: Number(state.cfg.musicBiliMinSec) || 100,
      maxSec: Number(state.cfg.musicBiliMaxSec) || 480,
      preferUps: biliMusic ? biliMusic.preferUps : [],
    },
  };
}

function disposeOnlineMusic() {
  try { if (lxHost) lxHost.dispose(); } catch (e) { /* 忽略 */ }
  lxHost = null;
  onlineMusic = null;
  onlineReady = null;
  biliMusic = null;
}

// ★缓存定时清理（v5.4.x）★
// 原来 cleanCache() 只在「服务启动」和「面板手点清缓存」时才跑 —— 直播连开一整晚，
// save/music-cache 会一直涨，涨到 2GB 上限也不会释放，非得等下次重启。
// 6 小时清一次（7 天 TTL + 超 2GB 从最旧的删），只动缓存不动歌库（save/music 锁死）。
// ★unref()★ 不阻塞进程退出 —— 少爷的"退出后不许有后台残留"铁律，定时器不能吊着进程。
setInterval(() => {
  if (!onlineMusic) return;
  try {
    const c = onlineMusic.cleanCache();
    if (c.removed) {
      log('[online] 定时清理缓存：删了 ' + c.removed + ' 个，留下 ' + c.kept + ' 个 / '
        + (c.bytes / 1048576).toFixed(1) + ' MB');
    }
  } catch (e) { log('[online] 定时清理缓存失败:', e.message); }
}, 6 * 3600 * 1000).unref();

/** 在线点歌是异步的（搜索+下载要几秒），回来时那个 ws 可能已经关了 —— 发之前必须判活 */
function safeWsSend(ws, obj) {
  try {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  } catch (e) { /* 对端已断，忽略 */ }
}

function musicStatusPayload() {
  if (!musicService) return { libraryCount: 0, playing: false, procAlive: false, current: null, queue: [], size: 0, disabled: true, dir: MUSIC_DIR };
  return Object.assign({ dir: MUSIC_DIR }, musicService.status());
}

// 语音开始播 → 压音乐；语音播完 → 恢复（延迟在服务内部，防连续朗读时音量抖）
function musicDuck() {
  if (!musicService || !state.cfg.musicEnabled) return;
  musicService.duck();
}

function musicUnduck() {
  if (!musicService || !state.cfg.musicEnabled) return;
  musicService.unduck();
}

// ★v5.0：音乐正在播放时，语音语速临时加快★
// 为什么这么设计（而不是无条件给 rate 加 15）：
//   无条件加 = 等于把面板语速滑块从 30 拉到 45，跟"提示音时音乐让路"这个需求毫无关系，
//   还会跟少爷自己设的语速叠加，越调越离谱。
//   这里只在「音乐真的在放」时才加，目的很明确 —— 语音说完得快一点，
//   音乐被压到 4% 的时间就短一点，听感上"音乐几乎没被打断"。
// 拿不到 musicService / 音乐关 / 没在播 → 原样返回，普通朗读行为完全不变。
const MUSIC_SPEECH_RATE_BOOST = 15;   // 语速偏移量（rate 是 ±50 的百分比刻度，30→45）
let lastRateBoostLogAt = 0;           // 日志节流：密集弹幕时每条都打会把日志刷爆
function speechRate() {
  const base = Number(state.cfg.rate);
  const b = Number.isFinite(base) ? base : 0;
  const musicPlaying = !!(musicService && state.cfg.musicEnabled && musicService.playing);
  if (!musicPlaying) return b;
  // 打一条带前后值的日志：不然"语速到底加没加"在端到端测试里完全不可观测
  // （WAV 时长会被内容长度影响，不能反推语速）。节流 10 秒，够测试断言又不刷屏。
  const now = Date.now();
  if (now - lastRateBoostLogAt > 10000) {
    lastRateBoostLogAt = now;
    log('[TTS] 音乐播放中，语速加快 +' + MUSIC_SPEECH_RATE_BOOST + '：' + b + ' → ' + (b + MUSIC_SPEECH_RATE_BOOST));
  }
  return b + MUSIC_SPEECH_RATE_BOOST;
}

// ---------------- 观众弹幕点歌 → 在线回落（v5.2+） ----------------
// 只在「本地歌库没命中」时被 lib/music-command.js 调用。
// ★调用方不许 await★ 所有指令共用一条 musicCmdChain 串行链，await 一次联网下载
// 会把后面所有观众的点歌/切歌堵住（这正是"整条异步会把普通弹幕吞掉"的同源坑）。
//
// ★顺序：B 站优先、常规源（洛雪）兜底★（少爷 2026-11-27 定，此前是反的）
//   实测 B 站 554~958ms vs 洛雪 2845ms，快约 3.5 倍；而观众点的"本地没有"多半是冷门歌，
//   正是 B 站曲库的强项。代价：B 站按视频标题匹配，冷门曲可能点到翻唱/剪辑/鬼畜版 ——
//   少爷已知并接受这个取舍（点得快 > 点得绝对正版）。
//   面板点歌是人工挑候选、看得到列表，那边仍是「两路并发」，不受这里影响。
let dmFallbackBusy = false;   // 当前是否已有一次回落在跑（防风暴雨把带宽吃干）
// ★为什么还要单独计在飞数★ 回落有总超时（见 DM_FALLBACK_BUDGET_MS），超时后
// 我们只是放弃等结果、底层下载并不会停。只看 dmFallbackBusy 的话，超时释放锁后
// 新人又能起一次，反复超时就会堆一串后台下载。用这个计数兜住上界。
let dmFallbackInflight = 0;

// ★总预算（v5.2 优化）★ 各层超时是叠加的：搜索 12s ＋ 洛雪取链 45s ＋ 下载 90s，
// 试 3 条最坏能到 7 分钟。而这里曾经没有总超时 —— 一次网络抖动，dmFallbackBusy 就会
// 挂满几分钟，期间**所有观众的点歌全被拒**「正在找上一首」。给它一个硬预算兜底。
const DM_FALLBACK_BUDGET_MS = 25000;
const DM_FALLBACK_MAX_INFLIGHT = 2;

// 同步判"回落能不能用"。返回 false 时指令层完全退回改动前的行为（说"没找到xx这歌"），
// 免得在线音源没开的情况下观众听到"搜索歌曲中"然后紧跟一句"在线音源没开"。
function canOnlineFallback() {
  return state.cfg.musicDmOnlineFallback !== false
    && !!state.cfg.musicOnlineEnabled
    && !!onlineMusic
    && !!musicService;
}

/**
 * 歌曲黑名单粗筛（下载前）。
 * checkRules 里的黑名单是拿"找到的歌名/歌手"匹配的，那必须等搜索完；
 * 但观众打的关键词本身就命中黑名单时，连搜带下都没必要。
 * 只做关键词包含判断，命中就给和 checkRules 一样的提示语，行为对观众无差异、只是更快。
 * @returns {string} 命中返回拒绝文案，没命中返回 ''
 */
function dmBlockedByKeyword(kw) {
  const s = String(kw || '').toLowerCase();
  if (!s) return '';
  for (const w of state.cfg.musicBlockTitles || []) {
    if (w && s.includes(String(w).toLowerCase())) return '这歌被拉黑了';
  }
  return '';
}

async function dmOnlineFallback(kw, ev, admin) {
  if (state.cfg.musicDmOnlineFallback === false) return { ok: false, reason: '在线回落没开' };
  if (!state.cfg.musicOnlineEnabled) return { ok: false, reason: '在线音源没开' };
  if (!onlineMusic) return { ok: false, reason: '在线音源没准备好' };
  if (!musicService) return { ok: false, reason: '音乐服务没启动' };
  if (dmFallbackBusy) return { ok: false, reason: '正在找上一首，稍等一下再点' };
  if (dmFallbackInflight >= DM_FALLBACK_MAX_INFLIGHT) return { ok: false, reason: '还在找歌，稍后再点' };

  // ★下载前预检（P1）★ 容量 / 每人上限 / 观众冷却跟"哪首歌"无关，没理由等下载完才判。
  // 以前观众冷却中也会把整首歌下完（5~10MB、还占着锁）再告诉他"你还在冷却"。
  const pre = musicService.precheck(ev.uid, ev.uname, admin);
  if (!pre.ok) {
    log('[music] 弹幕在线点歌预检被拒（未下载）:', kw, '|', pre.reason, '| 来自', ev.uname);
    return { ok: false, reason: pre.reason };
  }
  // ★黑名单粗筛（P5）★ 关键词本身命中就别搜别下
  const blockedKw = dmBlockedByKeyword(kw);
  if (blockedKw) {
    log('[music] 弹幕在线点歌命中黑名单关键词（未下载）:', kw, '| 来自', ev.uname);
    return { ok: false, reason: blockedKw };
  }

  dmFallbackBusy = true;
  dmFallbackInflight++;
  const token = { cancelled: false };     // 超时后置 true，杜绝"放弃之后又偷偷入队"
  // ★v5.6 C2★ 记住本次在线点歌属于哪个会话。stopAll()/disconnectRoom() 会把
  // state.sessionId +1，下载完成时比对一次就知道这次点歌是不是已经作废了。
  const sid = state.sessionId;
  const t0 = Date.now();
  const tries = Math.max(1, Number(state.cfg.musicOnlineMaxTries) || 5);
  // ★v5.4★ 洛雪暂存后 B 站就是唯一源，取流失败等于这歌点不了 → **至少试 5 条**。
  // 实测 B 站取流 130~170ms/条，多试 2 条只多等约 0.3 秒，比直接报"没找到"划算得多。
  // 注意别被用户配置里的旧值 3 卡住 —— 那是洛雪还在时定的，现在语义变了，取两者的较大值。
  const biliTries = LX_PAUSED ? Math.max(5, tries) : tries;
  const quality = state.cfg.musicOnlineQuality || '320k';
  let timer = null;
  try {
    const work = (async () => {
      try {
        let res = { ok: false, reason: '' };
        let from = '';

        // ---- 1) B 站优先 ----
        if (biliMusic && state.cfg.musicBiliEnabled !== false) {
          // ★先看索引：这个关键词上次点的是哪条★
          // 命中就直接拿它算缓存 key —— 缓存命中就**完全不用搜索**。
          // 直播间观众反复点同一首歌太常见了（所以才有防刷屏），每次重搜 400ms 起，
          // 上游抖动时能到 25 秒。索引只影响"从哪条开始试"，不影响安全性：
          // 缓存文件被清了，还是会走正常的取链下载流程。
          const memo = onlineMusic.memoGet(kw, { source: 'bili' });
          if (memo) {
            const rm = await onlineMusic.resolveOne(memo, { quality });
            if (rm.ok) {
              res = rm; from = 'bili';
              if (rm.cached) log('[music] 观众点歌命中索引：' + kw + '（跳过搜索，直接放缓存）');
            }
          }
          if (!res.ok) {
            try {
              const bs = await biliMusic.search(kw, biliSearchOpts());
              if (bs.ok && bs.list.length) {
                const n = Math.min(biliTries, bs.list.length);
                for (const item of bs.list.slice(0, n)) {
                  if (token.cancelled) return { ok: false, reason: '找歌超时，已放弃' };
                  const r2 = await onlineMusic.resolveOne(item, { quality });
                  if (r2.ok) { res = r2; from = 'bili'; break; }
                }
                if (!res.ok) res.reason = 'B 站试了 ' + n + ' 条都没拿到';
              } else {
                res.reason = bs.reason || 'B 站没搜到';
              }
            } catch (e) {
              res.reason = 'B 站搜索异常: ' + e.message;
            }
          }
          if (res.ok && res.meta) onlineMusic.memoSet(kw, res.meta);   // 记住这次选中的版本
          if (!res.ok) {
            log(LX_PAUSED
              ? '[music] 观众点歌 B 站没拿到（' + res.reason + '）| 洛雪已暂存，无兜底'
              : '[music] 观众点歌 B 站没拿到（' + res.reason + '），回退常规源');
          }
        }

        // ---- 2) 常规源（洛雪）兜底 —— v5.4 起默认暂停 ----
        // 洛雪暂存后这里不跑了，B 站失败就是真失败 —— 所以上面把 B 站重试提到最少 5 条。
        // 恢复洛雪：LX_PAUSED 改 false，这段自动重新生效。
        if (!LX_PAUSED && !res.ok && !token.cancelled) {
          const r3 = await onlineMusic.resolveSong(kw, { quality, maxTries: tries, log: (...a) => log(...a) });
          res = r3.ok ? r3 : { ok: false, reason: r3.reason || '网上也没找到' };
          if (r3.ok) from = r3.from || 'online';
        }
        if (!res.ok) return { ok: false, reason: res.reason || '网上也没找到' };
        if (token.cancelled) return { ok: false, reason: '找歌超时，已放弃' };
        // ★★v5.6 C2：断开/关页面之后不许再入队★★
        // Promise.race 只放弃「等待」，并不会取消底层的下载任务。观众点了歌、主播正好
        // 断开连接或叉掉页面，几秒后下载完成照样会走到下面那句 enqueueByTrack ——
        // 表现就是「已经断开了，音乐自己响起来」，而且面板上连提示都没有。
        // sessionId 在 stopAll()/disconnectRoom() 里 +1，这里比对一次就能把在飞的结果丢掉。
        if (state.browserGone || sid !== state.sessionId) {
          log('[music] 已断开/换房间，丢弃在飞的在线点歌结果:', kw);
          return { ok: false, reason: '已经断开了，这次点歌取消' };
        }

        const meta = res.meta || {};
        const track = {
          // id 用缓存文件名（跟面板点歌同一口径），判重才认得出是不是同一首
          id: 'online:' + path.basename(res.file, path.extname(res.file)),
          path: res.file,
          title: meta.name || path.basename(res.file),
          artist: meta.singer || '',
          filename: path.basename(res.file),
          ext: path.extname(res.file),
          online: true,
        };
        // ★观众不豁免★ 每人上限/冷却照样生效（bypass 只给房管，跟本地点歌同口径）
        const r = musicService.enqueueByTrack(track, { uid: ev.uid, uname: ev.uname, bypass: admin });
        if (!r.ok) return { ok: false, reason: r.reason };
        return {
          ok: true, position: r.position, title: track.title, artist: track.artist,
          from: from || 'online', ms: Date.now() - t0,
        };
      } finally {
        dmFallbackInflight--;
      }
    })();

    const budget = new Promise(resolve => {
      timer = setTimeout(() => {
        token.cancelled = true;   // 底层下载可能还在跑，但结果绝不能再入队
        resolve({ ok: false, reason: '网上找歌超时了，换一首再点' });
      }, DM_FALLBACK_BUDGET_MS);
    });
    const out = await Promise.race([work, budget]);
    if (!out.ok) log('[music] 观众点歌在线回落失败:', kw, '|', out.reason, '| 来自', ev.uname, '|', Date.now() - t0, 'ms');
    return out;
  } catch (e) {
    log('[music] 观众点歌在线回落异常:', e.message);
    return { ok: false, reason: '网上找歌出错了' };
  } finally {
    if (timer) clearTimeout(timer);
    dmFallbackBusy = false;
  }
}

// ---------------- 点歌机：弹幕指令 ----------------
// 指令识别与执行在 lib/music-command.js（纯逻辑，可脱离服务单测）；
// 这里注入三样东西：服务实例 / 管理员判定 / 权限矩阵判定。
const musicCommand = createMusicCommand({
  getService: () => musicService,
  isAdmin: isMusicAdmin,
  canOperate: musicCanOperate,
  getVolume: () => state.cfg.musicVolume,
  setVolume: v => applyMusicVolume(v),
  say: musicSay,
  log,
  onOnlineFallback: dmOnlineFallback,   // 本地没命中 → 去网上找（v5.2+）
  canOnlineFallback,                    // 同步：不能回落时保持原"没找到"
  // 同步判"这次点歌要不要先搜本地歌库"（v5.3）：关了就直接走在线
  isLocalEnabled: () => state.cfg.musicLocalEnabled !== false,
});

// 指令反馈统一走这里：kind='music' 在 pushSpeech 里豁免字数限制
// （反馈文案是我们生成的，不该被"弹幕最长字数"卡住，否则长歌名会被整句丢弃）
// musicTtsOk / musicTtsFail 两个开关分两类（v5.0，少爷定的）：
//   kind='fail' → 失败类（没找到 / 冷却中 / 队列满 / 没权限 …），受「失败提示」控制
//   其他         → 成功类（点歌成功 / 切歌 / 暂停 / 音量 …），受「成功提示」控制
// 两个都默认开。旧的 musicReadDanmaku 已弃用，只在下面兜底里做一次性迁移（老用户关过就继承关）。
// 不管开关怎么关，日志一律照记 —— 别把功能关成"看不见"。
function musicSay(text, kind) {
  if (!text) return;
  const on = kind === 'fail'
    ? state.cfg.musicTtsFail !== false
    : state.cfg.musicTtsOk !== false;
  if (!on) return;
  pushSpeech(text, 'music', '');
}

// 房管 or 主播本人。没登录时 myUid=0 认不出主播自己，靠房管身份兜底。
function isMusicAdmin(ev) {
  if (!ev) return false;
  if (ev.isAdmin) return true;
  const myUid = Number(state.myUid) || 0;
  if (myUid && ev.uid && Number(ev.uid) === myUid) return true;
  return false;
}

// 是不是"关注了主播"的粉丝：复用「仅朗读关注」那套（粉丝列表快照 + 关注事件叠加，120s TTL）
// 拿不到主播身份（未登录 Cookie）时无法判定 → 按非粉丝处理（安全默认，绝不放行）
function isMusicFan(ev) {
  if (!ev || !ev.uid) return Promise.resolve(false);
  if (!state.myUid || !state.lastCookie) return Promise.resolve(false);
  return ensureFanFresh().then(() => {
    const ids = state.fanCache.ids;
    if (ids && ids.has(ev.uid)) return true;
    const ts = state.fanRecent.get(ev.uid);
    return !!(ts && Date.now() - ts < FAN_TTL_MS);
  }).catch(() => false);
}

/**
 * 权限矩阵判定：点歌 / 切歌 / 暂停 / 清空队列 / 音量 各有一套「房管 / 粉丝 / 非粉丝」勾选。
 * @param {string} action 'add' | 'skip' | 'pause' | 'clear' | 'volume'
 * @param {boolean} [admin] 已算好的管理员结论（避免重复算）
 */
function musicCanOperate(ev, action, admin) {
  const key = {
    add: 'musicPermAdd',
    skip: 'musicPermSkip', pause: 'musicPermPause',
    clear: 'musicPermClear', volume: 'musicPermVolume',
  }[action];
  const perm = state.cfg[key] || {};
  const isAdminNow = admin === undefined ? isMusicAdmin(ev) : !!admin;
  if (isAdminNow) return Promise.resolve(perm.admin !== false);
  // 粉丝与非粉丝结论相同 → 不必去查粉丝列表（省一次 HTTP）
  if (!!perm.fan === !!perm.guest) return Promise.resolve(!!perm.fan);
  // ★★v5.1 修的权限放大 bug★★
  // 老代码下面还有一行 `if (!perm.fan) return Promise.resolve(!!perm.guest);`，
  // 本意是"粉丝那档没开就省一次 HTTP"，但它把**粉丝当成了非粉丝**：
  // 面板设成「粉丝✗ 非粉丝✓」时，粉丝（关注了你的人）居然能切歌/清空队列，
  // 而主播的意图明明是不给粉丝这个权力。（实测：粉丝档关 + 非粉丝档开 → 粉丝返回 true）
  // 省 HTTP 只有在"两档结论相同"时才成立，那已经被上面那个 if 覆盖了；
  // 两档结论不同就必须真的去问一句"这人是不是粉丝"。少查一次 HTTP 不值得换一个越权漏洞。
  return isMusicFan(ev).then(fan => (fan ? !!perm.fan : !!perm.guest));
}

/**
 * 应用音乐音量：改配置 → 推给播放进程 → 广播面板 → 存盘。
 * 弹幕口令和面板输入框共用这一条路径，避免两处各写一套导致「面板显示 60 实际 40」。
 * @returns {number} 实际生效的值（clamp 后）
 */
function applyMusicVolume(v) {
  const nv = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
  state.cfg.musicVolume = nv;
  if (musicService) { try { musicService.setVolume(nv); } catch (e) { /* 忽略 */ } }
  sendClient({ type: 'cfg', cfg: broadcastCfg() });   // 让面板的输入框/滑块跟着动
  saveConfigDebounced();
  return nv;
}

// ---------------- 面板操作鉴权 ----------------
// 为什么要有这道门：server.listen(port) 没绑 host = 监听 0.0.0.0，
// 同一局域网里任何设备都能打开面板。播放控制/歌库写操作要是没门槛，
// 谁进来都能把你的歌切了。规则：本机(主播自己)免口令，远端必须带对口令。
// 判定逻辑放在 lib/panel-auth.js（可单测，见 tools/test-panel-auth.js）
function panelOpAllowed(ws, msg) {
  return panelOpAllowedByPwd(ws, msg, state.cfg.musicOpPassword);
}

// ★指令串行执行★ 权限判定可能异步查粉丝列表（首次几百毫秒），串起来才能保证
// 「点歌 → 取消点歌」这种连发不乱序（取消要是跑到点歌前面，观众就白取消了）。
let musicCmdChain = Promise.resolve();

// 同步识别、异步执行：
//   返回 false = 不是点歌指令 → 调用方继续走朗读流程
//   返回 Promise（真值）= 是指令且已受理 → 调用方直接 return（这条弹幕不朗读原文）
function handleMusicCommand(ev, pushEvent) {
  const m = musicCommand.match(ev);      // 同步，必须同步（见 lib/music-command.js 头部说明）
  if (!m) return false;
  musicCmdChain = musicCmdChain
    .then(() => musicCommand.run(m, ev, pushEvent))
    .catch(e => log('[music] 指令处理异常:', e.message));
  return musicCmdChain;
}

function playWavFile(file) {
  if (!player || !player.stdin || !player.stdin.writable) return false;
  try { player.stdin.write(file + '\n'); return true; } catch (e) { return false; }
}

// 16bit PCM 音量缩放（factor 0-1）。factor>=1 原样返回，不复制
function scaleWav(buf, factor) {
  if (factor >= 1 || !buf || buf.length <= 44) return buf;
  const out = Buffer.from(buf);
  for (let i = 44; i + 1 < out.length; i += 2) {
    let s = out.readInt16LE(i);
    s = Math.max(-32768, Math.min(32767, Math.round(s * factor)));
    out.writeInt16LE(s, i);
  }
  return out;
}

function pushSpeech(text, kind, uname) {
  if (!text) return;
  // 浏览器页面已关闭/断开 → 静默（不出声、不入队）。断开=全停（关连接+清队列+PURGE）
  // （系统直出架构下声音不依赖浏览器，必须显式抑制，否则"网页关了还在说话"）
  if (state.browserGone) {
    if (process.env.DM_DEBUG) log('[pushSpeech] 浏览器已关，静默:', kind, String(text).slice(0, 20));
    return;
  }
  if (process.env.DM_DEBUG) log('[pushSpeech]', kind, '|', String(text).slice(0, 20), '| 队列:', state.synthQueue.length, '| 容量:', state.cfg.queueCapacity, '| 合成中:', state.synthesizing);
  // 字数超限 → 跳过不朗读（防超长弹幕卡死晓晓/刷屏）
  // 注意：kind='test' 测试语音跳过字数检查——用户把弹幕字数限制设小（如5）时点"测试"必须出声，否则误以为坏了
  //       kind='music' 点歌反馈同理：文案是程序生成的（含歌名），被"最长字数"卡掉会表现成"点了歌没任何反应"
  if (kind !== 'test' && kind !== 'music' && text.length > state.cfg.maxTextLength) {
    if (process.env.DM_DEBUG) log('[pushSpeech] 字数超限跳过:', text.length, '/', state.cfg.maxTextLength, '|', String(text).slice(0, 20));
    return;
  }
  // 打赏插队（可开关）：礼物/SC/大航海 = 高优先级，插到普通弹幕/进场前面（付费互动不被刷屏淹没；不打断正在合成的）
  const priority = state.cfg.priorityGift && (kind === 'gift' || kind === 'sc' || kind === 'guard') ? 1 : 0;
  // 队列容量上限：满了优先挤掉"最旧的普通项"（高优先级尽量保住；队列全是高优时才挤最旧的高优）
  // ★v5.6 防崩溃 B4★ 必须带 length > 0 这道保险。
  // queueCapacity 万一是 0（脏配置 / 上游漏清洗），`while (0 >= 0)` 恒真，而 splice 在空数组上
  // 什么都删不掉 → 死循环 → 第一条弹幕就把进程冻死在 CPU 100%。
  // sanitizeConfig() 已经把容量拉回 ≥1，但这里不能依赖"上游一定干净"，两处都堵。
  while (state.synthQueue.length > 0 && state.synthQueue.length >= state.cfg.queueCapacity) {
    const lowIdx = state.synthQueue.findIndex(q => !q.priority);
    state.synthQueue.splice(lowIdx >= 0 ? lowIdx : 0, 1);
  }
  if (priority) {
    // 插到第一个普通项之前（同级高优保持先来后到，排在已有高优之后）
    const firstLow = state.synthQueue.findIndex(q => !q.priority);
    if (firstLow >= 0) state.synthQueue.splice(firstLow, 0, { text, kind, uname, priority });
    else state.synthQueue.push({ text, kind, uname, priority });
    if (process.env.DM_DEBUG) log('[pushSpeech] 打赏插队:', kind, '|', String(text).slice(0, 20), '| 队列:', state.synthQueue.length);
  } else {
    state.synthQueue.push({ text, kind, uname, priority });
  }
  sendClient({ type: 'queue', count: state.synthQueue.length }); // 推队列长度给前端显示
  pumpSynth();
}

// ---------------- 引擎分派（v4.1） ----------------
// Azure 音色和 Edge 只有 14 个重叠，降级时不能直接把 Azure 音色名丢给 Edge（Edge 里没有会直接失败），
// 必须映射到一个 Edge 确实存在的音色，否则"降级"变成"二次失败"。
function pickEdgeVoice(voiceKey) {
  if (edge.VOICES[voiceKey]) return voiceKey;                  // 同名音色 Edge 也有（两边重叠的 14 个）
  if (edge.VOICES[state.cfg.voice]) return state.cfg.voice;    // 回落到用户的全局音色
  return '晓晓(女·普通话)';                                     // 最后兜底
}

// 高价值事件：礼物 / SC / 上舰。与 pushSpeech 里「打赏插队」用的是同一套判定，
// 不新增概念 —— 开了分级后就是这批事件独占 Azure 额度。
const HIGH_VALUE_KINDS = new Set(['gift', 'sc', 'guard']);

// 熔断降级日志降噪：同一段冷却期内只打一次，否则密集弹幕会把日志刷爆
let lastCircuitLogAt = 0;

// 按当前引擎合成 WAV。
// ★关键设计★ Azure 失败（限流/Key 失效/网络抖动）一律降级 Edge，绝不中断播报——
// 弹幕姬的历史铁律是"任何一环坏掉都要有兜底"，不能因为改个音色把直播间搞哑。
//
// v4.1 两点新增：
//   ① 熔断前置判断：Azure 处于冷却期时【连函数都不进】，直接走 Edge。
//      不判断的话每条弹幕都要完整失败一次（网络故障时是 20 秒超时），队列会雪崩。
//   ② 额度分级：开 azureHighValueOnly 后，只有礼物/SC/上舰走 Azure，普通弹幕直接 Edge。
//      避免"额度被刷屏弹幕吃光、大佬刷火箭时反而降级成普通音"这种最尴尬的场面。
//      例外：kind='test' 永远尝试 Azure —— 否则开了分级点"测试"听到 Edge，会以为 Azure 没生效。
async function synthByEngine(text, voiceKey, kind) {
  const opts = { rate: speechRate(), pitch: state.cfg.pitch };
  if (state.cfg.engine === 'azure') {
    const gradeOk = !state.cfg.azureHighValueOnly || HIGH_VALUE_KINDS.has(kind) || kind === 'test';
    if (gradeOk) {
      const cs = azure.circuitState();
      if (!cs.open) {
        try {
          const wav = await azure.synthesize(text, voiceKey, opts, {
            azureKey: state.cfg.azureKey,
            azureRegion: state.cfg.azureRegion,
            azureRateLimit: state.cfg.azureRateLimit,
          });
          state.lastEngine = 'Azure';
          return wav;
        } catch (e) {
          const fb = pickEdgeVoice(voiceKey);
          log('[TTS] Azure 不可用(' + (e.code || 'ERR') + ')→降级 Edge[' + fb + ']:', e.message.slice(0, 100));
          state.lastEngine = 'Edge(降级)';
          return await edge.synthesize(text, fb, opts);
        }
      }
      // 冷却期：跳过 Azure 直接走 Edge（这条日志按 60s 节流，避免刷屏）
      const now = Date.now();
      if (now - lastCircuitLogAt > 60000) {
        lastCircuitLogAt = now;
        log('[TTS] Azure 冷却中(' + cs.reason + ' 剩 ' + cs.leftSec + 's)，这段时间直接走 Edge（不丢弹幕）');
      }
      state.lastEngine = 'Edge(冷却)';
      return await edge.synthesize(text, pickEdgeVoice(voiceKey), opts);
    }
    // 开了额度分级：普通弹幕本来就不该用 Azure，不算降级
    state.lastEngine = 'Edge(分级)';
    return await edge.synthesize(text, pickEdgeVoice(voiceKey), opts);
  }
  state.lastEngine = '晓晓';
  return await edge.synthesize(text, voiceKey, opts);
}

async function pumpSynth() {
  if (state.synthesizing) return;
  if (!state.synthQueue.length) return;
  // ★★v4.2 修复「语音被静默吞掉」★★ 节流判断必须在 shift 之前！
  // 原实现是「先 shift 出队 + 置 synthesizing=true」，之后才判断最小合成间隔；
  // 一旦命中节流就 `synthesizing=false; setTimeout(pumpSynth); return;` ——
  // 那条已经出队的语音再没人念，日志里明明显示"已入队"，却永远等不到 [TTS] 完成，全程零报错。
  // 触发条件极其常见：上一条刚合成完，400ms 内又来一条（密集弹幕、进场+关注连发）→ 必丢。
  // 实测（3 条同时连发）：只念第 1、3 条，第 2 条静默消失。所以判断必须前置，队列条目先留在原地。
  const SYNTH_MIN_INTERVAL = 400; // ms，晓晓两次请求最小间隔（v2 端点限流狠，连发时拉开间隔防 429）
  // SAPI 引擎走本地进程，不吃线上限流，不参与节流
  if (state.cfg.engine !== 'sapi') {
    const synthWait = SYNTH_MIN_INTERVAL - (Date.now() - state.lastSynthEnd);
    if (synthWait > 0) {
      // 只挂一个等待定时器：每个事件都会 pushSpeech→pumpSynth，不设防会堆出一串定时器
      if (!state.pumpTimer) {
        state.pumpTimer = setTimeout(() => { state.pumpTimer = null; pumpSynth(); }, synthWait);
      }
      return;
    }
  }
  state.synthesizing = true;
  const item = state.synthQueue.shift();
  // 引擎 = 系统内置(SAPI)：直接本地播，秒响稳定，不碰晓晓
  if (state.cfg.engine === 'sapi') {
    log('[TTS] SAPI引擎 直接本地播:', item.text.slice(0, 20));
    sapi.speak(item.text, { rate: speechRate(), volume: state.cfg.volume });
    sendClient({ type: 'sapi', text: item.text, engine: 'sapi' });
    state.synthesizing = false;
    sendClient({ type: 'queue', count: state.synthQueue.length }); // 队列变化同步前端
    setImmediate(pumpSynth);
    return;
  }
  // 引擎 = 微软晓晓（默认）：晓晓合成 → 系统直出播放（不经浏览器，免点击解锁、刷新不掉线）
  const t0 = Date.now();
  try {
    // 分事件音色：该类事件配了专属音色（voiceDanmaku/voiceEnter/...）就用专属，否则跟随全局 voice
    const evVoiceKey = { danmaku: 'voiceDanmaku', enter: 'voiceEnter', gift: 'voiceGift', sc: 'voiceSC', guard: 'voiceGuard' }[item.kind];
    const itemVoice = (evVoiceKey && state.cfg[evVoiceKey]) || state.cfg.voice;
    const wav = await synthByEngine(item.text, itemVoice, item.kind);
    const cost = Date.now() - t0;
    if (!wav || wav.length < 200) throw new Error('音频数据异常(过小)');
    log('[TTS] ' + (state.lastEngine || '合成') + ' 完成:', item.text.slice(0, 20), cost + 'ms');
    // 浏览器已关 → 丢弃合成结果（不写文件不播放不发消息，wav 还在内存中无需清理）
    if (state.browserGone) {
      log('浏览器已关,合成结果丢弃:', item.text.slice(0, 20));
      return;
    }
    const vol = Math.max(0, Math.min(100, state.cfg.volume ?? 100)) / 100;
    // 前端状态先行（显示"正在念"），播放实际走系统扬声器
    sendClient({ type: 'speaking', text: item.text, kind: item.kind, uname: item.uname });
    if (vol <= 0) {
      log('音量0,跳过播放:', item.text.slice(0, 20));
      sendClient({ type: 'speakEnd' });
    } else {
      const final = vol < 1 ? scaleWav(wav, vol) : wav;
      const file = path.join(TMP_DIR, `tts_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.wav`);
      fs.writeFileSync(file, final);
      if (playWavFile(file)) {
        log('合成OK→系统播放:', item.text.slice(0, 20), (final.length / 1024).toFixed(0) + 'KB', vol * 100 + '%');
        musicDuck();   // 语音开口 → 音乐自动闪避
      } else {
        log('播放进程不可用,本地SAPI兜底念:', item.text.slice(0, 20));
        setTimeout(() => { try { fs.unlinkSync(file); } catch (e) { /* 忽略 */ } }, 1000);
        sapi.speak(item.text, { rate: speechRate(), volume: state.cfg.volume });
        sendClient({ type: 'sapi', text: item.text, engine: 'sapi' });
      }
    }
  } catch (e) {
    log('[TTS] 合成失败(' + (Date.now() - t0) + 'ms),启用本地SAPI兜底:', e.message);
    sapi.speak(item.text, { rate: speechRate(), volume: state.cfg.volume });
    sendClient({ type: 'sapi', text: item.text, engine: 'sapi' });
  } finally {
    state.lastSynthEnd = Date.now(); // 记录晓晓请求完成时间（连发节流基准，无论成败都记）
    state.synthesizing = false;
    sendClient({ type: 'queue', count: state.synthQueue.length }); // 推队列长度给前端
    setImmediate(pumpSynth);
  }
}

// ---------------- 进场合并限频（2秒窗口，防报菜名） ----------------
// 昵称超长截断：只朗读限制数的昵称（少爷要求不带省略号，如"李二狗"限制2→"李二"；TTS 实测不吞字，
// 截断纯为防止超长昵称拖慢单句朗读。当初"晓晓吞字"是受进场协议截断现象误导的错误结论，已废弃）
// 长度由前端"进场限制"配置（1-20，B站昵称上限20字；V2 协议实测 uname 给完整昵称，不再有7字截断，默认 20）
function truncateName(name) {
  const n = state.cfg.enterNameMax ?? 20;
  return (typeof name === 'string' && name.length > n) ? name.slice(0, n) : name;
}
function flushEnter() {
  state.enterTimer = null;
  if (!state.enterBuffer.length) return;
  const events = state.enterBuffer.splice(0);
  const names = [...new Set(events.map(e => truncateName(e.uname)))];
  let text;
  if (names.length >= 3) text = `${names.slice(0, 3).join('、')}等${names.length}人进入了直播间`;
  else if (names.length === 2) text = `${names[0]}和${names[1]}进入了直播间`;
  else text = `${names[0]}进入了直播间`; // 关注事件不经过这里（bufferEnter 已独立即时播报）
  pushSpeech(text, 'enter', names[0]);
}

function bufferEnter(ev) {
  if (!state.cfg.readEnter) return;
  if (state.cfg.onlyGuardEnter) return; // 只念大航海时普通进场全过滤
  // 关注事件独立即时播报（不跟进场 2 秒合并——感谢要趁热，且避免多人合并时被念成"进入直播间"）
  if (ev.msgType === 2) {
    if (state.cfg.readFollowing) fanAddRecent(ev.uid); // 关注事件叠加："仅朗读关注"下刚关注的用户立即能念
    pushSpeech(`感谢${truncateName(ev.uname)}关注了直播间`, 'enter', ev.uname);
    return;
  }
  state.enterBuffer.push(ev);
  if (!state.enterTimer) state.enterTimer = setTimeout(flushEnter, 2000);
}
// 清进场合并缓冲：stopAll（断开）和 connectRoom（换房间）共用，防旧会话/旧房间的进场定时器在新会话落地
function clearEnterBuffer() {
  if (state.enterTimer) { clearTimeout(state.enterTimer); state.enterTimer = null; }
  state.enterBuffer.length = 0;
}

// 礼物连击合并：同一用户同一礼物在 3 秒窗口内累计数量，窗口结束只念一次（防"1个小心心"刷屏）
function bufferGift(ev) {
  const key = `${ev.uid || ev.uname}|${ev.giftName}`;
  const cur = state.giftBuffer.get(key);
  if (cur) {
    cur.num += (ev.num || 1);
    cur.total += (ev.total || 0);
    clearTimeout(cur.timer);
  } else {
    state.giftBuffer.set(key, { uname: ev.uname, giftName: ev.giftName, num: ev.num || 1, total: ev.total || 0, timer: null });
  }
  const entry = state.giftBuffer.get(key);
  entry.timer = setTimeout(() => flushGift(key), 3000);
}
function flushGift(key) {
  const entry = state.giftBuffer.get(key);
  if (!entry) return;
  state.giftBuffer.delete(key);
  pushSpeech(`感谢${entry.uname}送出了${entry.num}个${entry.giftName}`, 'gift', entry.uname);
}

// ---------------- "仅朗读关注"：粉丝判定 ----------------
// 判定"发弹幕者是否关注了主播"没有单点关系接口可用（x/relation?fid= 返回的是"主播→观众"方向，反的——
// attribute 永远是"查询者(cookie持有者)对目标"的视角）。正确数据源 = 主播自己的粉丝列表 x/relation/fans。
// 策略（不逐条现查，避免每条弹幕都请求）：
//   1. 粉丝列表快照：惰性拉取 + TTL 刷新（有弹幕且快照过期才刷新，无人发弹幕不刷）。
//      TTL 越大 → 粉丝列表接口请求越少、越稳，但"取关后停止朗读"越慢。
//      当前 120s 保守档（少爷拍板：灵敏度非刚需，只有测试才反复取关，接口稳定优先）。
//   2. 关注事件叠加：收到 INTERACT_WORD_V2 msgType=2（"xxx关注了主播"）→ uid 临时入 fanRecent，
//      兜住"刚关注还没进下一轮快照"的窗口；快照刷新成功后清空（新快照已是全量真相）。
//      fanRecent 判定只认 FAN_TTL_MS 内的标记——即使快照刷新失败也不会让取关者被无限放行。
// 局限：粉丝数 > 快照上限(400) 时尾段粉丝可能漏判；cookie 过期/游客连接 → 查询失败一律不念（宁可少念）；
//       "取关→停止朗读"最坏延迟一个 TTL，取关后立刻发弹幕可能仍被旧快照放行一次（快照机制固有）
const FAN_TTL_MS = 120000;  // 粉丝列表快照有效期（毫秒，保守档：取关生效最迟 ~120s）
const FAN_MAX_PAGES = 8;    // 最多翻页（50人/页 → 上限400人）
let fanRefreshing = null;   // 进行中的刷新 Promise（串行防弹幕洪峰重复请求）
let fanGateChain = Promise.resolve(); // 弹幕放行判定队列（保序 + 复用同一刷新）
let lastFanSnapLog = 0;     // 快照成功打点限频（5分钟一条，诊断日志不刷屏）
function fanAddRecent(uid) {
  if (!uid) return;
  if (state.fanRecent.size >= 500) { // 防无限增长：清掉超 FAN_TTL_MS 的旧标记
    const now = Date.now();
    for (const [k, t] of state.fanRecent) if (now - t > FAN_TTL_MS) state.fanRecent.delete(k);
  }
  state.fanRecent.set(uid, Date.now());
}
async function fetchFanList(myUid) {
  // 翻页拉取粉丝列表 → Set(uid)；失败抛错由调用方降级（沿用旧快照）
  const ids = new Set();
  for (let pn = 1; pn <= FAN_MAX_PAGES; pn++) {
    const r = await fetch(`https://api.bilibili.com/x/relation/fans?vmid=${myUid}&pn=${pn}&ps=50`, {
      headers: {
        'User-Agent': BILI_UA,
        'Referer': `https://space.bilibili.com/${myUid}/fans`,
        'Accept': 'application/json, text/plain, */*',
        ...(state.lastCookie ? { 'Cookie': state.lastCookie } : {}),
      },
    });
    const j = await r.json();
    if (j.code !== 0) throw new Error('fans接口 code=' + j.code + ' ' + (j.message || ''));
    const list = (j.data && j.data.list) || [];
    list.forEach(u => { if (u && u.mid) ids.add(u.mid); });
    if (list.length < 50) break; // 翻到底了
  }
  return ids;
}
function ensureFanFresh() {
  // 快照新鲜直接返回；过期/缺失才刷新。并发调用共享同一 Promise（防重入）
  const now = Date.now();
  if (state.fanCache.ids && now - state.fanCache.ts < FAN_TTL_MS) return Promise.resolve();
  if (!fanRefreshing) {
    const myUid = state.myUid;
    fanRefreshing = (async () => {
      try {
        if (!myUid || !state.lastCookie) throw new Error('无主播身份/Cookie，请先登录连接');
        const ids = await fetchFanList(myUid);
        state.fanCache = { ids, ts: Date.now() };
        state.fanRecent.clear(); // 新快照=全量真相，清掉叠加窗口（刚关注者已含在列表则无影响）
        // 成功打点限频 5 分钟一条（诊断日志能直接看到"关注判定链路活着"，又不刷屏）
        if (Date.now() - lastFanSnapLog > 300000) {
          lastFanSnapLog = Date.now();
          log('[关注过滤] 粉丝快照刷新: ' + ids.size + ' 人 (TTL=' + FAN_TTL_MS + 'ms)');
        }
      } catch (e) {
        state.fanCache.ts = Date.now(); // 防失败后每条弹幕疯狂重试（等一个 TTL 后才再试）
        log('[关注过滤] 粉丝列表刷新失败(沿用旧快照):', e.message);
      } finally {
        fanRefreshing = null;
      }
    })();
  }
  return fanRefreshing;
}
// 单条弹幕判定：确认发送者 uid 在粉丝列表 或 一个 TTL 内刚关注过 → true 放行
function gateFollowing(ev) {
  return ensureFanFresh().then(() => {
    if (!state.myUid || !state.lastCookie) return false; // 无主播身份 → 不念
    const ids = state.fanCache.ids;
    if (ids && ids.has(ev.uid)) return true; // 在粉丝列表快照里
    // 关注事件叠加兜底：只认 FAN_TTL_MS 内的标记——取关后即使快照刷新失败，
    // 残留标记超一个 TTL 即失效，不会导致取关者被无限放行（原实现 2h 残留是隐藏 bug）
    const recentTs = state.fanRecent.get(ev.uid);
    if (recentTs && Date.now() - recentTs < FAN_TTL_MS) return true;
    return false;
  });
}

// ---------------- 事件 -> 朗读文本 ----------------
// B 站对 uid=0 匿名推送用户的昵称截断格式：X***（首字+多个星号）—— 少爷要求直接过滤
// 正常用户昵称极少带星号，且"首字+多星号"的模式只在 B 站匿名截断中出现
function isPrivateUname(name) {
  return typeof name === 'string' && /^[^\s*]\*+$/.test(name);
}
// 清洗 B 站特殊昵称/文案格式（<%xxx%> 会把 < % > 符号都念出来）—— 保留纯文字
// 处理：1) <%xxx%> 包裹 → xxx  2) <...> 任何 HTML 标签剥掉  3) 残留孤立 < > % 剥掉
function cleanName(name) {
  if (typeof name !== 'string') return name;
  return name
    .replace(/<%([^%]+)%>/g, '$1')   // <%花吹_花落%> → 花吹_花落
    .replace(/<[^>]*>/g, '')          // <font> <svg> 等 HTML 标签全部剥掉
    .replace(/[<>%]/g, '')            // 残留孤立符号
    .trim();
}
function handleEvent(ev) {
  // ★健康度计数（必须在所有过滤之前）★
  // 用户最容易卡在"连上了却一条弹幕都没有"：到底是房间太冷清，还是程序坏了？
  // 这里统计的是"协议层真实收到的东西"，和后面各种朗读/屏蔽过滤无关，配合面板展示即可一眼判断。
  try {
    state.dmStats.total++;
    state.dmStats.lastTs = Date.now();
    state.dmStats.lastType = ev.type;
    if (ev.type === 'danmaku') state.dmStats.danmaku++;
  } catch (e) { /* 忽略 */ }
  if (process.env.DM_DEBUG) log('事件:', ev.type, '|', ev.uname, '|', ev.text || ev.giftName || '');
  // 统一清洗昵称和文案（<%xxx%> → xxx），避免朗读把符号念出来
  if (ev.uname) ev.uname = cleanName(ev.uname);
  if (ev.text) ev.text = cleanName(ev.text);
  // 隐私昵称（X*** 格式）→ 不推 event 消息也不朗读，避免 B 站匿名版污染事件日志和双通道重复
  if (ev.uname && isPrivateUname(ev.uname)) {
    if (process.env.DM_DEBUG) log('[handleEvent] 隐私昵称过滤:', ev.uname, '|', (ev.text || '').slice(0, 20));
    return;
  }
  // 浏览器已关：不推 event 消息（避免静默事件进事件日志误导用户），但内部朗读判定仍走（pushSpeech 会再次拦）
  const pushEvent = () => {
    if (state.browserGone) {
      if (process.env.DM_DEBUG) log('[handleEvent] 浏览器已关,事件不入事件日志:', ev.type, (ev.text || ev.uname || '').slice(0, 20));
    } else {
      sendClient({ type: 'event', ev }); // 嵌套传递，避免 ev.type 覆盖外层 type
      // 事件日志落盘（save/events.log，3 天滚动）
      try {
        const detail = ev.type === 'danmaku' ? `${ev.uname}：${ev.text}`
          : ev.type === 'gift' ? `${ev.uname} 送出 ${ev.num} 个 ${ev.giftName}`
          : ev.type === 'superchat' ? `${ev.uname} 醒目留言：${ev.text}`
          : ev.type === 'enter' ? (ev.msgType === 2 ? `${ev.uname} 感谢关注直播间` : `${ev.uname} 进场`)
          : ev.type === 'effect_enter' ? `${ev.uname} 特效进场`
          : ev.type === 'welcome' || ev.type === 'guard' ? `${ev.uname} 大航海`
          : `${ev.uname || ev.text || ''}`;
        appendEventLog(`[${new Date().toLocaleString('zh-CN', { hour12: false })}] [${ev.type}] ${detail}`);
      } catch (e) { /* 日志组装失败忽略 */ }
    }
  };
  // 弹幕特殊：先过 shouldSpeak 再决定是否显示事件（被拦截的弹幕不进事件日志，避免"发一个显示俩个"）
  if (ev.type === 'danmaku') {
    // ★点歌指令拦截：必须在朗读相关过滤之前★
    // 理由：点歌是独立功能，不该因为「关掉朗读」「仅朗读粉丝牌」「防刷屏窗口」就失效。
    // 处理完直接 return —— 指令弹幕本身不朗读，只朗读执行结果（否则观众会听到"点歌光年之外"）
    if (state.cfg.musicEnabled && handleMusicCommand(ev, pushEvent)) return;
    if (!state.cfg.readDanmaku) { if (process.env.DM_DEBUG) log('[danmaku] 被 readDanmaku 开关拦截'); return; }
    // 过滤空弹幕（开关开启时：纯空白/空文本跳过）
    if (state.cfg.filterEmptyDanmaku && !String(ev.text || '').trim()) {
      if (process.env.DM_DEBUG) log('[danmaku] 被空弹幕过滤');
      return;
    }
    // 过滤只有表情的弹幕（开关开启时：[大哭][流汗] 或纯 emoji 占满跳过）
    if (state.cfg.filterEmojiDanmaku && isOnlyEmoji(ev.text)) {
      if (process.env.DM_DEBUG) log('[danmaku] 被表情弹幕过滤:', String(ev.text).slice(0, 20));
      return;
    }
    // 仅朗读粉丝牌/房管（开关开启：没戴本直播间粉丝牌(hasMedal)又不是房管(isAdmin)的弹幕跳过。
    // 舰长/提督/总督上舰必有粉丝牌 → hasMedal=true 自动包含；不依赖 B站弹幕里不存在的"关注"字段）
    if (state.cfg.readFollowOnly && !(ev.isAdmin || ev.hasMedal)) {
      log('[danmaku] 被"仅朗读粉丝牌/房管"拦截:', ev.text);
      return;
    }
    if (isBlocked(ev.text)) { log('[danmaku] 被屏蔽词拦截:', ev.text); return; }
    // 字数限制：只算弹幕文本（不含"xxx说："昵称前缀），超长弹幕跳过不念
    if (ev.text.length > state.cfg.maxTextLength) {
      log('[danmaku] 字数超限跳过:', ev.text.length, '/', state.cfg.maxTextLength, '|', ev.text.slice(0, 20));
      return;
    }
    const skip = shouldSpeak(ev.text, ev.uname, ev.uid, ev.time);
    if (skip === 'dedup') {
      // 双通道去重（协议层自动，B站把同一条弹幕从 WS 和 gethistory 各推一次）——静默不显示不打扰
      if (process.env.DM_DEBUG) log('[danmaku] 双通道去重拦截(静默):', ev.text);
      return;
    }
    if (skip === 'antispam') {
      // 防刷屏窗口拦截（用户设置生效）→ 通知前端显示（让拦截可见）
      sendClient({ type: 'suppressed', reason: '防刷屏', text: ev.text, uname: ev.uname });
      log('[danmaku] 被防刷屏拦截:', ev.text);
      return;
    }
    // 通过过滤：显示事件 + 朗读（抽成函数，供"仅朗读关注"异步判定放行后复用同一路径）
    const finishDanmaku = () => {
      pushEvent();
      if (process.env.DM_DEBUG) log('[danmaku] 通过过滤，进入朗读:', ev.text);
      pushSpeech(state.cfg.readUsername ? `${ev.uname}说：${ev.text}${state.cfg.tailWord || ''}` : ev.text + (state.cfg.tailWord || ''), 'danmaku', ev.uname);
    };
    // 仅朗读关注（开启时：弹幕先进判定队列，确认发送者关注了你才放行朗读——首条会触发粉丝列表拉取，有延迟）
    if (state.cfg.readFollowing) {
      const sid = state.sessionId; // 捕获当前会话代数：判定在飞期间断开/换房间（代数+1）→ 落地直接丢弃，防旧会话弹幕在新会话出声
      fanGateChain = fanGateChain.then(() => gateFollowing(ev)).then(ok => {
        if (sid !== state.sessionId) { if (process.env.DM_DEBUG) log('[danmaku] 会话已切换，丢弃在飞判定:', ev.text); return; }
        if (ok) finishDanmaku();
        else log('[danmaku] 被"仅朗读关注"拦截:', ev.text);
      }).catch(e => log('[danmaku] 关注判定异常(拦截):', e.message));
      return;
    }
    finishDanmaku();
    return;
  }
  // 非弹幕事件：直接显示（实时数据事件 online/like_*/watched 不入事件日志——不是事件是状态）
  if (!['online', 'like_click', 'like_update', 'watched'].includes(ev.type)) pushEvent();
  switch (ev.type) {
    case 'enter':
      bufferEnter(ev);
      break;
    case 'online':
      // 在线人数实时更新（B 站 ws 推送，开播时准；不打断、不读、不入事件日志）
      sendClient({ type: 'onlineUpdate', count: ev.count });
      break;
    case 'like_click':
      // 本场新增点赞数（从连接开始累计，B 站 ws 推 V3_CLICK）
      state.likeCounter = (state.likeCounter || 0) + ev.count;
      sendClient({ type: 'likeUpdate', count: state.likeCounter });
      break;
    case 'like_update':
      // 累计点赞数（B 站 ws 推 V3_UPDATE，带总数）
      sendClient({ type: 'likeUpdate', count: ev.count, total: true });
      break;
    case 'watched':
      // 看过人数变化（B 站 ws 推 WATCHED_CHANGE，data.text 是看过人数字符串）
      sendClient({ type: 'viewUpdate', count: ev.count });
      break;
    case 'welcome':
    case 'guard': {
      if (!state.cfg.readGuard) return;
      const gn = ev.guardName || (ev.guardLevel === 1 ? '总督' : ev.guardLevel === 2 ? '提督' : '舰长');
      pushSpeech(`欢迎${ev.uname}上${gn}！`, 'guard', ev.uname);
      break;
    }
    case 'effect_enter':
      // 特效进场并入普通进场合并（统一"xxx进入了直播间"格式 + 2秒合并限频防报菜名）
      // 之前直接读 B 站 copy_writing（"xxx 来了"）——格式不统一且高频刷屏
      bufferEnter(ev);
      break;
    case 'gift': {
      if (!state.cfg.readGift) return;
      if (ev.total < (state.cfg.giftThreshold || 0)) return;
      bufferGift(ev); // 连击合并：同一用户同一礼物 3 秒窗口累计，只念一次
      break;
    }
    case 'superchat': {
      if (!state.cfg.readSC) return;
      if (ev.price < (state.cfg.scThreshold || 0)) return;
      pushSpeech(`${ev.uname}留言：${ev.text}`, 'sc', ev.uname);
      break;
    }
  }
}

// ---------------- 连接/断开 ----------------
/**
 * ★v5.6 C3★ Cookie 身份指纹：只取决定「以谁的身份连」的两个字段。
 *
 * 为什么需要它：复用连接的判断原来只看「房间号相同 + 连接还活着」，而那段代码在
 * Cookie 处理**之前**。于是游客态连着的时候扫码登录成功 → 前端带新 Cookie 再连同房间
 * → 直接命中「复用」分支 → state.lastCookie / B站音源 Cookie / WS 认证包全都不更新，
 * 表现是「看着登录成功了，其实还是游客」（弹幕还是 X*** 匿名，无损档也解不开）。
 *
 * 规范化后再比：SESSDATA / DedeUserID 的顺序、前后空格、多余分号都不会造成误判。
 * 只返回内部用的指纹，**绝不进日志**（SESSDATA 是登录凭证）。
 */
function cookieFingerprint(cookie) {
  const s = String(cookie || '');
  if (!s.trim()) return 'guest';
  const pick = (k) => {
    const m = s.match(new RegExp('(?:^|[;,]\\s*)' + k + '=([^;,]*)'));
    return m ? m[1].trim() : '';
  };
  const uid = pick('DedeUserID');
  const sess = pick('SESSDATA');
  if (!uid && !sess) return 'guest';
  return uid + '|' + sess;
}

async function connectRoom(roomId, cookie) {
  // ★★v5.6 C4：接入代次（generation）避免并发重入互踩★★
  // connectRoom 里有多个 await 挂起点（ensureBuvid / startHistoryPoll / refreshRoomStats）。
  // 两次调用并发时（扫码后自动 connect 撞上手动点连接、快速连点换房、断线自动重连撞手动）：
  //   · 第二次进来时 state.danmaku 还是第一次刚赋的值 → 复用判断算错
  //   · 第一次 await 回来后继续往下走，把第二次建的连接**覆盖**掉 →
  //     那个连接没有引用可 close，**旧房间的弹幕继续经 handleEvent 被念出来**
  //   · historyTimer / roomStatsTimer 也各泄漏一份
  // 不采用「互斥锁直接拒绝第二次」：并发时第二次往往是**合法的新意图**（扫码后的自动连接），
  // 该让最新的那次赢，旧的自己收摊。
  const mySeq = ++state.connectSeq;
  const stale = () => mySeq !== state.connectSeq;

  // 已有同房间连接时直接复用（防止前端自动重连杀掉保留中的 B站连接）
  // 【必须同时确认连接还活着】历史 bug：原来只看"房间号相同"就复用，于是 Cookie 失效(1006)
  // 之后连接已经死了、但 state.danmaku 对象还留着 → 前端每次重连都命中"复用"分支，
  // 服务端还回一个假的 state:'connected'，结果页面显示已连接、实际一条弹幕都收不到，且永远不重建。
  // running=true 覆盖"已连接"和"正在退避重连中"两种活着的情况；
  // running=false（cookie_invalid / 已 close）则必须真正重建连接。
  const connAlive = state.danmaku && state.danmaku.inputRoomId === roomId
    && (state.danmaku.running === true || state.danmaku.connected === true);
  // ★v5.6 C3★ 复用还必须确认「登录态没变」（见 cookieFingerprint 注释）。
  // 游客↔登录、或换了账号，都必须重建连接，否则扫码白扫。
  const wantFP = cookieFingerprint(cookie);
  const haveFP = cookieFingerprint(state.lastCookie);
  const identityChanged = wantFP !== haveFP;
  if (connAlive && !identityChanged) {
    log('已有同房间连接且登录态未变，复用不重建');
    await startHistoryPoll(roomId);
    if (stale()) { log('[来源] connectRoom 已被更新的调用取代（复用分支），放弃'); return; }
    sendClient({ type: 'status', state: 'connected', msg: '已连接(B站连接复用)' });
    return;
  }
  if (connAlive && identityChanged) {
    log('[来源] 登录态已变化（' + (haveFP === 'guest' ? '游客' : '已登录')
      + ' → ' + (wantFP === 'guest' ? '游客' : '已登录') + '），必须重建弹幕连接而不是复用');
  }
  // 先校验房间号再动旧连接（原来先关旧连接后校验——清空房间号点连接会误杀现有连接）
  if (!roomId) { sendClient({ type: 'error', msg: '请输入房间号' }); return; }
  // 切换房间：先停旧轮询、再关旧连接（顺序很重要——防止旧轮询在窗口期继续朗读旧房间弹幕）
  if (state.danmaku) { log('[来源] connectRoom 关闭旧连接'); stopHistoryPoll(); state.danmaku.close(); state.danmaku = null; }
  // 清旧房间元数据定时器（防泄漏：不清理的话旧 timer 引用被新赋值覆盖，会永远清不掉并继续推旧房间数据）
  if (state.roomStatsTimer) { clearInterval(state.roomStatsTimer); state.roomStatsTimer = null; }
  if (state.dmStatsTimer) { clearInterval(state.dmStatsTimer); state.dmStatsTimer = null; }
  // 换房间 = 新会话：清旧房间进场合并缓冲 + 会话代数 +1（在飞的"仅朗读关注"判定落地后丢弃，防旧房间弹幕念进新房间）
  clearEnterBuffer();
  state.sessionId++;
  sendClient({ type: 'status', state: 'connecting', msg: '正在连接...' });
  // 登录 Cookie 自动补全 buvid 指纹（B站弹幕服务器要求 Cookie 含 buvid）
  let fullCookie = cookie || '';
  if (fullCookie) {
    const buvid = await ensureBuvid();
    // ★v5.6 C4★ await 回来先确认自己没被取代：ensureBuvid 是网络请求，
    // 耗时不确定，这期间完全可能有第二次 connectRoom 进来。
    if (stale()) { log('[来源] connectRoom 已被更新的调用取代（buvid 阶段），放弃本次'); return; }
    if (buvid && !fullCookie.includes('buvid3=')) fullCookie = fullCookie + '; ' + buvid;
    // 打印 Cookie 字段名（不泄露值）用于排障
    const names = fullCookie.split(';').map(p => p.split('=')[0].trim()).filter(Boolean);
    log('连接Cookie字段:', names.join(','));
    state.lastCookie = fullCookie; // 暂存供认证调试
    state.myUid = parseInt((fullCookie.match(/DedeUserID=(\d+)/) || [])[1] || '0', 10); // 主播自身uid（"仅朗读关注"查粉丝列表用）
    state.fanCache = { ids: null, ts: 0 }; state.fanRecent.clear(); // 新连接身份变化 → 粉丝快照作废重取
  } else {
    // 切游客/清空 Cookie：清掉旧身份（否则"仅朗读关注"会用旧账号粉丝列表判定，全错）
    state.lastCookie = '';
    state.myUid = 0;
    state.fanCache = { ids: null, ts: 0 };
    state.fanRecent.clear();
  }
  // ★把 Cookie 同步给 B 站音源（v5.4.x 修 bug）★
  // 原来 BiliMusic 读的是 state.cfg.cookie，而那个字段从来没被赋过值 → 永远游客态，
  // 面板填了大会员 Cookie 也拿不到无损档。游客态实测最高只给 192K AAC（251kbps）。
  if (biliMusic) {
    const had = !!biliMusic.cookie;
    biliMusic.setCookie(fullCookie);
    if (!!fullCookie !== had) {
      log(fullCookie
        ? '[online] B站音源已带入登录 Cookie（大会员可解锁无损档，普通号也会给更高默认档）'
        : '[online] B站音源回到游客态（最高 192K AAC）');
    }
  }
  const inst = new BiliDanmaku({
    roomId,
    cookie: fullCookie,
    onLog: (m) => log('[bili]', m),
    onEvent: handleEvent,
    onStatus: (s) => {
      log('状态:', s.state, s.msg || '');
      sendClient({ type: 'status', ...s });
    },
    onError: (e) => {
      log('错误:', e.message);
      sendClient({ type: 'error', msg: e.message });
    },
  });
  state.danmaku = inst;
  inst.connect();
  // 启动 gethistory 补漏轮询（WebSocket 收不全时靠它补全弹幕）
  await startHistoryPoll(roomId);
  // ★v5.6 C4★ 建连后收摊检查。为什么只关连接、不动 historyTimer：
  // historyTimer 是全局单例，被更新的那次调用会自己重置它；在这里 stopHistoryPoll()
  // 反而会把最新那次刚建好的轮询杀掉。
  if (stale()) {
    log('[来源] connectRoom 已被更新的调用取代（建连后），关闭本次连接并退出');
    try { inst.close(); } catch (e) { /* 忽略 */ }
    if (state.danmaku === inst) state.danmaku = null;
    return;
  }
  // 拉取并定时刷新直播间元数据（在线/看过/赞）
  await refreshRoomStats(fullCookie, roomId);
  if (stale()) {
    log('[来源] connectRoom 已被更新的调用取代（元数据阶段），关闭本次连接并退出');
    try { inst.close(); } catch (e) { /* 忽略 */ }
    if (state.danmaku === inst) state.danmaku = null;
    // 同样不动 roomStatsTimer：最新那次会自己重设，这里清会误杀它
    return;
  }
  state.roomStatsTimer = setInterval(() => refreshRoomStats(fullCookie, roomId), 30000);
  // 健康度推送：连接建立时清零统计，之后每 5 秒推一次
  // 面板据此显示「已监听 X 分钟 · 收到 N 条弹幕 · 最后一条多久前」，
  // 让"房间冷清"和"程序坏了"一眼可辨（这是用户最容易误判的地方）
  state.dmStats = { danmaku: 0, total: 0, lastTs: 0, lastType: '' };
  state.dmStatsSince = Date.now();
  if (state.dmStatsTimer) { clearInterval(state.dmStatsTimer); state.dmStatsTimer = null; }
  const pushDmStats = () => {
    sendClient({
      type: 'dmStats',
      danmaku: state.dmStats.danmaku,
      total: state.dmStats.total,
      lastAgoMs: state.dmStats.lastTs ? Date.now() - state.dmStats.lastTs : -1,
      lastType: state.dmStats.lastType,
      onlineSec: Math.floor((Date.now() - state.dmStatsSince) / 1000),
    });
  };
  pushDmStats();
  state.dmStatsTimer = setInterval(pushDmStats, 5000);
}
async function refreshRoomStats(cookie, roomId) {
  const stats = await fetchRoomStats(cookie, roomId);
  if (process.env.DM_DEBUG) log('房间元数据:', JSON.stringify(stats));
  sendClient({ type: 'roomStats', stats });
}

// 【断开=全停】统一清理：清合成队列 + SAPI 内部队列 purge + PURGE 打断播放 + 关 B站连接 + 停轮询 + 清游标/去重/礼物缓冲。
// 两处断开入口（disconnectRoom 主动断开 / ws close 浏览器断开）共用，防改一处漏一处（历史教训：SAPI 清理被两处同时漏了）
function stopAll(reason) {
  const dropped = state.synthQueue.length;
  state.synthQueue = [];
  // 清节流等待定时器（v4.2）：断开后旧定时器不该再触发 pump，防跨会话残留
  if (state.pumpTimer) { clearTimeout(state.pumpTimer); state.pumpTimer = null; }
  state.sessionId++; // 会话代数 +1：在飞的"仅朗读关注"异步判定落地后比对，旧会话事件直接丢弃
  sapi.purge(); // SAPI 引擎内部队列也清（否则断开后"系统内置"引擎继续念已入队文本）
  if (player && player.stdin && player.stdin.writable) {
    try { player.stdin.write('__PURGE__\n'); } catch (e) { /* 忽略 */ }
  }
  if (state.danmaku) { log('[来源] ' + reason + ' 关闭连接'); state.danmaku.close(); state.danmaku = null; }
  stopHistoryPoll();
  historyLastTs = '';
  recentByTime.clear(); // 断开即清空去重状态——重新连接后全新开始（防旧房间去重污染新房间）
  recentByUser.clear();
  // 清礼物连击合并缓冲（清掉所有 pending 的 setTimeout，防断开后 3 秒还 flush 播报）
  for (const [, g] of state.giftBuffer) clearTimeout(g.timer);
  state.giftBuffer.clear();
  // 清进场合并缓冲（礼物缓冲的兄弟，之前漏了——防"断开→2秒内快速重连"把上一会话进场念出来）
  clearEnterBuffer();
  state.likeCounter = 0; // 本场点赞计数随会话结束归零（防跨会话/换房间累计）
  if (state.roomStatsTimer) { clearInterval(state.roomStatsTimer); state.roomStatsTimer = null; }
  if (state.dmStatsTimer) { clearInterval(state.dmStatsTimer); state.dmStatsTimer = null; }
  sendClient({ type: 'dmStats', danmaku: 0, total: 0, lastAgoMs: -1, lastType: '', onlineSec: 0, stopped: true });
  // 音乐也一起停（保持"断开=全停"的一致语义：断开后不该还有音乐在响、还有队列等着播）
  if (musicService) {
    try { musicService.stop(); } catch (e) { log('[music] 断开时停止失败:', e.message); }
  }
  log(reason + ' 已全停（队列:' + dropped + '条 + PURGE + 关连接 + 清游标）');
}

function disconnectRoom() {
  state.browserGone = true; // 断开 = 静默（防止断开后到 ws.close 前的窗口期新弹幕被播）
  stopAll('disconnectRoom');
  sendClient({ type: 'status', state: 'disconnected', msg: '已断开' });
}

// ---------------- gethistory 弹幕补漏（B站对未开播/小直播间 WebSocket 推送不全，历史接口 100% 完整） ----------------
let historyTimer = null;
let historyLastTs = '';   // 游标：已处理到的最新 timeline（防止旧弹幕重复念）
let historyPolling = false; // 防重入

const recentByTime = new Map(); // text|sendtime -> 时间戳（3秒窗口防 WS+gethistory 双通道，**永远启用**）
const recentByUser = new Map(); // text|uid -> 时间戳（dedupWindowMs 窗口防同用户刷屏）
// 定期清理过期去重记录（防 Map 无限增长内存泄漏）——每 5 分钟清一次。
// 【修复】清理基准必须按各自窗口分：recentByTime 是 3 秒双通道窗口；recentByUser 是防刷屏窗口
// （dedupWindowMs 默认 30 秒、最大 999 秒）。若统一按 10 秒清，防刷屏窗口 >10 秒的记录会被提前删除 → 防刷屏失效
setInterval(() => {
  const timeCut = Date.now() - 4000; // 双通道：3 秒窗口 + 1 秒余量
  for (const [k, t] of recentByTime) if (t < timeCut) recentByTime.delete(k);
  const userCut = Date.now() - Math.max(3000, state.cfg.dedupWindowMs || 0) - 1000; // 防刷屏窗口 + 1 秒余量
  for (const [k, t] of recentByUser) if (t < userCut) recentByUser.delete(k);
}, 300000).unref();

// 返回：'dedup'=双通道去重（协议层自动，静默不显示）、'antispam'=防刷屏（用户设置，显示🚫）、null=通过
function shouldSpeak(text, uname, uid, time) {
  const now = Date.now();
  // 通道1：双通道去重（基于 B 站 sendtime——同一条弹幕 WS 和 gethistory 绝对一致）
  // 这一层不受防刷屏开关影响，**永远拦截双通道重复**（这是 B 站协议造成的固有问题，跟用户意愿无关）
  if (time) {
    const tKey = text + '|' + time;
    const lastT = recentByTime.get(tKey);
    if (lastT && now - lastT < 3000) return 'dedup'; // 3秒内同 text+同 sendtime = 同一条弹幕被双推
    recentByTime.set(tKey, now);
  }
  // 通道2：防刷屏（受 dedupWindowMs 控制，0=关）
  // 即使没传 time（兜底用 Date.now），仅当 uid 有效时启用
  if (uid) {
    const uKey = text + '|' + uid;
    const lastU = recentByUser.get(uKey);
    const window = state.cfg.dedupWindowMs || 0;
    if (window > 0 && lastU && now - lastU < window) return 'antispam'; // 窗口内同用户同内容不重念
    if (window > 0) recentByUser.set(uKey, now);
  }
  return null;
}

// 拉取 gethistory 弹幕列表（公共：pollHistory 轮询 + startHistoryPoll 建游标共用，避免两处重复 fetch 逻辑）
async function fetchHistory(roomId) {
  const r = await fetch(`https://api.live.bilibili.com/xlive/web-room/v1/dM/gethistory?roomid=${roomId}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36', 'Referer': `https://live.bilibili.com/${roomId}` }
  });
  const j = await r.json();
  if (j.code !== 0 || !j.data) return [];
  const all = [...(j.data.room || []), ...(j.data.admin || [])];
  all.sort((a, b) => (a.timeline || '').localeCompare(b.timeline || ''));
  return all;
}

async function pollHistory(roomId) {
  if (historyPolling) return;
  historyPolling = true;
  try {
    const all = await fetchHistory(roomId);
    // 房间校验：fetch 期间用户可能已断开/切换房间——丢弃旧房间的 in-flight 结果，避免"断开后还读断开前弹幕"
    const currentRoom = state.danmaku ? state.danmaku.inputRoomId : null;
    if (currentRoom !== roomId) {
      log('[pollHistory] 房间已变化(' + roomId + '→' + (currentRoom || '无') + ')，丢弃结果');
      return;
    }
    if (!all.length) return;
    // 游标去重：只处理比已处理到的时间更新的弹幕（避免最近10条滚动窗口里旧弹幕反复念）
    const newMsgs = all.filter(m => m && m.text && (!m.timeline || m.timeline > historyLastTs));
    if (!newMsgs.length) return;
    historyLastTs = newMsgs[newMsgs.length - 1].timeline || historyLastTs;
    // 注意：这里不再调 shouldSpeak——handleEvent 里统一去重（否则 double-check 会把刚 set 的 key 立刻拦截）
    for (const m of newMsgs) {
      // 把 B 站 timeline 字符串 "2026-08-28 16:43:06" 解析为秒级时间戳，与 WS 路径的 sendtime 对齐做跨通道去重
      const time = m.timeline ? Math.floor(new Date(m.timeline.replace(/-/g, '/')).getTime() / 1000) : 0;
      handleEvent({ type: 'danmaku', uid: m.uid, uname: m.nickname || '观众', text: m.text, time, ts: Date.now() });
    }
  } catch (e) { /* 轮询失败忽略，下轮再试 */ } finally {
    historyPolling = false;
  }
}

async function startHistoryPoll(roomId) {
  stopHistoryPoll();
  historyLastTs = '';
  // 独立建游标（不依赖 historyPolling 锁——旧房间 poll in-flight 时，若走 pollHistory 建游标会被挡，
  // 游标建失败 → 定时器首轮读到"打开前的旧弹幕"。独立 fetch 直接取最新 timeline 建游标，稳）
  try {
    const all = await fetchHistory(roomId);
    if (all.length) {
      const maxTs = all[all.length - 1].timeline || ''; // fetchHistory 已按 timeline 排序，最后一条最新
      historyLastTs = maxTs;
      if (process.env.DM_DEBUG) log('历史游标建立:', maxTs);
    }
  } catch (e) { /* 建游标失败忽略，定时器首轮会重新建 */ }
  // 3 秒轮询（v4.1 从原来的 1.5 秒放宽）：
  //   · gethistory 是 B 站非官方接口，1.5s = 2400 次/小时、挂整天 5.76 万次，有被风控的风险
  //   · 它只是「补漏」通道（实测对热门房间也返回空，不可靠），主通道是 WebSocket
  //   · 3s = 1200 次/小时（减半），补漏延迟从约 2 秒变 3.5 秒，感知上几乎无差别
  historyTimer = setInterval(() => pollHistory(roomId), 3000);
  pollHistory(roomId); // 启动后立即拉一次（从游标之后的新弹幕开始读）
}

function stopHistoryPoll() {
  if (historyTimer) { clearInterval(historyTimer); historyTimer = null; }
}

// ---------------- HTTP 静态服务 ----------------
const PUBLIC_DIR = path.join(__dirname, 'public');
const FONTS_DIR = path.join(PUBLIC_DIR, 'fonts'); // 用户自定义弹幕字体（.ttf/.otf）存放目录
try { fs.mkdirSync(FONTS_DIR, { recursive: true }); } catch (e) { /* 忽略 */ }

// ★v5.6 安全 A4/A6★ HTTP 敏感接口统一口令门槛：本机放行，远端要求请求头 `X-Panel-Key`
// （与 WS 同一份口令）。P2-3 起**不再接受 URL 里的 `?pwd=`** —— 那条会让口令留在浏览器历史。
// 为什么有必要：server.listen 监听 0.0.0.0，同一 WiFi 任何设备都能 POST 上传字体（撑磁盘）、
// 开关透明窗（弹窗骚扰）、导出诊断日志（读完整弹幕历史+环境信息）。WS 写操作有 PANEL_OP_TYPES
// 门槛，HTTP 这些却裸奔 —— 同一个漏洞在两条通道上。没设口令时远端一律拒绝（安全默认）。
function httpOpAllowed(req) {
  const ip = (req.socket && req.socket.remoteAddress) || '';
  if (isLocalAddress(ip)) return true;
  const pwd = String(state.cfg.musicOpPassword || '');
  if (!pwd) return false;
  // ★口令改走自定义请求头，不再走 URL query（P2-3）★
  // 原来用 `?pwd=xxx`：口令会实实在在留在浏览器历史、书签、Referer 和代理日志里，
  // 随便谁瞄一眼地址栏或下拉历史就看见了。改成请求头 `X-Panel-Key` 后，
  // 这些地方全都看不到它，只有服务端能读到。
  // ★必须 decodeURIComponent（中文口令的命门）★ HTTP 头的值只能是 ASCII/Latin-1，
  // 前端直接把中文口令塞进来会被 fetch 当场拒绝（TypeError: Invalid character in
  // header content），等于用户设了中文口令之后所有远端操作全废。所以前端统一
  // encodeURIComponent 后再放，这里解回来比对。ASCII 口令编码前后一模一样，天然兼容。
  const raw = String((req.headers && req.headers['x-panel-key']) || '');
  if (!raw) return false;
  let got = raw;
  try { got = decodeURIComponent(raw); } catch (e) { got = raw; }   // 非法转义就按原样比，不静默放行
  return got === pwd;
}
function httpDenied(res) {
  res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ ok: false, denied: true, msg: '远端操作需要正确口令' }));
}

const server = http.createServer(async (req, res) => {
  // ★v5.6 安全 A1★ decodeURIComponent 必须包异常边界：GET /% 这类非法转义序列抛 URIError，
  // async 回调 reject → Node 默认 unhandledRejection=throw → 一条裸 TCP 请求就能打挂整个进程。
  let urlPath;
  try {
    urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  // 音色表（单一数据源 voices.json / voices.azure.json，经对应 lib 加载）
  // 前端启动/切换引擎时拉取：?engine=azure 返回 Azure 表（48+，含四川/河南/山东/广西/东北/吴语/粤语），
  // 不加参数或 engine=edge 返回 Edge 表（14 个免费音色）
  if (urlPath === '/api/voices') {
    const qs = (req.url || '').split('?')[1] || '';
    const m = qs.match(/(?:^|&)engine=([a-z]+)/);
    const which = m ? m[1] : 'edge';
    const table = which === 'azure' ? azure.VOICES : edge.VOICES;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(Object.keys(table)));
    return;
  }

  // 自定义弹幕字体列表：扫描 public/fonts/ 下的 .ttf/.otf，返回 [{file,family}]（family=文件名去扩展名）
  if (urlPath === '/api/fonts') {
    try {
      const list = [];
      if (fs.existsSync(FONTS_DIR)) {
        for (const f of fs.readdirSync(FONTS_DIR)) {
          if (/\.(ttf|otf)$/i.test(f)) list.push({ file: f, family: f.replace(/\.(ttf|otf)$/i, '') });
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(list));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify([]));
    }
    return;
  }

  // 上传自定义字体：前端 FileReader 读 base64 后 POST {name:'xxx.ttf', data:'base64...'}，写入 public/fonts/
  // ★v5.6 安全 A6★ 写盘接口加口令门槛：不拦的话局域网可反复上传撑爆磁盘
  if (urlPath === '/api/upload-font' && req.method === 'POST') {
    if (!httpOpAllowed(req)) return httpDenied(res);
    const chunks = [];
    let size = 0;
    let responded = false;
    const sendErr = (code, msg) => {
      if (responded) return;
      responded = true;
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, msg }));
    };
    req.on('data', c => {
      size += c.length;
      if (size > 40 * 1024 * 1024) { // 单字体上限约 30MB（base64 膨胀后 ~40MB）
        sendErr(413, '字体文件过大（上限约 30MB）');
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (responded) return;
      try {
        const obj = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const name = String(obj.name || '').replace(/[\\/:*?"<>|\r\n]/g, '_').trim();
        if (!name || !/\.(ttf|otf)$/i.test(name)) return sendErr(400, '仅支持 .ttf / .otf 字体文件');
        if (!obj.data) return sendErr(400, '未收到字体数据');
        const buf = Buffer.from(obj.data, 'base64');
        if (!buf.length) return sendErr(400, '字体数据为空');
        fs.mkdirSync(FONTS_DIR, { recursive: true });
        fs.writeFileSync(path.join(FONTS_DIR, name), buf);
        log('上传自定义字体: ' + name + ' (' + Math.round(buf.length / 1024) + 'KB)');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, file: name, family: name.replace(/\.(ttf|otf)$/i, '') }));
        sendClient({ type: 'fonts-updated' }); // 通知已打开的透明窗/OBS 重新加载 @font-face，新字体无需重开即生效
      } catch (e) {
        sendErr(400, '上传失败: ' + e.message);
      }
    });
    return;
  }

  // 系统已装字体：读 Windows 注册表（HKLM/HKCU Fonts），清理出可用 font-family 名（中英文名都保留）
  // 前端据此动态填充「系统字体」下拉，用户双击安装的字体能自动出现（失败/超时返回空数组，前端保留固定 7 个兜底）
  if (urlPath === '/api/system-fonts') {
    const psScript = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;" +
      "$k=@('HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts','HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts');" +
      "$r=@();foreach($x in $k){$p=Get-ItemProperty -Path $x -ErrorAction SilentlyContinue;" +
      "if($p){$p.PSObject.Properties|Where-Object{$_.Name -notmatch '^PS'}|ForEach-Object{$r+=$_.Name}}};" +
      "$r|Sort-Object -Unique";
    let child;
    try { child = spawn('powershell', ['-NoProfile', '-Command', psScript], { windowsHide: true }); }
    catch (e) { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end('[]'); return; }
    let out = '';
    let done = false;
    const finish = (arr) => { if (done) return; done = true; res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(arr)); };
    const t = setTimeout(() => { try { child.kill(); } catch (e) {} finish([]); }, 8000);
    // ★v4.2★ 这里最容易踩跨 chunk 截断：系统字体名成百上千条、全是中文，
    // 管道会分成很多个 chunk 到达，边界切进汉字中间的概率极高 →
    // 之前用 d.toString() 会让字体下拉里冒出 `微软雅�` 这种名字。
    // setEncoding 交给 StringDecoder 处理边界（PowerShell 侧已设 OutputEncoding=UTF8，字节确实是 UTF-8）。
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', s => out += s);
    child.on('close', () => {
      clearTimeout(t);
      const seen = new Set();
      const fonts = [];
      out.split(/\r?\n/).forEach(line => {
        let name = line.trim();
        if (!name) return;
        name = name.replace(/\([^)]*\)/g, '').trim();          // 去 (TrueType)/(OpenType) 等后缀
        if (name.indexOf('&') >= 0) name = name.split('&')[0].trim(); // 取本地化名（中文）
        if (!name || name.length < 2) return;
        if (seen.has(name)) return;
        seen.add(name);
        fonts.push(name);
      });
      finish(fonts);
    });
    child.on('error', () => { clearTimeout(t); finish([]); });
    return;
  }

  // 一键健康体检：逐项检测运行环境，返回 JSON（前端渲染成清单 + 修复建议）——分享给朋友后"没声音"可自助排查
  if (urlPath === '/api/selfcheck') {
    // ★安全 P0-3★ 体检报告里塞着 Python 解释器路径、音频设备名、可用语音列表、端口等
    // 环境信息 —— 原来完全裸奔，同一 WiFi 谁都能拉一份，白拿到系统路径和配置情报
    // （不直接给控制权，但给后续攻击摸清了地形）。与 /api/diagnose 保持同一口径：
    // 本机放行，远端必须带 `X-Panel-Key` 请求头（口令不走 URL）。本机跑自检**完全不受影响**。
    if (!httpOpAllowed(req)) return httpDenied(res);
    const items = [];
    const add = (name, status, detail, advice) => items.push({ name, status, detail, advice: advice || '' });
    // 跑一段 PowerShell 取输出（8 秒熔断，失败不阻塞整体体检）
    const runPs = (script) => new Promise(resolve => {
      let child;
      // ★v4.2★ 统一给脚本加 UTF-8 输出前缀（system-fonts 那处早就这么做了，这里之前漏了）。
      // 目前父脚本输出全是数字，但一旦以后往体检项里加中文（比如设备名、语音名），
      // 没这行就会按控制台默认 cp936 输出字节，Node 按 UTF-8 读 → 乱码。
      const full = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;" + script;
      try { child = spawn('powershell', ['-NoProfile', '-Command', full], { windowsHide: true }); }
      catch (e) { return resolve(''); }
      let out = '';
      const done = () => resolve(out.trim());
      const t = setTimeout(() => { try { child.kill(); } catch (e) {} done(); }, 8000);
      child.stdout.setEncoding('utf8'); // 同上：避免多字节字符被 chunk 边界切断
      child.stdout.on('data', s => out += s);
      child.on('close', () => { clearTimeout(t); done(); });
      child.on('error', () => { clearTimeout(t); done(); });
    });

    // 1) 播放进程（player.py）——它不在，必然无声
    if (player && player.stdin && player.stdin.writable && !player.killed) {
      add('播放进程', 'ok', 'player.py 播放器运行中');
    } else {
      add('播放进程', 'fail', '播放器进程未运行', '重启弹幕姬即可；若反复出现，检查杀毒软件是否拦截了项目内的 python.exe');
    }

    if (process.platform === 'win32') {
      // 2) 音频输出设备（"没声音"的头号嫌疑）：设备健康数 + 默认设备漂移提示
      const a = await runPs('$d = @(Get-CimInstance Win32_SoundDevice); "$($d.Count)|$((@($d | Where-Object { $_.Status -eq \'OK\' })).Count)"');
      if (!a) {
        add('音频输出设备', 'warn', '检测超时或 PowerShell 不可用', '手动确认：右下角喇叭图标 → 输出设备是否选对、是否静音');
      } else {
        const [total, ok] = a.split('|').map(n => parseInt(n, 10) || 0);
        if (ok > 0) add('音频输出设备', 'ok', '检测到 ' + ok + ' 个状态正常的音频设备', '弹幕姬声音走「系统默认输出」设备；若没声，右键右下角喇叭→声音设置，把默认输出切到你想听的喇叭/耳机（笔记本尤其注意别选成 HDMI/显示器）');
        else if (total > 0) add('音频输出设备', 'warn', '检测到 ' + total + ' 个音频设备但状态异常', '设备管理器 → 声音、视频和游戏控制器，检查驱动是否异常');
        else add('音频输出设备', 'fail', '未检测到任何音频输出设备', '检查音箱/耳机接口与电源、声卡驱动；笔记本确认音频设备未被禁用');
      }
      // 3) 系统内置语音（SAPI 兜底引擎用；走注册表，不依赖 Add-Type）
      const n = parseInt(await runPs('(Get-ChildItem "HKLM:\\SOFTWARE\\Microsoft\\Speech\\Voices\\Tokens" -ErrorAction SilentlyContinue).Count'), 10);
      if (n > 0) add('系统内置语音', 'ok', '已安装 ' + n + ' 个系统语音');
      else add('系统内置语音', 'warn', '未检测到系统语音', '切"系统内置"引擎时会无声；建议保持"晓晓在线"引擎');
    }

    // 4) 在线合成通路（真实调一次云端 TTS，一次体检约 1-3 秒）
    if (state.cfg.engine === 'edge') {
      const t0 = Date.now();
      try {
        const wav = await edge.synthesize('弹幕姬体检', state.cfg.voice, { rate: 0, pitch: 0 });
        if (wav && wav.length > 1000) add('晓晓在线合成', 'ok', '合成正常（' + Math.round(wav.length / 1024) + 'KB，' + (Date.now() - t0) + 'ms）');
        else add('晓晓在线合成', 'fail', '合成返回空音频', '检查网络后重试；持续失败可临时切"系统内置"引擎');
      } catch (e) {
        add('晓晓在线合成', 'fail', '合成失败：' + String(e.message).slice(0, 60), '确认能访问微软语音服务（网络/代理/防火墙）；或临时切"系统内置"引擎');
      }
    } else if (state.cfg.engine === 'azure') {
      const cs = azure.circuitState();
      if (cs.open) {
        // 冷却期内不发起请求：体检本身也是一次消耗，不能把自己也烧掉
        add('Azure 合成', 'warn',
          '当前处于冷却期（' + cs.reason + '），还剩 ' + cs.leftSec + ' 秒',
          '这段时间播报会自动走 Edge，不会哑。改 Key/区域、或切换一次引擎即可立即复位');
      } else {
        const t0 = Date.now();
        try {
          const wav = await azure.synthesize('弹幕姬体检', state.cfg.voice, { rate: 0, pitch: 0 }, {
            azureKey: state.cfg.azureKey,
            azureRegion: state.cfg.azureRegion,
            azureRateLimit: state.cfg.azureRateLimit,
          });
          if (wav && wav.length > 1000) add('Azure 合成', 'ok', '合成正常（' + Math.round(wav.length / 1024) + 'KB，' + (Date.now() - t0) + 'ms）');
          else add('Azure 合成', 'fail', '合成返回空音频', '检查 Azure Key/区域是否正确');
        } catch (e) {
          const hint = e.code === 'AZURE_NO_KEY' ? '还没填 Azure Key：右栏「语音引擎」里粘贴密钥'
            : e.code === 'AZURE_BAD_KEY' ? 'Key 无效或已过期：去 Azure 门户复制「密钥1」重新填'
              : e.code === 'AZURE_RATE_LIMIT' ? '触发 F0 免费层限流（' + state.cfg.azureRateLimit + ' 次/分钟）：已自动降级 Edge 播报，不影响直播'
                : '确认区域填对（如 eastasia）、语音资源已创建；失败时会自动降级 Edge';
          add('Azure 合成', 'fail', '合成失败：' + String(e.message).slice(0, 60), hint);
        }
      }
      // 额度分配模式（让人一眼看出当前是怎么花的）
      add('Azure 额度分配', 'ok',
        state.cfg.azureHighValueOnly
          ? '分级：礼物 / SC / 上舰 用 Azure，普通弹幕走 Edge'
          : '全量：所有事件都用 Azure（弹幕密集时可能撞限流，会自动降级 Edge）',
        state.cfg.azureHighValueOnly ? '' : '想省额度可在右栏勾选「仅礼物/SC/上舰用 Azure」');
    } else {
      add('在线合成', 'ok', '当前用系统内置引擎，跳过在线检测');
    }

    // 5) B站接口连通
    try {
      const ctl = new AbortController();
      const tid = setTimeout(() => ctl.abort(), 6000);
      const r = await fetch('https://api.live.bilibili.com/room/v1/Room/get_info?room_id=1', { signal: ctl.signal });
      clearTimeout(tid);
      if (r.ok) add('B站接口连通', 'ok', '接口访问正常');
      else add('B站接口连通', 'warn', '返回 HTTP ' + r.status, '可能被网络环境限制，弹幕可能收不到');
    } catch (e) {
      add('B站接口连通', 'fail', '无法访问 B站接口', '检查本机网络；不通则弹幕连接无法建立');
    }

    // 6) 播报音量（最常见的"手滑"）
    if ((state.cfg.volume || 0) <= 0) add('播报音量', 'fail', '当前音量为 0（必然无声）', '把「音量」滑块调回 50 以上');
    else add('播报音量', 'ok', '当前音量 ' + state.cfg.volume + '%');

    // 7) 登录 Cookie（影响弹幕昵称是否被匿名化）
    if (state.lastCookie) add('登录 Cookie', 'ok', '已填写 Cookie');
    else add('登录 Cookie', 'warn', '未填 Cookie（游客模式）', '游客连接约 5 分钟后，弹幕昵称会变成 X***；填 Cookie 可避免');

    // 8) 日志目录可写（播报不依赖，但出问题时要能留证据）
    try { fs.accessSync(SAVE_DIR, fs.constants.W_OK); add('日志目录', 'ok', 'save/ 目录可写'); }
    catch (e) { add('日志目录', 'fail', 'save/ 目录不可写', '检查文件夹权限，或杀毒软件是否锁定了该目录'); }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ time: new Date().toLocaleString('zh-CN', { hour12: false }), items }));
    return;
  }
  // 首次启动自检标记：前端首开自动跑体检前查一次；跑完 POST 置 true 写回 config.json
  if (urlPath === '/api/firstrun') {
    if (req.method === 'POST') {
      state.cfg.firstRunDone = true;
      saveConfig();
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ done: !!state.cfg.firstRunDone }));
    return;
  }
  // 打开透明弹幕窗（Electron 壳）：spawn electron.exe 加载 overlay 目录；main.js 有单实例锁，重复点击只会聚焦已有窗口
  if (urlPath === '/api/open-overlay') {
    // ★v5.6 安全 A6★ 启动 Electron 透明窗是"任意进程弹窗"级操作，加口令门槛
    if (!httpOpAllowed(req)) return httpDenied(res);
    try {
      const electronExe = path.join(__dirname, 'runtime', 'electron', 'electron.exe');
      const overlayDir = path.join(__dirname, 'overlay');
      const closeFlag = path.join(SAVE_DIR, 'overlay-close.flag');
      try { fs.unlinkSync(closeFlag); } catch (e) { /* 无残留标志忽略 */ } // 清掉上次关闭残留，避免刚启动就被误关
      if (fs.existsSync(electronExe)) {
        // ★隐藏坑（2026-10-29 实测发现）★ 必须剔除 ELECTRON_RUN_AS_NODE。
        // 部分开发环境（Electron 宿主 / VS Code 系工具链 / 某些全局安装器）会把
        // ELECTRON_RUN_AS_NODE=1 写进系统或父进程环境。一旦存在，electron.exe 会以
        // 【纯 Node 模式】启动 → overlay/main.js 里 require('electron') 直接抛
        // "Cannot find module 'electron'" → 透明窗静默打不开（连 save/overlay.log 都不生成），
        // 排查时完全看不出线索。这里显式删掉该变量，保证走真正的 Electron 主进程。
        const eEnv = Object.assign({}, process.env);
        delete eEnv.ELECTRON_RUN_AS_NODE;
        spawn(electronExe, [overlayDir], { detached: true, stdio: 'ignore', windowsHide: true, env: eEnv }).unref();
        log('已通过接口启动透明弹幕窗');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, msg: '透明弹幕窗已启动' }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, msg: '未找到 Electron 运行时（runtime/electron 缺失）' }));
      }
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, msg: '启动失败: ' + e.message }));
    }
    return;
  }
  // 关闭透明弹幕窗：写标志文件 save/overlay-close.flag，overlay/main.js 轮询到即退出（不直接杀进程，走干净退出）
  if (urlPath === '/api/close-overlay') {
    // ★v5.6 安全 A6★ 同上，写标志文件也算敏感操作
    if (!httpOpAllowed(req)) return httpDenied(res);
    try {
      fs.writeFileSync(path.join(SAVE_DIR, 'overlay-close.flag'), 'close');
      log('已发送关闭透明弹幕窗指令');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, msg: '透明弹幕窗关闭指令已发送' }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, msg: '发送失败: ' + e.message }));
    }
    return;
  }
  // 导出诊断日志：朋友电脑出问题 → 前端点「导出日志」→ 下载 txt 发回 → 据此定位
  // ★v5.6 安全 A4★ 加口令门槛：里面有完整弹幕历史+环境信息，不做门槛局域网随便拉
  if (urlPath === '/api/diagnose') {
    if (!httpOpAllowed(req)) return httpDenied(res);
    try {
      const parts = [];
      parts.push('B站语音弹幕姬 诊断日志');
      parts.push('导出时间: ' + new Date().toLocaleString('zh-CN', { hour12: false }));
      parts.push('='.repeat(50));
      // 环境信息
      parts.push('[环境]');
      parts.push('系统: ' + process.platform + ' ' + process.arch + ' (' + os.release() + ')');
      parts.push('Node: ' + process.version);
      parts.push('项目路径: ' + __dirname);
      parts.push('端口: ' + actualPort);
      parts.push('Python: ' + findPython());
      parts.push('='.repeat(50));
      // 诊断日志全文（截断到最近 2000 行）
      parts.push('[diagnose.log 最近日志]');
      try {
        const lines = fs.readFileSync(path.join(SAVE_DIR, 'diagnose.log'), 'utf8').split('\n');
        parts.push(lines.slice(-2000).join('\n'));
      } catch (e) { parts.push('(diagnose.log 不存在或读取失败: ' + e.message + ')'); }
      parts.push('='.repeat(50));
      // 事件日志尾部
      parts.push('[events.log 最近事件]');
      try {
        const lines = fs.readFileSync(EVENTS_LOG, 'utf8').split('\n');
        parts.push(lines.slice(-300).join('\n'));
      } catch (e) { parts.push('(events.log 不存在或读取失败)'); }
      const body = parts.join('\n');
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="danmuji-diagnose.txt"'
      });
      res.end(body);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('导出失败: ' + e.message);
    }
    return;
  }
  // 扫码登录接口
  if (urlPath === '/api/qrcode') {
    // ★安全 P0-1★ 只允许本机生成登录二维码。
    // 原来这个入口完全裸奔：局域网里任何人访问 /api/qrcode 都能拿到一个 key，
    // 然后轮询 /api/qrcode/poll —— 只要主播误扫了别人生成的二维码，
    // 攻击者就能直接拿到主播的登录 Cookie（账号被盗，不需要任何口令）。
    // /api/debug/getcookie 早就有这道闸，这里当时漏了，两个入口必须一起堵。
    if (!isLocalAddress((req.socket && req.socket.remoteAddress) || '')) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '仅本机可生成登录二维码' }));
      return;
    }
    try {
      const { url, key } = await biliQrcodeGenerate();
      const image = await QRCode.toDataURL(url, { width: 260, margin: 1 });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ key, image }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }
  if (urlPath === '/api/qrcode/poll') {
    // ★安全 P0-1★ 轮询同样只允许本机。
    // 只堵生成、不堵轮询等于没堵：key 一旦泄露（或被别人用局域网抓到），
    // 远端照样能轮询出扫码结果并拿走 Cookie。
    if (!isLocalAddress((req.socket && req.socket.remoteAddress) || '')) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '仅本机可轮询登录状态' }));
      return;
    }
    const key = new URL(req.url, 'http://localhost').searchParams.get('key');
    if (!key) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '缺 key' })); return; }
    try {
      const r = await biliQrcodePoll(key);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }
  // 取暂存 Cookie（本机排障用，仅 DM_DEBUG 模式开启——防 Cookie 泄露到局域网/公网）
  if (process.env.DM_DEBUG && urlPath === '/api/debug/getcookie') {
    // ★v5.6 安全 A4★ DM_DEBUG 只挡"没开调试"，不挡局域网：同一 WiFi 照样能拿走 Cookie。
    // 再加一道：只允许本机回环（这是排障接口，本来就该只给自己看）。
    if (!isLocalAddress((req.socket && req.socket.remoteAddress) || '')) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '仅本机可用（Cookie 是登录凭证，不对外）' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ cookie: state.lastCookie || '' }));
    return;
  }
  // 实时监听调试：用暂存 Cookie 连指定房间，打印收到的事件（仅 DM_DEBUG 模式）
  if (process.env.DM_DEBUG && urlPath === '/api/debug/listen') {
    try {
      const cookie = state.lastCookie || '';
      const q = new URL(req.url, 'http://localhost');
      const roomId = q.searchParams.get('room') || '';
      const seconds = parseInt(q.searchParams.get('seconds') || '45', 10);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ listening: true, room: roomId, seconds, cookie: !!cookie }));
      log('开始监听[' + roomId + '] ' + seconds + 's, cookie=' + !!cookie);
      const dm = new BiliDanmaku({
        roomId,
        cookie,
        onEvent: ev => log('📣 监听事件:', ev.type, '|', ev.uname, '|', ev.text || ev.giftName || ''),
        onStatus: s => log('监听状态:', s.state, s.msg || ''),
        onError: e => log('监听错误:', e.message),
      });
      dm.connect();
      setTimeout(() => { dm.close(); log('监听结束[' + roomId + ']'); }, seconds * 1000);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // 对照事件测试：用 lastCookie 连活跃直播间看能否收到弹幕（仅 DM_DEBUG 模式）
  if (process.env.DM_DEBUG && urlPath === '/api/debug/events') {
    try {
      const cookie = state.lastCookie || '';
      const testRoomId = new URL(req.url, 'http://localhost').searchParams.get('room') || '21144080';
      const room = await resolveRoom(testRoomId);
      const info = await getDanmuInfo(room.roomId);
      const url = `wss://${info.host}:${info.port}/sub`;
      let events = 0, bins = 0;
      const result = await new Promise(resolve => {
        const ws = new WebSocket(url, {
          headers: { 'User-Agent': BILI_UA, 'Origin': 'https://live.bilibili.com', ...(cookie ? { Cookie: cookie } : {}) }
        });
        ws.on('open', () => ws.send(encodePacket(7, { uid: 0, roomid: room.roomId, protover: 3, platform: 'web', type: 2, key: info.token })));
        ws.on('message', (data, isBinary) => {
          if (isBinary) { bins++; return; }
          const t = data.toString();
          if (t.includes('DANMU_MSG') || t.includes('INTERACT_WORD') || t.includes('SEND_GIFT')) events++;
        });
        ws.on('close', () => resolve({ events, bins, closed: true }));
        setTimeout(() => resolve({ events, bins, closed: false }), 15000);
      });
      log('对照测试(uid=0' + (cookie ? '+Cookie' : '游客') + ') 房间' + testRoomId + ':', JSON.stringify(result));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // 认证组合调试（仅 DM_DEBUG 模式）
  if (process.env.DM_DEBUG && urlPath === '/api/debug/authtest') {
    try {
      const cookie = state.lastCookie || '';
      if (!cookie) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '无Cookie，请先连接一次' })); return; }
      const roomId = new URL(req.url, 'http://localhost').searchParams.get('room') || '';
      const room = await resolveRoom(roomId);
      const info = await getDanmuInfo(room.roomId, cookie);
      const url = `wss://${info.host}:${info.port}/sub`;
      const uid = parseInt((cookie.match(/DedeUserID=(\d+)/) || [])[1] || '0', 10);
      const combos = [
        { label: 'uid真实+web/type2', body: { uid, roomid: room.roomId, protover: 3, platform: 'web', type: 2, key: info.token } },
        { label: 'uid真实+android/type3', body: { uid, roomid: room.roomId, protover: 3, platform: 'android', type: 3, key: info.token } },
        { label: 'uid0+web/type2', body: { uid: 0, roomid: room.roomId, protover: 3, platform: 'web', type: 2, key: info.token } },
        { label: 'uid0+android/type3', body: { uid: 0, roomid: room.roomId, protover: 3, platform: 'android', type: 3, key: info.token } },
        { label: 'uid0+web/type2/proto2', body: { uid: 0, roomid: room.roomId, protover: 2, platform: 'web', type: 2, key: info.token } },
      ];
      const results = [];
      for (const c of combos) {
        const r = await new Promise(resolve => {
          const ws = new WebSocket(url, { headers: { 'User-Agent': BILI_UA, 'Origin': 'https://live.bilibili.com', 'Cookie': cookie } });
          let done = false, msgs = 0, events = 0;
          const finish = (ok, msg) => { if (!done) { done = true; try { ws.close(); } catch (e) {} resolve({ ok, msg, msgs, events }); } };
          ws.on('open', () => ws.send(encodePacket(7, c.body)));
          ws.on('message', (data, isBinary) => {
            if (!isBinary) {
              msgs++;
              const t = data.toString();
              if (t.includes('DANMU_MSG') || t.includes('INTERACT_WORD') || t.includes('SEND_GIFT') || t.includes('NOTICE_MSG')) events++;
              const m = t.match(/"code":(\d+)/);
              if (t.includes('"code"')) {
                const code = m ? parseInt(m[1]) : -1;
                if (code === 0 && t.includes('AUTH')) finish(true, '认证OK');
              }
            }
          });
          ws.on('close', () => finish(false, 'closed'));
          ws.on('error', (e) => finish(false, 'error:' + e.message));
          setTimeout(() => finish(msgs > 0 || events > 0, '5s(存活)'), 5000);
        });
        results.push({ combo: c.label, ...r });
        log('认证测试[' + roomId + ']:', c.label, '->', r.ok ? '✅' : '❌', 'msgs=' + r.msgs, 'events=' + r.events, r.msg);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(results));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (urlPath === '/') urlPath = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not Found'); return; }
    const mime = {
      '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.ico': 'image/x-icon',
      '.svg': 'image/svg+xml', '.json': 'application/json',
      '.ttf': 'font/ttf', '.otf': 'font/otf',
    };
    // ★缓存策略（根治"改了页面必须强刷"）★
    // index.html 里内嵌了全部 CSS/JS，一旦被浏览器缓存，用户升级到新版本后打开的
    // **还是旧页面** —— 而且浏览器连服务端都不问，换目录、重解压新版本都不管用，
    // 只能靠人手动 Ctrl+F5。这就是历史上反复提醒强刷的根源。
    // 给 .html 加 no-cache 后，浏览器每次打开都会先回源确认，有新版立刻拿到：
    // 分享出去的用户双击 bat 就是新面板，不需要任何人手动强刷。
    // 其余静态资源（js/css/字体/图标）照旧允许缓存，省掉重复下载。
    const ext = path.extname(file).toLowerCase();
    const headers = { 'Content-Type': mime[ext] || 'application/octet-stream' };
    if (ext === '.html') headers['Cache-Control'] = 'no-cache, must-revalidate';
    res.writeHead(200, headers);
    res.end(data);
  });
});

// ---------------- WebSocket（浏览器控制面板） ----------------
// ★v5.6 安全 A3★ Origin 白名单：主播浏览恶意网页时，该网页 JS 会尝试连 ws://127.0.0.1:PORT，
// 对服务端这是"本机连接"，借"本机免口令"就能改配置/控制音乐（跨站 WebSocket 劫持）。
// 校验：Origin 的主机必须是 localhost/127.0.0.1/本机网卡 IP，且端口等于本服务实际端口。
// 非浏览器客户端（node ws / curl / 测试脚本）不发 Origin，放行。
function originAllowed(origin) {
  if (!origin) return true;
  let u;
  try { u = new URL(origin); } catch (e) { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  if (String(port) !== String(actualPort)) return false; // 必须匹配本服务实际端口
  const host = u.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true;
  // 面板从局域网设备打开时（http://192.168.x.x:PORT），Origin 主机就是本机网卡 IP
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const ni of (nets[name] || [])) {
      if (String(ni.address) === host) return true;
    }
  }
  return false;
}

const wss = new WebSocket.Server({ server });
// 端口自动换口配套：EADDRINUSE 时 ws 库会把 http server 的 error 转发到 wss 上，
// 无人处理会当场崩进程（"Unhandled 'error' event on WebSocketServer instance"）。
// 真正的换口重试由底部 startListen 的 server.once('error') 负责，这里只兜底防崩。
wss.on('error', () => { /* 转发错误兜底，见上注释 */ });
// 【叉掉页面=彻底关闭】浏览器全部断开后 7 秒内无新连接（刷新/重开页面会重连并取消）→ 杀播放器 + 服务退出（释放 3000 端口）
let shutdownTimer = null;

wss.on('connection', (ws, req) => {
  // Origin 白名单（防跨站 WS 劫持，见 originAllowed 注释）
  const origin = (req && req.headers && req.headers.origin) || '';
  if (!originAllowed(origin)) {
    log('[安全] 拒绝来源可疑的 WS 连接: Origin=' + origin);
    try { ws.close(4003, 'origin not allowed'); } catch (e) { /* 忽略 */ }
    return;
  }
  state.browserGone = false; // 页面回来了 → 恢复播报
  // 有页面重连 → 取消"叉掉页面自动关闭"倒计时（刷新/重开页面时 7 秒内必连上）
  if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; log('页面重连，取消自动关闭'); }
  log('浏览器新连接 (uid=' + (ws._upgradeReq?.headers?.['sec-websocket-key']?.slice(0, 8) || '?') + ')'); // 入口日志：每次新连接都有，便于排查重连
  sendClient({ type: 'cfg', cfg: broadcastCfg() });
  if (state.danmaku) {
    sendClient({ type: 'status', state: 'connected', msg: '已连接(B站连接保留)' });
  } else {
    sendClient({ type: 'status', state: 'idle', msg: '未连接' });
  }
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    // ★面板操作口令★：点歌机的写操作，非本机访问必须带对口令才放行。
    // panelOpAllowed 是 1085 行的包装函数（内部正确地传 state.cfg.musicOpPassword 给 lib 判定），
    // v5.6 只是在 PANEL_OP_TYPES 里补了 connect/disconnect/test 三条（之前漏了，见 lib/panel-auth.js）。
    if (PANEL_OP_TYPES.has(msg.type) && !panelOpAllowed(ws, msg)) {
      const local = wsIsLocal(ws);
      const hasPwd = !!String(state.cfg.musicOpPassword || '');
      ws.send(JSON.stringify({
        type: 'musicResult', action: msg.type, ok: false, denied: true,
        reason: local ? '口令错误' : (hasPwd ? '远端操作需要正确口令' : '远端操作已禁用（面板口令未设置）'),
      }));
      log('[music] 拒绝面板操作:', msg.type, '| 来源', (ws._socket && ws._socket.remoteAddress) || '?');
      return;
    }
    switch (msg.type) {
      case 'connect': connectRoom(String(msg.roomId || '').trim(), String(msg.cookie || '').trim()); break;
      case 'disconnect': disconnectRoom(); break;
      case 'config':
        // 记录 Azure 凭据/引擎旧值：用户改 Key、改区域、切引擎 → 说明他在修配置，
        // 必须复位熔断，否则「Key 填错触发 5 分钟冷却，改对了还要干等」纯属冤枉
        const oldAzureKey = state.cfg.azureKey;
        const oldAzureRegion = state.cfg.azureRegion;
        const oldEngine = state.cfg.engine;
        // ★必须在 Object.assign 之前取★
        // 这两行原来写在下面「点歌机配置兜底」那段里，那时新配置已经合并进来，
        // 取到的"旧值"其实是新值 → 下面 diff 永远相等 → 面板拖动音乐音量/切点歌开关
        // 只写进 config.json、从不通知播放进程（弹幕口令走 applyMusicVolume 直连，所以不受影响）。
        // 症状：滑块动了、面板数字变了、音乐音量纹丝不动。v5.0 修。
        const oldMusicEnabled = state.cfg.musicEnabled;
        const oldMusicVolume = state.cfg.musicVolume;
        // 优先 UP 名单也要在合并前取旧值：一改动就得清点歌索引（见下面）
        const oldPreferUps = state.cfg.musicPreferUps;
        Object.assign(state.cfg, msg.cfg || {});
        // 配置一变就放开语速日志节流：否则端到端测试要等满 10 秒才可能抓到那条日志，
        // 排查时也看不到"这次改完到底有没有生效"。配置变更本来就低频，不会刷屏。
        lastRateBoostLogAt = 0;
        // ★优先 UP 名单变了 → 清空点歌索引★
        // 索引记的是「关键词 → 上次选中的那条曲目」。名单一改，观众再点同一首歌
        // 本该换成新名单里的版本，但索引会把它拽回旧那条 —— 那优先 UP 就白设了。
        if (String(state.cfg.musicPreferUps || '') !== String(oldPreferUps || '')) {
          if (biliMusic) biliMusic.setPreferUps(state.cfg.musicPreferUps);
          if (onlineMusic) onlineMusic.memoClear();
          log('[online] 优先UP名单已更新，点歌索引已清空（避免继续复用旧版本）');
        }
        if (state.cfg.azureKey !== oldAzureKey || state.cfg.azureRegion !== oldAzureRegion || state.cfg.engine !== oldEngine) {
          azure.resetCircuit();
          lastCircuitLogAt = 0;
          if (state.cfg.engine === 'azure' && oldEngine !== 'azure') {
            log('[TTS] 已切到 Azure 引擎，熔断/限流状态复位（可用额度重新计算）');
          } else if (state.cfg.engine !== 'azure' && oldEngine === 'azure') {
            log('[TTS] 已离开 Azure 引擎，熔断状态已清除');
          } else {
            log('[TTS] Azure Key/区域已更新，熔断状态复位');
          }
        }
        // 数值清洗统一走 sanitizeConfig()（v5.6 B4：原来这段就地写死，config.json 加载时却完全没校验）
        sanitizeConfig();
        // 音量/开关变化 → 同步到音乐进程（只在真变了时发，避免每次存配置都写管道）
        if (musicService) {
          if (state.cfg.musicEnabled !== oldMusicEnabled) {
            log('[music] 点歌功能 ' + (state.cfg.musicEnabled ? '已开启' : '已关闭'));
            if (!state.cfg.musicEnabled) { try { musicService.stop(); } catch (e) { /* 忽略 */ } }
            else musicService.setVolume(state.cfg.musicVolume);
          } else if (state.cfg.musicVolume !== oldMusicVolume) {
            musicService.setVolume(state.cfg.musicVolume);
          }
        }
        sendClient({ type: 'cfg', cfg: broadcastCfg() });
        saveConfigDebounced(); // 防抖写 config.json（拖动滑块高频时只写一次）
        break;
      // ---------------- 点歌机（P1） ----------------
      case 'musicStatus':
        ws.send(JSON.stringify({ type: 'musicStatus', status: musicStatusPayload() }));
        break;
      case 'musicImport': {
        // ★v5.1：锁定 music 目录后，这里不再接受任意路径★
        // 为什么 type 名还叫 musicImport 而不改名：改名要连带动 lib/panel-auth.js 的
        // PANEL_OP_TYPES 和 tools/test-panel-auth.js 的保护清单，收益只有"名字好听"。
        // 语义已经变了：msg.dir 一律忽略，歌库只有一个真相来源 —— <程序目录>/music。
        // 前端那个按钮也从「导入」改成了「重新扫描」。
        if (!musicService) { ws.send(JSON.stringify({ type: 'musicResult', action: 'import', ok: false, reason: '音乐服务未启动' })); break; }
        const r = scanMusicDir('手动重扫');
        ws.send(JSON.stringify(Object.assign({ type: 'musicResult', action: 'import' }, r)));
        break;
      }
      case 'musicList': {
        const list = musicService ? musicService.list() : [];
        ws.send(JSON.stringify({ type: 'musicList', tracks: list, total: list.length }));
        break;
      }
      case 'musicSearch': {
        const res = musicService ? musicService.search(String(msg.kw || ''), Math.min(50, Number(msg.limit) || 20)) : [];
        ws.send(JSON.stringify({ type: 'musicSearchResult', kw: msg.kw || '', tracks: res }));
        break;
      }
      case 'musicDeleteTrack': {
        const okDel = musicService ? musicService.removeTrack(String(msg.id || '')) : false;
        ws.send(JSON.stringify({ type: 'musicResult', action: 'deleteTrack', ok: okDel }));
        break;
      }
      case 'musicClearLibrary': {
        const n = musicService ? musicService.clearLibrary() : 0;
        log('[music] 清空歌库，删除', n, '首');
        ws.send(JSON.stringify({ type: 'musicResult', action: 'clearLibrary', ok: true, removed: n }));
        break;
      }
      case 'musicEnqueue': {
        if (!musicService) { ws.send(JSON.stringify({ type: 'musicResult', action: 'enqueue', ok: false, reason: '音乐服务未启动' })); break; }
        if (!state.cfg.musicEnabled) { ws.send(JSON.stringify({ type: 'musicResult', action: 'enqueue', ok: false, reason: '点歌功能未开启' })); break; }
        // ★★v5.1：面板点歌 = 豁免队列规则 + 排队尾★（少爷 2026-11-15 定）★★
        // 为什么豁免（bypass）：这是主播自己/房管在操作，不该被「观众每人限 1 首」「点歌冷却 120 秒」
        //   这种防刷规则拦住。旧实现不传 bypass，而面板点歌的 uname 恒为「面板点歌」、uid 恒为 0
        //   → userKey 永远是 'n:面板点歌' → **连点第 2 首直接被拒**
        //   （实测原话："你已经排了 1 首，等唱完再点"）。默认配置下主播只能点 1 首。
        // 为什么不再插队（priority）：旧实现 priority 默认 true，于是连点 A/B/C 队列变成 C→B→A，
        //   点歌顺序和播放顺序正好相反。现在默认排队尾，想插队由调用方显式传 priority:true。
        // ★bypass 只豁免频率/配额★：黑名单、池子容量、重复歌照样管（见 music-queue.checkRules 注释）
        const er = musicService.enqueue(String(msg.id || ''), {
          uid: Number(msg.uid) || 0,
          uname: String(msg.uname || '面板点歌'),
          priority: msg.priority === true,
          bypass: true,
        });
        if (er.ok) log('[music] 点歌:', er.item.track.title, '位置', er.position);
        ws.send(JSON.stringify(Object.assign({ type: 'musicResult', action: 'enqueue' }, er, er.item ? { position: er.position } : {})));
        break;
      }
      case 'musicSkip': {
        const it = musicService ? musicService.skip() : null;
        log('[music] 切歌', it ? '→ ' + it.track.title : '忽略（队列暂时没有歌曲，当前曲目继续）');
        break;
      }
      case 'musicPause': {
        const ok = musicService ? musicService.pause() : false;
        log('[music] 面板暂停', ok ? '成功' : '失败（没有在放的歌）');
        ws.send(JSON.stringify({ type: 'musicResult', action: 'pause', ok }));
        break;
      }
      case 'musicResume': {
        const ok = musicService ? musicService.resume() : false;
        log('[music] 面板继续播放', ok ? '成功' : '失败（不是暂停状态）');
        ws.send(JSON.stringify({ type: 'musicResult', action: 'resume', ok }));
        break;
      }
      case 'musicStop': {
        const n = musicService ? musicService.stop() : 0;
        log('[music] 停止播放，清空', n, '首等待');
        break;
      }
      case 'musicRemove': {
        const it = musicService ? musicService.removeAt(Number(msg.pos) || 0) : null;
        ws.send(JSON.stringify({ type: 'musicResult', action: 'remove', ok: !!it }));
        break;
      }
      case 'musicClearQueue': {
        const n = musicService ? musicService.clearQueue() : 0;
        ws.send(JSON.stringify({ type: 'musicResult', action: 'clearQueue', ok: true, removed: n }));
        break;
      }
      case 'musicVolume': {
        const v = musicService ? musicService.setVolume(msg.volume) : 0;
        ws.send(JSON.stringify({ type: 'musicResult', action: 'volume', ok: true, volume: v }));
        break;
      }
      // ---- 在线音源（v5.2）----
      case 'musicOnlineStatus': {
        ws.send(JSON.stringify({ type: 'musicOnlineStatus', status: onlineStatusPayload() }));
        break;
      }
      case 'musicOnlineSearch': {
        const kw = String(msg.kw || '').trim();
        if (!state.cfg.musicOnlineEnabled) {
          safeWsSend(ws, { type: 'musicResult', action: 'onlineSearch', ok: false, reason: '在线音源未开启（面板勾选后重启生效）' });
          break;
        }
        if (!kw) {
          safeWsSend(ws, { type: 'musicResult', action: 'onlineSearch', ok: false, reason: '关键词为空' });
          break;
        }
        log('[online] 面板搜索:', kw);
        const limit = Math.min(30, Number(msg.limit) || 10);
        // ★两路并发搜，不是串行回退★ 常规源（酷我/酷狗原生接口）+ B 站。
        // 串行要等常规源确认"没结果"才启 B 站，等于白等一次超时；
        // 并发只多花 B 站那一次请求（约 500ms），换来一次搜索看到全部候选。
        // ★v5.4★ 洛雪暂存后常规源那路不发了 —— 它的超时是 12 秒，白等一次能把面板搜到怀疑人生。
        const normalTask = LX_PAUSED
          ? Promise.resolve({ ok: true, results: [], reason: '' })
          : onlineSearch(kw, { limit, log: (...a) => log(...a) })
            .catch(e => ({ ok: false, results: [], reason: e.message }));
        const biliTask = (biliMusic && state.cfg.musicBiliEnabled !== false)
          ? biliMusic.search(kw, biliSearchOpts())
            .catch(e => ({ ok: false, list: [], reason: e.message }))
          : Promise.resolve({ ok: false, list: [], reason: 'B 站源未开启' });

        Promise.all([normalTask, biliTask])
          .then(([nr, br]) => {
            const normal = (nr.results || []).map(x => ({
              source: x.source, songmid: x.songmid, hash: x.hash,
              name: x.name, singer: x.singer, album: x.album,
              duration: x.duration, qualities: x.qualities, score: x.score,
            }));
            // B 站结果用 bvid 定位，不需要 songmid/hash
            const bili = (br.list || []).map(x => ({
              source: 'bili', bvid: x.bvid,
              name: x.name, singer: x.singer, duration: x.duration, play: x.play,
            }));
            // ★别直接 concat★ limit 只约束了常规源，B 站那路默认返 27 条，
            // 直接拼会让面板拿到 limit+27 条（实测 limit=8 返回 35 条，列表炸长）。
            // 按配额取：常规源优先，但给 B 站留名额 —— 否则常规源一占满，
            // B 站就一条都看不见，接这个兜底源等于白接。总数封顶 limit，
            // 任一路不足时用另一路剩下的补满。
            const biliQuota = Math.max(2, Math.min(6, Math.floor(limit / 3)));
            const normalQuota = Math.max(1, limit - biliQuota);
            let results;
            if (LX_PAUSED) {
              // 洛雪暂存：只有 B 站一路，不需要在两边分名额，直接按 limit 取
              results = bili.slice(0, limit);
            } else {
              results = normal.slice(0, normalQuota).concat(bili.slice(0, biliQuota));
              if (results.length < limit) {
                results = results.concat(
                  normal.slice(normalQuota), bili.slice(biliQuota),
                ).slice(0, limit);
              }
            }
            let reason = '';
            if (!results.length) reason = [nr.reason, br.reason].filter(Boolean).join('；') || '没搜到';
            log('[online] 「' + kw + '」' + (LX_PAUSED
              ? 'B 站 ' + bili.length + ' 条'
              : '常规源 ' + normal.length + ' 条 + B 站 ' + bili.length
                + ' 条 → 按 limit ' + limit + ' 取 ' + results.length
                + '（B 站配额 ' + biliQuota + '）')
              + '，取 ' + results.length);
            safeWsSend(ws, {
              type: 'musicResult', action: 'onlineSearch', ok: results.length > 0, kw,
              reason, results,
            });
          })
          .catch(e => safeWsSend(ws, { type: 'musicResult', action: 'onlineSearch', ok: false, reason: e.message }));
        break;
      }
      case 'musicOnlineEnqueue': {
        // 两种用法：给 kw（自己搜最佳并点）/ 给 result（点用户在面板里选中的那条）
        if (!state.cfg.musicOnlineEnabled || !onlineMusic) {
          safeWsSend(ws, { type: 'musicResult', action: 'onlineEnqueue', ok: false, reason: '在线音源未开启' });
          break;
        }
        if (!musicService) {
          safeWsSend(ws, { type: 'musicResult', action: 'onlineEnqueue', ok: false, reason: '音乐服务未启动' });
          break;
        }
        const target = msg.result && typeof msg.result === 'object' ? msg.result : null;
        const kw2 = String(msg.kw || '').trim();
        if (!target && !kw2) {
          safeWsSend(ws, { type: 'musicResult', action: 'onlineEnqueue', ok: false, reason: '没有指定要点的歌' });
          break;
        }
        const om = onlineMusic;
        const enqOpts = {
          uid: Number(msg.uid) || 0,
          uname: String(msg.uname || '面板点歌'),
          priority: msg.priority === true,
          bypass: true,   // 面板/主播点歌：豁免冷却与每人上限（跟本地歌库面板点歌同一口径）
        };
        log('[online] 在线点歌:', target ? (target.name + ' / ' + target.singer) : kw2);
        // ★v5.6 C2★ 面板路径的会话代数。下面那个 async IIFE 是脱离请求生命周期的，
        // 断开后它照样跑完，所以必须在入队前自己比对一次。
        const sid = state.sessionId;
        (async () => {
          const quality = state.cfg.musicOnlineQuality || '320k';
          let res = target
            ? await om.resolveOne(target, { quality })
            : (LX_PAUSED
              // ★v5.4★ 洛雪暂存后跳过洛雪搜索链 —— host 为 null 时 resolveSong 必然返回
              // 「音源宿主未启动」，白绕一圈还刷一条错误日志。直接落到下面的 B 站分支。
              ? { ok: false, reason: '洛雪已暂存' }
              : await om.resolveSong(kw2, {
                quality,
                maxTries: Number(state.cfg.musicOnlineMaxTries) || 5,
                log: (...a) => log(...a),
              }));

          // ★B 站兜底★ 常规源（酷我/酷狗）没拿到 → 再问 B 站。
          // 这就是"兜底源"的实际落点：常规源搜不到冷门歌、或者洛雪那批脚本全废的时候，
          // 这里仍然能把歌点出来。只在"给关键词"时兜底，用户在面板明确选了某一条就不换。
          if (!res.ok && !target && biliMusic && state.cfg.musicBiliEnabled !== false) {
            // ★先查索引：这个关键词上次点的是哪条★ 命中且缓存还在 → 一次搜索都不用发。
            // 跟弹幕路径同一套索引，面板和弹幕点同一首歌互相也能吃到。
            const memo = om.memoGet(kw2, { source: 'bili' });
            if (memo) {
              const rm = await om.resolveOne(memo, { quality });
              if (rm.ok && rm.cached) {
                res = rm;
                log('[online] 面板点歌命中索引：' + kw2 + '（跳过搜索，直接放缓存）');
              }
            }
          }
          if (!res.ok && !target && biliMusic && state.cfg.musicBiliEnabled !== false) {
            log(LX_PAUSED
              ? '[online] 面板点歌走 B 站源:'
              : '[online] 常规源没拿到（' + (res.reason || '未知') + '），回退 B 站源');
            try {
              const bs = await biliMusic.search(kw2, biliSearchOpts());
              if (bs.ok && bs.list.length) {
                // v5.4：洛雪暂存后 B 站是唯一源，至少试 5 条（跟弹幕路径同一口径）
                const want = LX_PAUSED
                  ? Math.max(5, Number(state.cfg.musicOnlineMaxTries) || 5)
                  : (Number(state.cfg.musicOnlineMaxTries) || 5);
                const tries = bs.list.slice(0, Math.min(want, bs.list.length));
                for (const item of tries) {
                  const r2 = await om.resolveOne(item, { quality });
                  if (r2.ok) { res = r2; break; }
                }
                if (!res.ok) res.reason = 'B 站试了 ' + tries.length + ' 条都没拿到';
              } else {
                res.reason = bs.reason || 'B 站没搜到';
              }
            } catch (e) {
              log('[online] B 站兜底异常:', e.message);
              res.reason = 'B 站搜索异常: ' + e.message;
            }
            // 记住这次选中的版本，下次同一个关键词直接找它
            if (res.ok && res.meta) om.memoSet(kw2, res.meta);
          }

          if (!res.ok) {
            log('[online] 在线点歌失败:', res.reason || '未知');
            safeWsSend(ws, { type: 'musicResult', action: 'onlineEnqueue', ok: false, reason: res.reason || '没拿到可用音频' });
            return;
          }
          const meta = res.meta || target || {};
          const track = {
            // ★id 用缓存文件名，不用歌曲 id★ 同一首歌不同平台 id 不同，
            // 用缓存文件名才能让「这首正在放」「已经在队列里」这两条判重规则认得出来。
            id: 'online:' + path.basename(res.file, path.extname(res.file)),
            path: res.file,
            title: meta.name || path.basename(res.file),
            artist: meta.singer || '',
            filename: path.basename(res.file),
            ext: path.extname(res.file),
            online: true,
          };
          // ★★v5.6 C2：断开/关页面之后不许再入队（面板路径）★★
          // 弹幕路径已在 dmOnlineFallback 里挡了一道，这里是另一条独立链路：
          // 主播在面板点了歌，紧接着断开或叉掉页面 —— 上面那个 async IIFE 脱离请求生命周期，
          // 下载完成照样入队，表现同样是「已经断开了音乐自己响」，而且 safeWsSend 只是发不出去，
          // 不会有任何报错提示。
          if (state.browserGone || sid !== state.sessionId) {
            log('[online] 已断开/换房间，丢弃在飞的面板点歌结果:', track.title || '');
            return;
          }
          const er = musicService.enqueueByTrack(track, enqOpts);
          log('[online] ' + (er.ok ? '入队成功' : '入队被拒: ' + er.reason) + '（' + track.title + '）');
          safeWsSend(ws, {
            type: 'musicResult', action: 'onlineEnqueue', ok: er.ok,
            reason: er.reason || '',
            track: { id: track.id, title: track.title, artist: track.artist },
            cached: !!res.cached, from: res.from || '', totalMs: res.totalMs || 0,
          });
        })().catch(e => {
          log('[online] 在线点歌异常:', e.message);
          safeWsSend(ws, { type: 'musicResult', action: 'onlineEnqueue', ok: false, reason: e.message });
        });
        break;
      }
      case 'musicOnlineCleanCache': {
        if (!onlineMusic) { safeWsSend(ws, { type: 'musicResult', action: 'onlineCleanCache', ok: false, reason: '在线音源未开启' }); break; }
        const c = onlineMusic.cleanCache();
        log('[online] 清理缓存:', c.removed, '个，剩', c.kept, '个');
        safeWsSend(ws, { type: 'musicResult', action: 'onlineCleanCache', ok: true, removed: c.removed, kept: c.kept, bytes: c.bytes });
        break;
      }
      case 'musicOnlineReload': {
        // v5.4：洛雪暂存时没有宿主可重扫 —— 返回成功 + 0 个新增，别让面板报「在线音源未开启」
        // （在线音源明明开着，只是没有脚本源了，报那个错会让少爷以为开关坏了）
        if (!lxHost) {
          safeWsSend(ws, {
            type: 'musicResult', action: 'onlineReload', ok: true, added: [],
            status: onlineStatusPayload(),
          });
          break;
        }
        log('[online] 重扫音源脚本…');
        lxHost.reload()
          .then(r => {
            log('[online] 重扫完成，新增', r.added.length, '个');
            safeWsSend(ws, { type: 'musicResult', action: 'onlineReload', ok: true, added: r.added, status: onlineStatusPayload() });
          })
          .catch(e => safeWsSend(ws, { type: 'musicResult', action: 'onlineReload', ok: false, reason: e.message }));
        break;
      }
      // 调试：注入一条假事件（仅 DM_DEBUG=1 生效）。
      // 为什么需要：真实弹幕只能从 B站 WS 进来，客户端没法伪造，
      // 而「弹幕点歌」这类功能必须端到端验证（配置下发→指令分支→朗读反馈→队列变化），
      // 总不能让观众真的打字来测。与已有的 /api/debug/* 端点同一套路，生产环境不生效。
      case 'debugEvent': {
        if (!process.env.DM_DEBUG || process.env.DM_DEBUG === '0') break;
        const fakeEv = msg.ev;
        if (!fakeEv || !fakeEv.type) break;
        handleEvent(fakeEv);
        ws.send(JSON.stringify({ type: 'debugEventAck', ok: true, ev: fakeEv.type }));
        break;
      }
      case 'test':
        pushSpeech('你好，这是测试语音，哔哩哔哩弹幕姬工作正常', 'test');
        break;
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong' }));
        break;
    }
  });
  ws.on('close', () => {
    // ★P2-2 已删死代码★ 原来这里有一段"当前推送对象交接"：
    //   if (state.client === ws) { state.client = null; for (...) state.client = c; }
    // 但 state.client 从头到尾没有任何读取点（真正发消息是 sendClient → 遍历 wss.clients），
    // 所以这段只是在维护一个没人看的变量。真正干活的多标签页保护是下面 otherLive 那段，原样保留。
    // 多标签页保护（真正的）：还有别的标签页连着 → 只记日志，不断 B站连接、不清队列
    // （之前 stopAll 在这个检查之前执行——注释说"多标签页保护"其实只保住了进程不退出，B站连接照样被掐）
    let otherLive = false;
    for (const c of wss.clients) { if (c !== ws && c.readyState === WebSocket.OPEN) { otherLive = true; break; } }
    if (otherLive) { log('浏览器断开（仍有其它标签页连着，保持运行）'); return; }
    state.browserGone = true;
    // 【断开即全停】最后一个标签页断开/刷新/关页 = 打断一切（不再保留 B站连接：重连已改 setInterval 不被节流，保留不再需要）
    stopAll('浏览器断开');
    // 【叉掉页面=彻底关闭】全部断开后 7 秒内无新连接（刷新/重开页面会重连并取消）→ 杀播放器 + 服务退出（释放端口）
    if (shutdownTimer) clearTimeout(shutdownTimer);
    shutdownTimer = setTimeout(() => {
      shutdownTimer = null;
      log('浏览器关闭超 7 秒未重连，弹幕姬彻底关闭（下次使用请双击 start.bat）');
      try { if (player && player.kill) player.kill(); } catch (e) { /* 忽略 */ }
      try { if (player && player.stdin) player.stdin.end(); } catch (e) { /* 忽略 */ }
      process.exit(0);
    }, 7000);
  });
});

// ---------------- 启动 ----------------
// 端口占用自动规避：默认端口被占（常见于上次没关干净/别的程序占用）→ 依次 +1 试 10 个口，
// 实际端口写入 save/port.txt（start.bat 读它决定浏览器打开哪个页面，换口后仍能自动开对）
let actualPort = parseInt(PORT, 10) || 3000;
function startListen(port, retriesLeft) {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && retriesLeft > 0) {
      // 关键：listen(port, cb) 内部是 once('listening', cb)，EADDRINUSE 失败不会自动移除这个成功回调——
      // 不清掉的话换口成功时新旧回调都触发，启动流程（initPlayer 等）会跑两遍（实测踩坑）
      server.removeAllListeners('listening');
      console.log('[启动] 端口 ' + port + ' 被占用，自动尝试 ' + (port + 1) + ' ...');
      startListen(port + 1, retriesLeft - 1);
      return;
    }
    console.error('[启动] 服务启动失败: ' + e.message);
    process.exit(1);
  });
  server.listen(port, () => {
    actualPort = port;
    loadConfig(); // 启动时加载 config.json（不存在则用 state.cfg 默认值）
    checkEventsLog(); // 事件日志超 3 天未用 → 清空（打开弹幕姬时执行）
    try { fs.mkdirSync(SAVE_DIR, { recursive: true }); } catch (e) { /* 忽略 */ }
    rotateDiagnoseLog(); // 诊断日志超 512KB 先归档（保留上一份 diagnose.old.log）
    rotateEventsLog();   // 事件日志超 2MB 先归档（保留上一份 events.old.log）
    try { fs.writeFileSync(path.join(SAVE_DIR, 'port.txt'), String(actualPort)); } catch (e) { /* 忽略 */ }
    if (actualPort !== (parseInt(PORT, 10) || 3000)) log('注意：默认端口被占用，本次自动换到端口 ' + actualPort);
    logEnvironment(); // 输出环境诊断块
    initPlayer(); // 启动系统播放器（晓晓WAV直出，免浏览器）
    initMusicService(); // 启动点歌机音乐服务（独立进程，与朗读解耦）
    initOnlineMusic();  // 在线音源（默认关；开了才起音源脚本子进程）
    console.log('==============================================');
    console.log('  B站语音弹幕姬 已启动');
    console.log(`  浏览器打开:  http://localhost:${actualPort}`);
    console.log('  关闭服务:   Ctrl+C');
    console.log('  v6.2 · runtime: node/' + process.version + ' · build: dm-2612-09C');
    console.log('==============================================');
  });
}
// ---------------- 退出清理（防子进程残留） ----------------
// 铁律：应用退出不许偷跑后台。正常情况下 server 退出 → stdin 管道关闭 → 子进程读到 EOF 自退；
// 但 Windows 下 Ctrl+C 有时是硬杀，管道不一定优雅关闭，子进程可能变孤儿 → 显式收一次。
// player.py 只认 __PURGE__（没有 __QUIT__），所以只对音乐进程做 dispose。
let exiting = false;
function gracefulExit(code) {
  if (exiting) return;
  exiting = true;
  try { if (musicService) musicService.dispose(); } catch (e) { /* 忽略 */ }
  // ★在线音源的子进程必须一起杀掉★ 否则退出后留一堆 node 进程（少爷铁律：不许偷跑后台）
  disposeOnlineMusic();
  setTimeout(() => process.exit(code), 600);
}
process.on('SIGINT', () => gracefulExit(0));
process.on('SIGTERM', () => gracefulExit(0));
process.on('SIGHUP', () => gracefulExit(0));

// 启动前清掉旧 port.txt（防 start.bat 读到上次的旧端口开错页面；监听成功后会立刻重写）
try { fs.unlinkSync(path.join(SAVE_DIR, 'port.txt')); } catch (e) { /* 忽略 */ }
startListen(actualPort, 10);
