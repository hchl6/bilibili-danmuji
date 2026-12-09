/**
 * 弹幕点歌指令（点歌机 P2）
 * =================================================
 * 从 server.js 抽出来的原因：
 *   1. server.js 已 2000+ 行，指令解析是纯字符串逻辑，混在里面反而看不清
 *   2. 纯逻辑才好测 —— 不用起服务、不用连 B站、不用开播放进程
 *
 * ★v4.4 结构改动：识别与执行分离★
 *   match(ev)  同步、纯函数：只判断"这是不是指令、是哪一条"。**必须同步**，
 *              因为调用方要用它的返回值决定「这条弹幕要不要继续走朗读流程」。
 *   run(m, ev) 异步：查权限（粉丝判定要发 HTTP 查粉丝列表，必然是异步）、执行、反馈。
 *   为什么要拆：权限矩阵里的「粉丝」身份必须异步判（见 server.js 的 isFan），
 *   如果整条指令都做成异步，"不是指令"的判断也会变成异步返回，
 *   普通弹幕就会被吞掉（返回值是 Promise，真值 → 调用方直接 return 了）。
 *
 * ★★v4.4 删掉了「首字快速筛」白名单★★
 *   原来有个 FIRST_CHAR_OK = /^[点點切下跳删刪清退不我查看]/ 做性能优化。
 *   它是个**静默杀手**：「取消点歌」的「取」、「停止点歌」的「停」都不在表里，
 *   于是这两条指令在第一步就被丢掉，不报错、没日志、观众以为点歌机坏了。
 *   实测栽了两次（先「取」后「停」）。8 条锚定正则第一条字符不符就返回，
 *   成本可以忽略 —— 用可维护性换这点性能不值得。
 *
 * 指令设计参考主流实现（2026-11-13 调研）：
 *   · 点歌姬：观众「点歌 歌名」，房管用 % 前缀
 *   · MusicMini：「#点歌 歌名」
 *   · bilibili-ordersong-plugin：「开头两个字是点歌即可」，观众只能操作自己的歌
 *
 * 本项目的取舍：
 *   1. 中文场景不加 # 前缀，分隔符可有可无（`点歌 光年` / `点歌光年` 都认）
 *   2. 权限由面板的 4×3 矩阵决定（切歌/暂停/清空/音量 × 房管/粉丝/非粉丝），见 server.js
 *   3. 多结果不取搜索第一条 —— 那是点歌姬被吐槽"点错版本"的根因；
 *      这里用本地歌库评分排序（歌名精确 > 前缀 > 包含，歌手加分，变体扣分）
 *   4. 指令弹幕本身不朗读，改为朗读执行结果
 */

const MUSIC_CMD = {
  // 全串匹配的一律放前面，「点歌」这种前缀匹配垫底（否则「点歌台」会被当成「点歌 台」）
  cancel: /^(?:取消点歌|取消點歌|退歌|不点了)$/,
  queue: /^(?:点歌台|點歌臺|查看队列|查看佇列|看队列|我的歌|歌单|歌單)$/,
  // ★★v5.0 口令收口（少爷定）★★ 面板权限矩阵里那 5 个操作，口令一律只留"主口令"，
  // 之前那些宽容别名（暂停/暂停一下/停止/停止音乐/继续播放/恢复/接着放/下一首/跳过/换一首/
  // 清除队列/全部清空/停止点歌/大声一点/响一点…）**全部删掉**，面板气泡也只写主口令。
  // 理由：别名越多，观众记不住、主播也讲不清；而且像「播放」这种词太常见，容易把正常弹幕吃掉。
  // 唯一的例外是**繁体写法**（點歌/暫停音樂/清空佇列/大聲點…）—— 那不是别名，是同一句口令的
  // 字形变体，用繁体输入法的观众照样打得出，留着不增加认知负担。
  pause: /^(?:暂停音乐|暫停音樂)$/,
  resume: /^(?:播放音乐|播放音樂)$/,
  skip: /^(?:切歌)$/,
  remove: /^(?:删歌|刪歌|删掉|刪掉)[\s:：,，、]*(\d{1,2})$/,
  clear: /^(?:清空队列|清空佇列)$/,
  // ---------- 音量（v5.0 收口）----------
  // 加减只留「音乐大声点 / 音乐小声点」（少爷定的措辞，别改成"大声点/小声点"），
  // 绝对值只留「音量50」这一种写法。
  volUp: /^(?:音乐大声点|音樂大聲點)$/,
  volDown: /^(?:音乐小声点|音樂小聲點)$/,
  volSet: /^音量[\s:：]*(\d{1,3})\s*%?$/,
  // 前缀匹配，必须最后判
  add: /^(?:点歌|點歌)[\s:：,，、#\-]*([\s\S]*)$/,
};

// 音量口令每次的步进（少爷定的：每次百分之十）
const VOLUME_STEP = 10;

const MAX_TITLE_LEN = 20;   // 点歌关键词长度上限（B站弹幕最多 30 字，留余量给前缀）

/**
 * ★v5.4 失败原因「对观众友好化」（少爷 2026-11-30）★
 * 背景：点歌失败时 `say(r.reason)` 会把 reason **原样念出来**，而 reason 里可能带
 * 排查用的技术信息 —— 实测会念出这种句子：
 *   「B 站搜索返回 code=-352 请求被拦截」
 *   「playurl code=87008 需要登录，账号 Cookie 缺失或失效」
 *   「B 站搜索异常: fetch failed」
 * 这是给主播看日志用的，念给直播间观众只会让全场懵。所以过了这道闸：
 * 凡是命中技术特征、或者太长念不完的，统一换成一句人话；技术细节仍然进日志，
 * 主播该看到的照样能看到。
 */
const TECH_REASON = /(code\s*=|playurl|wbi|dash|m4s|https?\b|ECONN|ETIMEDOUT|ENOTFOUND|fetch|JSON|stack|undefined|null|Error|异常|宿主|未启动|失败.*[:：]|\b\d{3}\b.*拦截)/i;
const AUDIENCE_FAIL = '这首没找到，换一首试试';

/** 把内部 reason 翻成观众能听懂的话。正常话术（冷却中/稍后再点）原样保留 */
function audienceReason(reason) {
  const s = String(reason || '').trim();
  if (!s) return '没找到这歌';
  if (TECH_REASON.test(s)) return AUDIENCE_FAIL;
  if (s.length > 28) return AUDIENCE_FAIL;   // 太长观众听完都忘了前半句
  return s;
}

/**
 * 全角转半角。
 * 观众用中文输入法容易打出全角符号：「点歌　光年」（全角空格）、「删歌　２」（全角数字），
 * 不转的话正则匹配不上，观众会觉得「点了没反应」。
 */
function toHalfWidth(s) {
  return String(s || '').replace(/[\uFF01-\uFF5E\u3000]/g, c =>
    c === '\u3000' ? ' ' : String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
}

/**
 * 同步识别：这条弹幕是不是点歌指令？
 * @returns {null | {action:string, text:string, kw?:string, pos?:number}}
 *   action: add | cancel | queue | pause | resume | skip | remove | clear | volUp | volDown | volSet
 */
function match(ev) {
  const raw = String((ev && ev.text) || '').trim();
  if (!raw) return null;
  const text = toHalfWidth(raw).trim();
  if (!text) return null;

  let m;
  if ((m = text.match(MUSIC_CMD.remove))) return { action: 'remove', text, pos: parseInt(m[1], 10) };
  if (MUSIC_CMD.cancel.test(text)) return { action: 'cancel', text };
  if (MUSIC_CMD.queue.test(text)) return { action: 'queue', text };
  if (MUSIC_CMD.pause.test(text)) return { action: 'pause', text };
  if (MUSIC_CMD.resume.test(text)) return { action: 'resume', text };
  if (MUSIC_CMD.skip.test(text)) return { action: 'skip', text };
  if (MUSIC_CMD.clear.test(text)) return { action: 'clear', text };
  if (MUSIC_CMD.volUp.test(text)) return { action: 'volUp', text };
  if (MUSIC_CMD.volDown.test(text)) return { action: 'volDown', text };
  if ((m = text.match(MUSIC_CMD.volSet))) return { action: 'volSet', text, num: parseInt(m[1], 10) };
  if ((m = text.match(MUSIC_CMD.add))) return { action: 'add', text, kw: String(m[1] || '').trim() };
  return null;
}

/**
 * @param {object} opts
 *   getService  () => MusicService | null        懒取，避免模块加载顺序问题
 *   isAdmin     (ev) => boolean                 同步判定房管/主播（点歌豁免也用这个）
 *   canOperate  async (ev, action, admin) => bool  权限矩阵判定（action: skip/pause/clear/volume）
 *   getVolume   () => number                    当前音乐音量 0-100
 *   setVolume   (v) => number                   设音乐音量（服务端负责 clamp + 推给播放器 + 广播面板）
 *   say         (text) => void                  朗读反馈
 *   log         (...args) => void
 *   onOnlineFallback  async (kw, ev, admin) => ({ok, position, title, reason}) | null
 *               本地歌库没命中时的在线回落（v5.2+）。不传 = 关掉回落，保持"没找到"。
 *   canOnlineFallback   () => boolean            同步：回落当前能不能用（不能就退回"没找到"）
 *   isLocalEnabled      () => boolean            同步：这次点歌要不要先搜本地歌库（v5.3）。
 *               返回 false = 跳过本地直接走在线；调用方不传时默认 true（老行为）。
 */
/**
 * 播报用的短歌名。
 * ★不能靠字符串格式猜★ 本地歌库文件名是「歌手 - 歌名」（`G.E.M.邓紫棋 - 光年之外.mp3`），
 * 而在线点歌给的 title 是纯歌名。旧写法 `/^[^-]{1,20}\s-\s/` 一律剥前半段：
 *   · 本地数据「歌手 - 歌名」→ 正确留下歌名
 *   · 歌名本身带破折号（"xxx - Remastered"）→ 把歌名吃掉
 * 而"干脆不剥"更糟：歌手名占满 12 字预算，歌名被截掉（实测 "G.E.M.邓紫棋 - " 就满了）。
 * 所以改成用 artist 字段判断——标题是「A - B」且 A 或 B 正好等于歌手名，才去掉歌手那半。
 * @param title    曲目标题（可能是「歌手 - 歌名」，也可能就是歌名）
 * @param artist   歌手名（用来判断哪半是歌手，可空）
 * @param fallback 标题为空时的兜底（通常是用户点的关键词）
 */
function shortTitleOf(title, artist, fallback) {
  let t = String(title || fallback || '')
    .replace(/\.(mp3|flac|wav|ogg|m4a|m4s|mp4|aac)$/i, '')
    .trim();
  // ★B 站视频标题必须清洗★ 观众点歌走 B 站兜底时，标题长这样：
  //   【𝐇𝐢-𝐑𝐞𝐬无损音质】｜《稻香》- 周杰伦 -'还记得你说家是唯一的城堡'
  //   【4K修复】周杰伦 - 晴天MV 2160P修复版
  // 直接截前 12 字会播成"【Hi-Res无损音质】｜《稻"，观众完全听不出是哪首。
  // 两步：书名号里几乎总是歌名 → 优先取；没有书名号就剥掉开头的【】[ ]标签。
  const bm = t.match(/《([^》]{1,40})》/);
  if (bm) {
    t = bm[1].trim();
  } else {
    t = t.replace(/^\s*[【\[][^】\]]{0,20}[】\]]\s*/g, '').trim();
  }
  // 再用 artist 判断「歌手 - 歌名」是哪一半（本地歌库文件名就是这格式）
  const a = String(artist || '').trim();
  const mm = t.match(/^(.{1,30}?)\s+-\s+(.+)$/);
  if (mm && a) {
    const left = mm[1].trim();
    const right = mm[2].trim();
    if (left === a) t = right;        // 「歌手 - 歌名」
    else if (right === a) t = left;   // 「歌名 - 歌手」
  }
  return t.slice(0, 12);
}

function createMusicCommand(opts) {
  const getService = opts.getService || (() => null);
  const isAdminFn = opts.isAdmin || (() => false);
  const canOperate = opts.canOperate || (async (ev, action, admin) => admin);
  const getVolume = opts.getVolume || (() => 0);
  const setVolume = opts.setVolume || (v => v);
  const say = opts.say || (() => {});
  const log = opts.log || (() => {});
  const onOnlineFallback = opts.onOnlineFallback || null;
  // 同步判"回落当前能不能用"。不能省这一步：不可用时必须完全退回"没找到xx这歌"，
  // 否则会先说"搜索歌曲中"再报"在线音源没开"——多一条无意义朗读，还占掉一条提示音
  const canOnlineFallback = opts.canOnlineFallback || (() => true);
  // 同步判"这次点歌要不要先搜本地歌库"（v5.3，少爷 2026-11-27 要求本地/在线分开）。
  // 关掉 = 跳过本地直接走在线。默认 () => true，保持不传时的老行为。
  const isLocalEnabled = opts.isLocalEnabled || (() => true);

  const notify = pushEvent => { try { pushEvent && pushEvent(); } catch (e) { /* 忽略 */ } };

  // 权限不够时给一句能听懂的话（不同动作说法不同，观众才知道找谁）
  const DENY_TEXT = {
    add: '你没有点歌权限',
    skip: '你没有切歌权限',
    pause: '你没有暂停权限',
    clear: '你没有清空队列权限',
    volume: '你没有调音量的权限',
  };

  async function run(m, ev, pushEvent) {
    const svc = getService();
    if (!svc) return false;
    const admin = !!isAdminFn(ev);

    // 统一权限出口：先算 admin，再交给矩阵
    // v5.0：点歌也纳入矩阵（少爷要求「操作权限再加个点歌权限」）；
    //        取消点歌 / 查队列仍对所有人开放（取消只能动自己的，由 svc 保证）
    const PROTECTED = { add: 1, skip: 1, clear: 1, pause: 1, volume: 1 };
    const allow = async action => {
      if (m.action === 'pause' || m.action === 'resume') action = 'pause';  // 能暂停就能继续
      if (PROTECTED[action]) return await canOperate(ev, action, admin);
      return true;
    };

    switch (m.action) {
      // ---------- 点歌 ----------
      case 'add': {
        if (!await allow('add')) { say(DENY_TEXT.add, 'fail'); log('[music] 弹幕点歌被拒（无点歌权限） | 来自', ev.uname); return true; }
        const kw = m.kw;
        if (!kw) { say('点歌格式，点歌 加 歌名', 'fail'); return true; }
        if (kw.length > MAX_TITLE_LEN) { say('歌名太长了', 'fail'); return true; }

        // ★v5.3 本地 / 在线分开★ 本地关掉就不搜索，直接走在线回落。
        // 只跳过"搜索本地"这一步，不影响面板手动搜本地歌库、也不影响已经在放的本地歌。
        const localOn = isLocalEnabled();
        const hits = localOn ? svc.search(kw, 1) : [];
        if (!hits.length) {
          // ★本地没命中 → 转在线找（v5.2+）★
          // 这里绝对不能 await：handleMusicCommand 里所有指令共用一条 musicCmdChain
          // 串行链，await 一次几秒的联网下载会把后面所有观众的点歌/切歌一起堵住。
          // 所以 fire-and-forget，立刻 return true（这条弹幕算"已受理"），结果再补一句朗读。
          if (onOnlineFallback && canOnlineFallback()) {
            // 本地开着却没命中 → 说"本地没有"观众才明白为啥要等；本地本来就是关的，
            // 再说"本地没有"会让他以为系统在乱搜（他压根没指望本地）
            // ★v5.3.1 文案改动（少爷 2026-11-28）★ 原「去网上找」→「搜索歌曲中」。
            // 后面跟逗号是为了让 TTS 断句：「搜索歌曲中，孤勇者」而不是「搜索歌曲中孤勇者」。
            say((localOn ? '本地没有，搜索歌曲中，' : '搜索歌曲中，') + kw.slice(0, 8));
            log(localOn ? '[music] 弹幕点歌本地未命中，转在线搜索:'
              : '[music] 本地点歌已关闭，直接在线搜索:', kw, '| 来自', ev.uname);
            Promise.resolve()
              .then(() => onOnlineFallback(kw, ev, admin))
              .then(r => {
                if (r && r.ok) {
                  notify(pushEvent);
                  const t = shortTitleOf(r.title, r.artist, kw);
                  say('点歌成功，' + t + '，第' + r.position + '位');
                  log('[music] 弹幕在线点歌:', r.title, '| 来自', ev.uname, '| 第', r.position, '位',
                    r.from ? '（' + r.from + '）' : '');
                } else {
                  // ★v5.4★ 过一道观众友好化 —— reason 可能是 code=-352 那种技术串
                  say(audienceReason(r && r.reason), 'fail');
                  log('[music] 弹幕在线点歌失败:', kw, '|', (r && r.reason) || '未知', '| 来自', ev.uname);
                }
              })
              .catch(e => log('[music] 在线回落异常:', e.message));
            return true;
          }
          // ★本地关 + 在线也没法用 = 观众根本没地方点★
          // 这时候说"没找到xx这歌"是假话（压根没搜），要说清"用不了"，主播一听就知道要去开哪个开关
          if (!localOn) {
            say('点歌暂时用不了', 'fail');
            log('[music] 弹幕点歌无处可去：本地已关闭，且在线回落不可用 |', kw, '| 来自', ev.uname);
            return true;
          }
          say('没找到' + kw.slice(0, 8) + '这歌', 'fail');
          log('[music] 弹幕点歌未命中:', kw, '| 来自', ev.uname);
          return true;
        }
        const track = hits[0];
        // ★主播/房管豁免冷却与每人上限★（队列容量、黑名单、重复歌仍受限制）
        const r = svc.enqueueByTrack(track, { uid: ev.uid, uname: ev.uname, bypass: admin });
        if (r.ok) {
          notify(pushEvent);
          const shortTitle = shortTitleOf(track.title, track.artist);
          say('点歌成功，' + shortTitle + '，第' + r.position + '位');
          log('[music] 弹幕点歌:', track.title, '| 来自', ev.uname, '| 第', r.position, '位',
            admin ? '（管理员豁免）' : '');
        } else {
          say(r.reason || '点歌失败', 'fail');
          log('[music] 弹幕点歌被拒:', track.title, '|', r.reason, '| 来自', ev.uname);
        }
        return true;
      }

      // ---------- 取消自己的点歌 ----------
      case 'cancel': {
        const it = svc.cancelMine(ev.uid, ev.uname);
        if (it) {
          notify(pushEvent);
          say('已取消点歌');
          log('[music] 取消点歌:', it.track.title, '| 来自', ev.uname);
        } else {
          say('你没有排队的歌', 'fail');
        }
        return true;
      }

      // ---------- 查看队列 ----------
      case 'queue': {
        const st = svc.status();
        notify(pushEvent);
        if (m.text === '我的歌') {
          const mine = svc.listMine(ev.uid, ev.uname);
          say(mine.length ? '你排了' + mine.length + '首，第' + mine[0].pos + '位' : '你没有排队的歌');
        } else if (!st.current && !st.size) {
          say('队列是空的');
        } else if (st.current) {
          const now = String(st.current.title).slice(0, 10);
          say((st.paused ? '暂停在' : '正在放') + now + '，还排了' + st.size + '首');
        } else {
          say('还排了' + st.size + '首');
        }
        return true;
      }

      // ---------- 暂停 / 继续 ----------
      case 'pause': {
        if (!await allow('pause')) { say(DENY_TEXT.pause, 'fail'); log('[music] 弹幕暂停被拒 | 来自', ev.uname); return true; }
        if (!svc.playing) { say('现在没有在放的歌', 'fail'); return true; }
        const ok = svc.pause();
        notify(pushEvent);
        say(ok ? '已暂停' : '暂停失败', ok ? 'ok' : 'fail');
        log('[music] 弹幕暂停', ok ? '成功' : '失败', '| 操作人', ev.uname);
        return true;
      }
      case 'resume': {
        if (!await allow('pause')) { say(DENY_TEXT.pause, 'fail'); log('[music] 弹幕继续被拒 | 来自', ev.uname); return true; }
        if (!svc.playing) { say('现在没有在放的歌', 'fail'); return true; }
        const ok = svc.resume();
        notify(pushEvent);
        say(ok ? '继续播放' : '播放失败', ok ? 'ok' : 'fail');
        log('[music] 弹幕继续播放', ok ? '成功' : '失败', '| 操作人', ev.uname);
        return true;
      }

      // ---------- 切歌 ----------
      case 'skip': {
        if (!await allow('skip')) { say(DENY_TEXT.skip, 'fail'); log('[music] 弹幕切歌被拒 | 来自', ev.uname); return true; }
        const it = svc.skip();
        notify(pushEvent);
        // it 为 null = 队列里没有待播歌曲（当前这首不会被停掉），见 MusicService.skip
        say(it ? '切歌' : '队列暂时没有歌曲', it ? 'ok' : 'fail');
        log('[music] 弹幕切歌 →', it ? it.track.title : '(队列暂时没有歌曲，不切)', '| 操作人', ev.uname);
        return true;
      }

      // ---------- 删歌（管理操作，只认房管/主播）----------
      case 'remove': {
        if (!admin) { say('只有房管能删歌', 'fail'); log('[music] 弹幕删歌被拒 | 来自', ev.uname); return true; }
        const it = svc.removeAt(m.pos);
        notify(pushEvent);
        say(it ? '已删除第' + m.pos + '首' : '没有第' + m.pos + '首', it ? 'ok' : 'fail');
        log('[music] 弹幕删歌 第' + m.pos + '首 →', it ? it.track.title : '(不存在)', '| 操作人', ev.uname);
        return true;
      }

      // ---------- 清空队列 ----------
      case 'clear': {
        if (!await allow('clear')) { say(DENY_TEXT.clear, 'fail'); log('[music] 弹幕清空被拒 | 来自', ev.uname); return true; }
        const n = svc.clearQueue();
        notify(pushEvent);
        // "清空了 N 首" 算成功；"本来就空的" 属于没做成，归失败提示音那一类
        // （否则用户嫌吵关掉失败提示音，这句还会冒出来）
        say(n ? '已清空' + n + '首' : '队列本来就是空的', n ? 'ok' : 'fail');
        log('[music] 弹幕清空队列，清除', n, '首 | 操作人', ev.uname);
        return true;
      }

      // ---------- 音量 ±10%（v4.4）----------
      case 'volUp':
      case 'volDown': {
        if (!await allow('volume')) { say(DENY_TEXT.volume, 'fail'); log('[music] 弹幕调音量被拒 | 来自', ev.uname); return true; }
        const up = m.action === 'volUp';
        const cur = Math.max(0, Math.min(100, Math.round(Number(getVolume()) || 0)));
        const next = Math.max(0, Math.min(100, cur + (up ? VOLUME_STEP : -VOLUME_STEP)));
        // 到顶/到底就别折腾了，直接回一句，免得观众狂刷指令
        if (next === cur) {
          say(up ? '音量已经最大了' : '音量已经最小了', 'fail');
          log('[music] 弹幕调音量 已到边界', cur + '%', '| 操作人', ev.uname);
          return true;
        }
        const applied = setVolume(next);
        notify(pushEvent);
        say('音量' + applied + '%');
        log('[music] 弹幕调音量', cur + '% → ' + applied + '%', '| 操作人', ev.uname);
        return true;
      }

      // ---------- 音量绝对值（v5.0）：歌曲音量50 ----------
      case 'volSet': {
        if (!await allow('volume')) { say(DENY_TEXT.volume, 'fail'); log('[music] 弹幕调音量被拒 | 来自', ev.uname); return true; }
        const cur = Math.max(0, Math.min(100, Math.round(Number(getVolume()) || 0)));
        const want = Math.max(0, Math.min(100, Math.round(Number(m.num) || 0)));   // 超 100 按 100
        if (want === cur) {
          say('音量已经是' + cur + '%', 'fail');
          log('[music] 弹幕调音量 已是目标值', cur + '%', '| 操作人', ev.uname);
          return true;
        }
        const applied = setVolume(want);
        notify(pushEvent);
        say('音量' + applied + '%');
        log('[music] 弹幕调音量', cur + '% → ' + applied + '%', '| 操作人', ev.uname);
        return true;
      }

      default:
        return false;
    }
  }

  // ★P2-2 已删导出字段 isAdmin★ 原来这里返回 `{ match, run, isAdmin: isAdminFn }`，
  // 但全项目只消费 musicCommand.match / musicCommand.run，没有任何地方读 .isAdmin
  //（server.js 里的 ev.isAdmin / opts.isAdmin 都是别的对象，与这个导出无关）。
  // isAdminFn 本身仍在内部用于房管豁免判定，所以变量保留、只删多余的导出。
  return { match, run };
}

module.exports = { createMusicCommand, match, MUSIC_CMD, toHalfWidth, MAX_TITLE_LEN, VOLUME_STEP, audienceReason };
