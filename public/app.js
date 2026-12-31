if (typeof module === 'undefined' && window.console && console.info) console.info('ui/panel v6.3 · dm-2612-31A');   // P4-3b：Node require 时（module 存在）跳过
// 内嵌兜底音色表：权威数据源是服务端 voices.json（经 /api/voices 下发），此处仅保证接口失败时页面可用
let VOICES = ['晓晓(女·普通话)', '晓伊(女·活泼)', '云希(男·普通话)', '云健(男·沉稳)', '云扬(男·新闻)'];
const $ = id => document.getElementById(id);

// 用 VOICES 重建 6 个音色下拉（全局音色 + 5 个分事件音色），保留当前选中值；值不在新表时回退默认
function rebuildVoiceOptions() {
  ['voice', 'voiceDanmaku', 'voiceEnter', 'voiceGift', 'voiceSC', 'voiceGuard'].forEach(id => {
    const s = $(id);
    if (!s) return;
    const cur = s.value;
    s.innerHTML = '';
    if (id !== 'voice') {
      const d0 = document.createElement('option'); d0.value = ''; d0.textContent = '跟随默认'; s.appendChild(d0);
    }
    VOICES.forEach(v => { const o = document.createElement('option'); o.value = v; o.textContent = v; s.appendChild(o); });
    s.value = cur;
    if (s.value !== cur) s.value = id === 'voice' ? VOICES[0] : ''; // 旧值被新表移除 → 全局回首项，分事件回"跟随默认"
  });
}

// ---- 播报状态显示 ----
// 架构：音频由服务端系统直出（Edge TTS 合成 → Python winsound 播放，不经浏览器，不受自动播放策略限制）
// 前端只负责显示"正在念什么"，不参与音频解码与播放

/**
 * 状态条单段渲染：文字 + 是否高亮 + 超长才来回滚。
 * ★为什么"超长才滚"而不是一律滚★ 「空闲」「未放歌」这种三个字也在晃，
 * 比不滚更干扰；只有真被裁掉的文字（歌名带歌手、弹幕很长）才值得动起来。
 * ★防御假 DOM★ 测试环境（test-panel-render）里元素只有 id/textContent/style 等最小字段，
 * 没有 querySelector，style 也没有 setProperty —— 这里每一处都要先判存在再调，
 * 否则一个 UI 辅助函数会把整套渲染测试拖垮。
 */
function npRender(id, text, on) {
  const box = $(id);
  if (!box || typeof box.querySelector !== 'function') return;
  const tx = box.querySelector('.np-tx');
  if (!tx) return;
  const inner = (typeof tx.querySelector === 'function' ? tx.querySelector('span') : null) || tx;
  const t = String(text == null ? '' : text);
  if (inner.textContent !== t) inner.textContent = t;
  box.title = t;                        // 滚不过来 / 被裁掉时，悬停还能看全
  if (box.classList && box.classList.toggle) box.classList.toggle('on', !!on);
  if (inner.style && typeof inner.style.removeProperty === 'function') inner.style.removeProperty('--np-dist');
  if (tx.classList && tx.classList.remove) tx.classList.remove('roll');
  // 先撤掉上一轮的滚动状态再量宽度：带着旧 transform 量出来的值不准
  const over = (Number(inner.scrollWidth) || 0) - (Number(tx.clientWidth) || 0);
  if (over > 6) {                       // 留 6px 容差，免得差一两个像素就在抖
    if (inner.style && typeof inner.style.setProperty === 'function') {
      inner.style.setProperty('--np-dist', (-over - 4) + 'px');
    }
    // 速度固定约 26px/s：距离越长给的时间越多，单位时间移动量一致，读起来才不别扭
    if (inner.style) inner.style.animationDuration = Math.max(3, Math.round((over + 4) / 26)) + 's';
    if (tx.classList && tx.classList.add) tx.classList.add('roll');
  }
}

function setSpeaking(text) {
  npRender('npSpeech', text, true);
  document.title = `🔊 ${String(text).slice(0, 18)}`; // 切标签页也能看到在播什么
}
function setSpeakEnd() {
  npRender('npSpeech', '空闲', false);
  document.title = 'B站语音弹幕姬';
}

// ---- 链路健康度显示 ----
// 目的：解决最常见的误判——"连上了却一条弹幕都没有，到底是房间没人说话，还是程序坏了？"
// 服务端每 5 秒推 dmStats（在任何过滤之前统计的协议层原始计数），这里翻译成人话。
function fmtAgo(ms) {
  const s = Math.floor(Number(ms) / 1000);
  if (!isFinite(s) || s < 0) return '—';
  if (s < 60) return s + ' 秒前';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' 分钟前';
  return Math.floor(m / 60) + ' 小时前';
}
function renderDmHealth(m) {
  const el = $('dmHealth');
  if (!el) return;
  if (m && m.stopped) { el.textContent = ''; return; }
  const sec = Number(m && m.onlineSec) || 0;
  const dm = Number(m && m.danmaku) || 0;
  const tot = Number(m && m.total) || 0;
  const dur = sec >= 60 ? Math.floor(sec / 60) + ' 分钟' : sec + ' 秒';
  let color = '#8b93a7';
  let text;
  if (dm > 0) {
    color = '#4ade80';
    text = '已监听 ' + dur + ' · 本场收到 ' + dm + ' 条弹幕（最后一条 ' + fmtAgo(m.lastAgoMs) + '）';
  } else if (tot > 0) {
    color = '#fbbf24';
    text = '已监听 ' + dur + ' · 通道正常（收到 ' + tot + ' 条其他事件），但还没人发弹幕';
  } else if (sec < 30) {
    text = '正在监听…（已 ' + dur + '）';
  } else {
    color = '#fbbf24';
    text = '已监听 ' + dur + '，协议层一条消息都没收到 —— 多半是直播间没人说话或未开播；若确定有人发言，把「导出日志」发给作者';
  }
  el.style.color = color;
  el.textContent = text;
}

// ---- WebSocket（自动重连 + 心跳保活） ----
let ws = null;
let wsReconnectTimer = null;
let wsPingTimer = null;

// ================= 点歌机 =================
// ================= 前端最小 store（P3-2）=================
// 4 类"多处写、多处读"的状态收进来：配置 / 连接 / 音乐 / 搜索结果。
// 写入口只有 storeSet；渲染函数缺参时从 dmStore 读（真页面里 dmStore 恒存在，测试沙箱里用 typeof 防御）。
const dmStore = {
  cfg: null,
  conn: { state: 'idle', msg: '', ok: false },
  music: null,
  search: { local: { items: [], kw: '' }, online: { items: [], kw: '' } },
};

function storeSet(patch) {
  if (!patch) return dmStore;
  if (patch.cfg !== undefined) dmStore.cfg = patch.cfg;
  if (patch.conn) dmStore.conn = Object.assign({}, dmStore.conn, patch.conn);
  if (patch.music !== undefined) dmStore.music = patch.music;
  if (patch.search) {
    ['local', 'online'].forEach(k => {
      if (patch.search[k]) dmStore.search[k] = Object.assign({}, dmStore.search[k], patch.search[k]);
    });
  }
  return dmStore;
}

let musicLibTotal = 0;
let musicLastStatus = null;

// 歌名/歌手来自文件名，可能含 & < > " ' → 必须转义，否则 innerHTML 会被撑破（XSS）
function mqEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function musicSetLibraryInfo(total) {
  musicLibTotal = total || 0;
  $('musicLibInfo').textContent = `歌库 ${musicLibTotal} 首`;
}

function renderMusicStatus(st) {
  if (!st) st = (typeof dmStore !== 'undefined') ? dmStore.music : null;   // ★P3-2★ 缺参从 store 读
  if (!st) return;
  if (typeof storeSet === 'function') storeSet({ music: st });            // ★P3-2★ 写入口只有 storeSet
  musicLastStatus = st;
  musicSetLibraryInfo(st.libraryCount || 0);
  // 歌库目录由服务端下发（绝对路径），回填到输入框 —— 让主播一眼看到"歌到底该放哪"，
  // 而不是去猜程序装在哪了。
  // ★v6.3（P0-3）这两条判断都不能省★
  // ① **输入框聚焦中不得覆盖**：musicStatus 是随播放状态高频广播的（每次切歌、每次队列变化都发），
  //    无条件赋值会把用户打到一半的 "D:\我的歌" 冲成服务端的旧值 —— 表现为"输入框自己在跳"，
  //    而且用户完全没法输入。
  // ② dirLocked（DM_MUSIC_DIR 锁定时）→ 只读 + 说明原因。不给"能改但改了没用"的假开关。
  const dirEl = $('musicDir');
  if (dirEl) {
    if (st.dir && document.activeElement !== dirEl) dirEl.value = st.dir;
    const locked = !!st.dirLocked;
    if (dirEl.readOnly !== locked) dirEl.readOnly = locked;
    dirEl.style.color = locked ? 'var(--dim)' : '';
    dirEl.style.cursor = locked ? 'default' : '';
    dirEl.title = locked
      ? '歌库目录已被环境变量 DM_MUSIC_DIR 锁定为 ' + (st.dir || '') + '，面板无法修改'
      : '点歌机的本地歌库目录。可以填任意绝对路径（如 D:\\我的歌）；留空用默认的 save\\music。改完点「应用」。';
  }
  // 正在播放
  const now = $('musicNow');
  if (st.current) {
    now.style.display = 'flex';
    const title = st.current.title || '';
    const artist = st.current.artist || '';
    $('musicNowTitle').textContent = title;
    $('musicNowTitle').title = artist ? title + ' - ' + artist : title;
    $('musicNowBy').textContent = st.current.uname ? ('← ' + st.current.uname) : '';
  } else {
    now.style.display = 'none';
  }
  // 暂停/播放按钮：按实际状态切文案（暂停中显示「播放」），没在放歌时禁用
  const pbtn = $('btnMusicPause');
  if (pbtn) {
    const paused = !!st.paused;
    pbtn.textContent = paused ? '播放' : '暂停';
    pbtn.classList.toggle('on', paused);
    pbtn.disabled = !st.current;
  }
  // 等待队列
  const q = st.queue || [];
  $('musicQueueInfo').textContent = q.length ? `队列 ${q.length} 首` : '队列空闲';
  if (!q.length) {
    $('musicQueue').innerHTML = '';
  } else {
    $('musicQueue').innerHTML = q.map(it => {
      const t = mqEsc(it.title);
      const a = mqEsc(it.artist || '');
      return `<div class="mq-item${it.priority ? ' pri' : ''}">
        <span class="pos">${it.pos}</span>
        <span class="t" title="${t}${a ? ' - ' + a : ''}">${t}</span>
        <span class="by">${mqEsc(it.uname || '')}</span>
        <span class="x" data-del="${it.pos}" title="移出队列">✕</span>
      </div>`;
    }).join('');
  }

  // ★状态条右段（音乐）★ 和中栏 #musicNow 分工不同：那个带暂停/切歌按钮、是**操作区**，
  // 而且没歌时 display:none 整块消失；这条是**只读总览**，永远有字 —— 主播不用再猜
  // "是没歌、还是队列空、还是功能被关了"。
  // 放在函数末尾是为了复用上面已经算好的 q，不重复取一遍 st.queue。
  if (st.current) {
    const tt = st.current.title || '';
    const ar = st.current.artist || '';
    const by = st.current.uname ? '  ← ' + st.current.uname : '';
    npRender('npMusic', (ar ? tt + ' - ' + ar : tt) + by, true);
  } else if (q.length) {
    npRender('npMusic', '队列 ' + q.length + ' 首等待', true);
  } else {
    // disabled 表示点歌总开关关着 —— 明说一句，别让人以为"程序卡了/坏了"
    npRender('npMusic', st.disabled ? '点歌未启用' : '未放歌', false);
  }
}

// ---------------- 搜索结果渲染 + SearchController（P3-1） ----------------
// 两套搜索（本地歌库 #musicResults / 在线搜歌 #onlineResults）的**差异全部收进参数**：
//   · cfg.emptyHtml / cfg.itemHtml —— 只有占位文案与条目模板不同
//   · collapseOnClear —— 本地保留占位文案(false)，在线收起回「没搜过」(true)
// 交互/清空/缓存/迟到结果闸门只此一份（SearchController）—— 不再各写一套 clear/doSearch。
function renderSearchList(box, list, kw, cfg) {
  if (!box || !cfg) return;
  const arr = Array.isArray(list) ? list : [];
  if (cfg.collapseOnClear) box.style.display = '';
  if (!arr.length) { box.innerHTML = cfg.emptyHtml(kw || ''); return; }
  box.innerHTML = arr.map((it, i) => cfg.itemHtml(it, i)).join('');
}

const LOCAL_SEARCH_CFG = {
  collapseOnClear: false,
  emptyHtml: kw => `<div class="mq-empty">${kw ? '没有搜到「' + mqEsc(kw) + '」' : '输入歌名或歌手搜索'}</div>`,
  itemHtml: t => {
    const title = mqEsc(t.title);
    const a = mqEsc(t.artist || '');
    return `<div class="mq-item">
      <span class="t" title="${title}${a ? ' - ' + a : ''}">${title}</span>
      <span class="by">${a}</span>
      <span class="x" data-add="${mqEsc(t.id)}" style="color:var(--accent)" title="加入队列（排到队尾）">＋</span>
    </div>`;
  },
};

const ONLINE_SEARCH_CFG = {
  collapseOnClear: true,
  emptyHtml: kw => `<div class="mq-empty">${kw ? '在线没搜到「' + mqEsc(kw) + '」' : '输入歌名搜索'}</div>`,
  itemHtml: (t, i) => {
    const title = mqEsc(t.name);
    const by = mqEsc(t.singer || '');
    const d = fmtDur(t.duration);
    const tag = t.source === 'kg' ? '酷狗'
      : t.source === 'kw' ? '酷我'
        : t.source === 'bili' ? 'B站' : mqEsc(t.source);
    return `<div class="mq-item">
      <span class="t" title="${title}${by ? ' - ' + by : ''}">${title}${d ? ' <span style="color:var(--dim);font-size:11px">' + d + '</span>' : ''}</span>
      <span class="by">${by}<span style="color:var(--dim);font-size:11px"> · ${tag}</span></span>
      <span class="x" data-online="${i}" style="color:var(--accent)" title="点这首（要先把整首下载下来，通常几秒）">＋</span>
    </div>`;
  },
};

// 兼容旧入口名（check-panel-ids / 既有渲染测试按名抽取；纯委托，不再自己拼 HTML）
function renderMusicResults(tracks, kw) {
  // ★P3-2★ 缺参从 store 读（SearchController 写 store.search.local；这里只读）
  if (tracks === undefined && typeof dmStore !== 'undefined') tracks = dmStore.search.local.items;
  if (kw === undefined && typeof dmStore !== 'undefined') kw = dmStore.search.local.kw;
  renderSearchList($('musicResults'), tracks, kw, LOCAL_SEARCH_CFG);
}

/**
 * SearchController — 一套搜索交互的唯一实现（P3-1）
 * opts: { input, box, cfg, send(kw), onClear? }
 * 契约：
 *   · items 是搜索结果缓存的唯一真相（点＋按索引取；不再有 onlineCache 第二份）
 *   · clear() 三样一起清：列表 innerHTML + 占位/收起态 + items 缓存
 *   · onResponse(list, kw) 内含★迟到结果闸门★：输入框空着 = 用户已放弃本轮 → 丢弃、不画不灌缓存
 *   · 清空动作挂 input（× / Delete / 粘贴覆盖都能接住）—— keydown 只能接住 Enter
 */
function makeSearchController(opts) {
  const o = opts || {};
  const ctl = {
    input: o.input || null,
    box: o.box || null,
    cfg: o.cfg || LOCAL_SEARCH_CFG,
    collapseOnClear: o.collapseOnClear != null ? !!o.collapseOnClear : !!(o.cfg && o.cfg.collapseOnClear),
    slot: o.slot || (o.cfg === ONLINE_SEARCH_CFG ? 'online' : 'local'),   // ★P3-2★ 写 store.search 的槽位
    send: typeof o.send === 'function' ? o.send : () => { },
    onClear: typeof o.onClear === 'function' ? o.onClear : null,
    items: [],
    lastKw: '',
    get keyword() { return String((this.input && this.input.value) || '').trim(); },
    clear() {
      this.items = [];
      this.lastKw = '';
      if (typeof storeSet === 'function') storeSet({ search: { [this.slot]: { items: [], kw: '' } } });   // ★P3-2★ 写 store
      if (this.box) {
        if (this.collapseOnClear) { this.box.innerHTML = ''; this.box.style.display = 'none'; }
        else renderSearchList(this.box, [], '', this.cfg);
      }
      if (this.onClear) this.onClear();
    },
    submit() {
      const kw = this.keyword;
      if (!kw) { this.clear(); return false; }
      this.lastKw = kw;
      this.send(kw);
      return true;
    },
    onResponse(list, kw) {
      // ★迟到结果闸门★ 输入框空着 = 用户已经放弃这一轮（结果回来晚了几秒）→ 丢弃
      if (!this.keyword) { this.clear(); return false; }
      const arr = Array.isArray(list) ? list : [];
      this.items = arr;
      this.lastKw = kw || this.keyword;
      if (typeof storeSet === 'function') storeSet({ search: { [this.slot]: { items: arr, kw: this.lastKw } } });   // ★P3-2★ 写 store
      renderSearchList(this.box, arr, this.lastKw, this.cfg);
      return true;
    },
    bind() {
      if (!this.input) return this;
      this.input.addEventListener('input', () => {
        if (!this.keyword) this.clear();
      });
      this.input.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); this.submit(); }
      });
      return this;
    },
  };
  return ctl;
}

// ---------------- 在线点歌（v5.2）----------------
// ★P3-1★ 原来的第二份缓存 `let onlineCache = []` 已删除：
//   搜索结果缓存的唯一真相是 onlineSearchCtl.items（点「＋」按索引取，回传原条目避免服务端重搜）。
//   两份缓存各清各的，正是"列表清了缓存没清 → 看不见的条目照样点得动"的根源。
// onlineSearchCtl 声明在顶层：handleMusicResult（顶层函数）收到 onlineSearch 结果时要调它的
// onResponse（迟到结果闸门）。真正创建在 init() 里（需要 DOM input/box 已存在）。
let onlineSearchCtl = null;

function fmtDur(sec) {
  const s = Number(sec) || 0;
  if (!s) return '';
  return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
}

function renderOnlineStatus(st) {
  const on = !!(st && st.enabled);
  $('musicOnlineInfo').textContent = on ? '已开启' : '未开启';
  $('onlineSearchRow').style.display = on ? '' : 'none';
  $('onlineOps').style.display = on ? '' : 'none';
  if (!on) {
    $('onlineResults').style.display = 'none';
    $('onlineSrcInfo').textContent = '未开启';
    return;
  }
  const srcs = st.sources || [];
  const ready = srcs.filter(s => s.status === 'ready').length;
  const cacheFiles = (st.cache && st.cache.files) || 0;
  const cacheMB = ((st.cache && st.cache.bytes) || 0) / 1048576;
  // B 站源显示：v5.4 起它是**唯一**在线源（洛雪暂存了），得让少爷一眼看出它活没活
  const bili = st.bili && st.bili.ok ? `B站 ${st.bili.minSec}~${st.bili.maxSec}s` : 'B站 未启用';
  // ★v5.4★ srcs 为空有两种情况：真没放脚本、或者洛雪被暂存了（LX_PAUSED）。
  // 不能一律说"没有音源脚本"—— 那是误导，少爷会以为脚本丢了。
  const lxLine = srcs.length ? `音源 ${ready}/${srcs.length}` : '洛雪已暂存';
  $('onlineSrcInfo').textContent = `${lxLine} · ${bili} · 缓存 ${cacheFiles} 首 ${cacheMB.toFixed(0)}MB`;
  $('onlineSrcInfo').title = (srcs.length
    ? srcs.map(s => `${s.name || s.id} [${s.status}]${s.sources && s.sources.length ? ' ' + s.sources.join(',') : ''}${s.lastError ? ' · ' + s.lastError : ''}`).join('\n')
    : '洛雪方案已暂存（server.js 的 LX_PAUSED=true）：保存的音频脚本还在 save\\music-sources，只是不再启动。想恢复改成 false。')
    + (st.bili && st.bili.ok
      ? '\n\nB 站源：可用（搜视频音频轨，时长筛 ' + st.bili.minSec + '~' + st.bili.maxSec + ' 秒）'
      : '\n\nB 站源：未启用');
}

// ★P3-1★ 原 renderOnlineResults 已删除：渲染 + 迟到结果闸门（输入框空 = 用户已放弃本轮 → 丢弃、
// 不画不灌缓存）统一收进 makeSearchController().onResponse；条目模板在 ONLINE_SEARCH_CFG.itemHtml。
// 原来的两套 clear/doSearch/render 各写一份，正是 N1 只修一边漏另一边的根源。

function handleMusicResult(msg) {
  // ★安全 P0-2 连带修复★ 服务端拒绝时回的是 `action: msg.type`（如 musicOnlineSearch、
  // musicEnqueue），跟下面各分支认的 `action` 名（onlineSearch、enqueue）**对不上**。
  // 结果就是：远端设备没带对口令，点搜索/点歌会完全静默，用户以为"卡住了/点了没反应"，
  // 根本不知道是被鉴权拦了。统一在入口兜底一次，所有被拒操作都能看到原因。
  if (msg.denied) {
    const deniedReason = msg.reason || '需要面板口令';
    addLog('err', '操作被拒：' + deniedReason);
    // ★这条必须弹 toast★ 被鉴权拦下时界面上**什么都不会变**（按钮点下去毫无反应），
    // 只写日志等于让主播自己翻日志猜发生了什么。远端设备/换了浏览器最容易踩这个。
    toast('操作被拒绝', deniedReason);
    return;
  }
  if (msg.action === 'setDir') {
    // ★v6.3（P0-3）歌库目录切换回执★
    // 三种结果必须都给出可见反馈，否则用户点完「应用」不知道到底成没成：
    //   成功（已重扫）／路径没变（没白扫）／被拒（磁盘根目录、程序目录内、被环境变量锁定）
    const dirEl = $('musicDir');
    if (msg.ok) {
      if (msg.unchanged) {
        addLog('info', '📁 歌库目录没变，无需重新扫描');
      } else {
        addLog('info', `📁 歌库目录已切换到 ${msg.dir}，扫描完成：新增 ${msg.added || 0} 首，共 ${msg.total || 0} 首`);
        if (msg.warning) addLog('info', '📁 ' + msg.warning);
      }
      musicSetLibraryInfo(msg.total || 0);
      // 回填**服务端算出的绝对路径**：用户可能留空（= 默认 save\music），
      // 这时框里显示真实路径比显示空白更清楚
      if (dirEl && msg.dir) dirEl.value = msg.dir;
    } else {
      addLog('err', '切换歌库目录失败：' + (msg.reason || '未知原因'));
      toast('切换歌库目录失败', msg.reason || '未知原因');
      // 失败时把输入框恢复成服务端当前的真实目录 —— 否则非法路径留在框里，
      // 用户以为"已经生效了"，下次点重新扫描又按旧目录跑，两边状态对不上
      if (dirEl && musicLastStatus && musicLastStatus.dir) dirEl.value = musicLastStatus.dir;
    }
  } else if (msg.action === 'import') {
    if (msg.ok) {
      addLog('info', `🎵 导入歌库：新增 ${msg.added} 首，跳过 ${msg.skipped} 首，共 ${msg.total} 首`);
      musicSetLibraryInfo(msg.total || 0);
    } else {
      addLog('err', '导入歌库失败：' + (msg.reason || '未知原因'));
      toast('导入歌库失败', msg.reason || '未知原因');
    }
  } else if (msg.action === 'onlineSearch') {
    if (msg.ok) {
      addLog('info', `🌐 在线搜到 ${msg.results.length} 首`);
      // ★P3-1★ 结果一律经控制器 onResponse：内含迟到结果闸门（用户已清空输入框 → 丢弃不画）
      onlineSearchCtl.onResponse(msg.results, msg.kw);
    } else {
      addLog('err', '在线搜索失败：' + (msg.reason || '未知原因'));
      toast('在线搜索失败', msg.reason || '未知原因');
      onlineSearchCtl.onResponse([], msg.kw);
    }
  } else if (msg.action === 'onlineEnqueue') {
    if (msg.ok) {
      addLog('info', `🌐 在线点歌成功：${msg.track ? msg.track.title : ''}${msg.cached ? '（缓存命中）' : ''} 用时 ${msg.totalMs || 0}ms`);
      mqSend({ type: 'musicStatus' });
    } else {
      addLog('err', '在线点歌失败：' + (msg.reason || '未知原因'));
      toast('在线点歌失败', msg.reason || '未知原因');
    }
  } else if (msg.action === 'onlineCleanCache') {
    if (msg.ok) {
      addLog('info', `🧹 缓存已清理：删除 ${msg.removed} 个，剩 ${msg.kept} 个`);
      mqSend({ type: 'musicOnlineStatus' });
    } else addLog('err', '清缓存失败：' + (msg.reason || '未知原因'));
  } else if (msg.action === 'onlineReload') {
    if (msg.ok) {
      addLog('info', `🔄 音源重扫完成，新增 ${(msg.added || []).length} 个`);
      if (msg.status) renderOnlineStatus(msg.status);
    } else addLog('err', '重扫音源失败：' + (msg.reason || '未知原因'));
  } else if (msg.action === 'enqueue') {
    if (msg.ok) addLog('info', `🎵 已点歌（队列第 ${msg.position} 位）`);
    else {
      // 观众点歌被拒（队列满 / 冷却中 / 该观众已达上限）时主播必须知道 ——
      // 否则弹幕在问"我的歌呢"，主播完全不知道发生过。
      addLog('err', '点歌失败：' + (msg.reason || '未知原因'));
      toast('点歌失败', msg.reason || '未知原因');
    }
  } else if (msg.action === 'volume') {
    // 静默：音量是高频操作，不写日志免得刷屏
  }
}

function mqSend(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    addLog('err', '与服务未连接，操作失败');
    // 服务没连上时点任何按钮都没反应，是最容易让人"以为程序坏了"的情况，必须弹出来
    toast('点歌机未连接', '和服务断开了，等重连成功后再操作');
    return false;
  }
  // 面板口令：本机操作服务端直接放行（不看这个字段）；
  // 局域网/其他设备做写操作时必须带对，否则服务端会回 denied
  if (obj && typeof obj === 'object' && $('musicOpPassword')) {
    obj.pwd = $('musicOpPassword').value.trim();
  }
  ws.send(JSON.stringify(obj));
  return true;
}

// ★v5.6★ HTTP 敏感接口（upload-font/open-overlay/close-overlay/diagnose）也纳入口令门槛，
// 前端带 pwd 走 query，与服务端 httpOpAllowed 对应。本机服务端放行，远端必须带对。
function apiPwd() {
  return ($('musicOpPassword') ? $('musicOpPassword').value.trim() : '') || '';
}
/**
 * HTTP 接口的统一口令头。
 * ★为什么不用 URL 里的 ?pwd=★ 口令一旦进 URL，就会留在浏览器历史、书签、Referer
 * 和被访问站点的日志里，地址栏下拉一眼可见。放进请求头 X-Panel-Key 后这些地方都看不到，
 * 只有服务端能读。服务端 httpOpAllowed 已同步改成只认这个头。
 * 本机（回环）操作服务端直接放行，压根不看这个头 —— 所以本机一律照常可用。
 */
function apiHeaders(extra) {
  const h = Object.assign({}, extra || {});
  const p = apiPwd();
  // ★必须 encodeURIComponent（中文口令的命门）★ HTTP 请求头的值只能是 ASCII/Latin-1，
  // 直接把中文口令塞进头里会让 fetch 当场抛 TypeError（Invalid character in header
  // content）——用户设了中文口令之后，远端设备上所有按钮会全部失效，而且报错还很难懂。
  // 编码成 %XX 纯 ASCII 就安全了，服务端 httpOpAllowed 会 decodeURIComponent 解回来比对。
  // ASCII 口令编码前后完全一样，所以对老口令天然兼容。
  if (p) h['X-Panel-Key'] = encodeURIComponent(p);
  return h;
}

function connectWs() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  // ★v6.3★ 带上 role=panel：告诉服务端"我是面板（主控页）"。
  // 为什么要标：服务端靠这个区分「面板」和「展示页（OBS 浏览器源/透明窗）」。
  //   不标的话，OBS 里的弹幕小窗会让服务端误以为"还有标签页活着"，
  //   于是叉掉面板时不全停 —— 音乐继续放、服务也不退出（2026-12-12 实测 bug）。
  // 走 URL 参数而不是连接后再发消息：upgrade 阶段就把身份带上，没有竞态。
  ws = new WebSocket('ws://' + location.host + '/?role=panel');
  ws.onopen = () => {
    addLog('info', '已连接到弹幕姬服务');
    // ★只恢复本机私有项（cookie / azureKey / 面板口令 / 屏蔽词），不把整套设置上传★
    // 以前这里紧接着调 sendConfig()，等于每台设备一打开面板就把自己 localStorage 那套
    // 全量推给服务端 → 多设备时"谁最后连上谁说了算"，电脑上调好的设置会被手机一开就冲掉。
    // 现在以服务端 config.json 为唯一权威：这里只填本机私有字段（它们本来就不落盘、各设备独立），
    // 其余设置等服务端 cfg 广播到达后由 applyCfg() 回填。
    // 顺序有保证：WebSocket 的 open 事件一定先于 message 事件，所以 applyCfg 一定是后手。
    loadSettings();
    // 点歌机：拉一次状态和歌库数量（刷新页面后恢复显示）
    ws.send(JSON.stringify({ type: 'musicStatus' }));
    ws.send(JSON.stringify({ type: 'musicList' }));
    ws.send(JSON.stringify({ type: 'musicOnlineStatus' }));   // 在线音源状态（脚本就绪数/缓存占用）
    // 心跳保活：每 25 秒发一次 ping，防空闲断连
    clearInterval(wsPingTimer);
    wsPingTimer = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' })); }, 25000);
    // 自动重连 B站连接（刷新页面/断线回来时，无需手动点连接）
    const savedRoom = localStorage.getItem('dmj_room');
    const skipAuto = sessionStorage.getItem('dmj_skip_autoconnect') === '1';
    if (skipAuto) sessionStorage.removeItem('dmj_skip_autoconnect');  // 消费一次，避免影响下次
    if (savedRoom && !skipAuto) {
      const savedCookie = localStorage.getItem('dmj_cookie') || '';
      // ★v5.6★ connect 已纳入 PANEL_OP_TYPES，远端要带口令 → 改走 mqSend（自动带 pwd），别裸 ws.send
      mqSend({ type: 'connect', roomId: savedRoom, cookie: savedCookie });
      $('btnConnect').textContent = '断开';
    }
  };
  ws.onclose = () => {
    clearInterval(wsPingTimer);
    setStatus('服务断开，自动重连中…');
    addLog('err', '与服务断开，5 秒后自动重连');
    // ★主播自己点「断开」时不要弹错误提示★ 主动断开走 disconnect + reload，
    // 会先置 dmj_skip_autoconnect=1。据此区分"意外断开"和"我要断开"——
    // 否则他自己关的时候还被弹一个红框说"与服务断开"，纯属添乱。
    if (sessionStorage.getItem('dmj_skip_autoconnect') !== '1') {
      toast('与服务断开', '5 秒后自动重连；若一直连不上，确认弹幕姬程序是否还开着');
    }
    setSpeakEnd(); // 断开立刻清空播报状态（避免残留正在念的文案）
    clearTimeout(wsReconnectTimer);
    // 用 setInterval 替代 setTimeout：setTimeout 在 Chrome 后台标签页会被节流到分钟级，导致永远连不上
    // setInterval 在后台也至少 1 次/秒，能保持重试节奏
    if (!wsReconnectTimer || wsReconnectTimer._repeat) {
      wsReconnectTimer = setInterval(() => {
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
        addLog('err', '尝试重连…');
        connectWs();
      }, 5000);
      wsReconnectTimer._repeat = true;
    }
  };
  ws.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'speaking') {
      // 服务端正在系统直出播报（声音不经浏览器，免点击解锁）
      setSpeaking(msg.text);
    } else if (msg.type === 'speakEnd') {
      setSpeakEnd();
    } else if (msg.type === 'sapi') {
      // Edge 在线失败，服务端已用本地系统语音播报（声音直接出，不经浏览器）
      addLog('info', '🔉 本地语音播报: ' + msg.text);
    } else if (msg.type === 'cfg') {
      storeSet({ cfg: msg.cfg || {} });   // ★P3-2★ 先写 store，渲染只读 store
      applyCfg();
    } else if (msg.type === 'status') {
      const map = { connecting: '连接中…', connected: '已连接', reconnecting: '重连中…', idle: '未连接', disconnected: '已断开', resolving: '解析房间…', error: '连接异常' };
      storeSet({ conn: { state: msg.state, msg: msg.msg || '', ok: msg.state === 'connected' } });   // ★P3-2★ 写 store
      setStatus(map[msg.state] || msg.msg || msg.state, msg.state === 'connected');
      if (msg.msg && msg.state !== 'idle') $('roomInfo').textContent = msg.msg;
      if (msg.state === 'connected') addLog('info', '✅ 已连接，开始监听弹幕');
      // 断开/异常时清掉健康度行（否则会残留上一次的"已监听 x 分钟"）
      if (['idle', 'disconnected', 'error'].includes(msg.state) && $('dmHealth')) { $('dmHealth').textContent = ''; }
    } else if (msg.type === 'error') {
      addLog('err', '⚠️ ' + msg.msg);
      // 服务端主动报的错（连不上房间 / 认证失败 / 端口异常等）都是"你得马上知道"的级别。
      // title 固定成一句话，不拼 msg —— 拼了每次都不一样，toast 的节流就失效了。
      toast('弹幕姬报错', msg.msg);
    } else if (msg.type === 'suppressed') {
      // 防刷屏窗口拦截的弹幕，显示原因（避免误以为"没声音"是坏了）
      addLog('suppressed', msg);
    } else if (msg.type === 'event') {
      addLog(msg.ev.type, msg.ev);
    } else if (msg.type === 'queue') {
      // 服务端推送的合成队列长度（晓晓正在排队的弹幕数）
      $('queueCount').textContent = msg.count > 0 ? `待播 ${msg.count} 条` : '';
    } else if (msg.type === 'musicStatus') {
      renderMusicStatus(msg.status);
    } else if (msg.type === 'musicOnlineStatus') {
      renderOnlineStatus(msg.status);
    } else if (msg.type === 'musicList') {
      musicSetLibraryInfo(msg.total || 0);
    } else if (msg.type === 'musicSearchResult') {
      renderMusicResults(msg.tracks || [], msg.kw || '');
    } else if (msg.type === 'musicResult') {
      handleMusicResult(msg);
    } else if (msg.type === 'dmStats') {
      renderDmHealth(msg);
    } else if (msg.type === 'roomStats') {
      // 房间元数据（在线/看过/赞）——【合并】只更新非 null 字段，不能整个覆盖
      // （否则 30 秒刷新会把 ws 实时拿到的"赞"冲掉变成 --）
      const s = msg.stats || {};
      if (!window._roomStatsCache) window._roomStatsCache = {};
      if (s.online != null) window._roomStatsCache.online = s.online;
      if (s.popularity != null) window._roomStatsCache.popularity = s.popularity;
      if (s.view != null && !window._roomStatsViewFromWs) window._roomStatsCache.view = s.view;
      if (s.like != null) window._roomStatsCache.like = s.like;
      if (s.attention != null) window._roomStatsCache.attention = s.attention;
      renderRoomStats();
    } else if (msg.type === 'onlineUpdate') {
      // 在线人数实时推送（开播期间 B 站 ws 推 ONLINE_RANK，更新"在线"字段；看过/赞保留）
      if (!window._roomStatsCache) window._roomStatsCache = {};
      window._roomStatsCache.online = msg.count;
      renderRoomStats();
    } else if (msg.type === 'likeUpdate') {
      // 点赞实时推送（B 站 ws：CLICK=本场新增累计 / UPDATE=总点赞数）
      if (!window._roomStatsCache) window._roomStatsCache = {};
      window._roomStatsCache.like = msg.count;
      renderRoomStats();
    } else if (msg.type === 'viewUpdate') {
      // 看过人数变化（B 站 ws 推 WATCHED_EVENT；比人气值更准——是真实累计看过人数）
      if (!window._roomStatsCache) window._roomStatsCache = {};
      window._roomStatsCache.view = msg.count;
      window._roomStatsViewFromWs = true; // 标记"看过"由 ws 提供，不被 30 秒刷新顶替
      renderRoomStats();
    }
  };
}
if (typeof module === 'undefined') connectWs();   // P4-3b：Node require（module 存在）不启动 WS

// ---- 控件绑定 ----
// 全部设置统一保存到 localStorage（刷新/重连自动恢复）
function saveSettings() {
  localStorage.setItem('dmj_engine', $('engine').value);
  // Azure 区域/密钥只存本机浏览器（服务端 SENSITIVE_FIELDS 已排除，不进 config.json、不进分享包）
  localStorage.setItem('dmj_azureRegion', $('azureRegion') ? $('azureRegion').value.trim() : '');
  localStorage.setItem('dmj_azureKey', $('azureKey') ? $('azureKey').value.trim() : '');
  localStorage.setItem('dmj_voice', $('voice').value);
  localStorage.setItem('dmj_rate', $('rate').value);
  localStorage.setItem('dmj_pitch', $('pitch').value);
  localStorage.setItem('dmj_volume', $('volume').value);
  localStorage.setItem('dmj_dedupWindow', $('dedupWindow').value);
  localStorage.setItem('dmj_queueCapacity', $('queueCapacity').value);
  localStorage.setItem('dmj_maxTextLength', $('maxTextLength').value);
  localStorage.setItem('dmj_enterNameMax', $('enterNameMax').value);
  localStorage.setItem('dmj_tailWord', $('tailWord').value); // 自定义尾词（弹幕末尾自动加）
  localStorage.setItem('dmj_danmakuMode', $('danmakuMode').value); // 弹幕小窗显示模式（list/fly）
  localStorage.setItem('dmj_danmakuFontSize', $('danmakuFontSize').value); // 弹幕小窗字号
  localStorage.setItem('dmj_danmakuColor', $('danmakuColor').value); // 弹幕固定颜色
  localStorage.setItem('dmj_danmakuFont', $('danmakuFont').value); // 弹幕字体
  localStorage.setItem('dmj_swDanmakuRandom', $('swDanmakuRandom').classList.contains('on') ? '1' : '0'); // 随机颜色
  ['voiceDanmaku','voiceEnter','voiceGift','voiceSC','voiceGuard'].forEach(id => localStorage.setItem('dmj_' + id, $(id).value)); // 分事件音色
  localStorage.setItem('dmj_blockWords', JSON.stringify(window._blockWordsList || [])); // 屏蔽词数组（之前漏保存，刷新就丢）
  ['readDanmaku','readEnter','readUsername','onlyGuardEnter','readGift','readSC','readGuard'].forEach(id => localStorage.setItem('dmj_' + id, $(id).checked ? '1' : '0'));
  // 过滤规则开关（sw 类：on class 表示开）
  ['swFilterEmpty','swFilterEmoji','swReadFollowOnly','swReadFollowing','swPriorityGift','swAzureHighValue'].forEach(id => localStorage.setItem('dmj_' + id, $(id).classList.contains('on') ? '1' : '0'));
}
function loadSettings() {
  const engine = localStorage.getItem('dmj_engine');
  if (engine === 'edge' || engine === 'sapi' || engine === 'azure') $('engine').value = engine;
  // Azure 区域/密钥从本机浏览器恢复（服务端不存这两项）
  const azRegion = localStorage.getItem('dmj_azureRegion');
  if (azRegion && $('azureRegion')) $('azureRegion').value = azRegion;
  const azKey = localStorage.getItem('dmj_azureKey');
  if (azKey && $('azureKey')) $('azureKey').value = azKey;
  const voice = localStorage.getItem('dmj_voice');
  if (voice) $('voice').value = voice;
  const dmMode = localStorage.getItem('dmj_danmakuMode');
  if (dmMode === 'fly' || dmMode === 'list') $('danmakuMode').value = dmMode;
  const dmFontSize = localStorage.getItem('dmj_danmakuFontSize');
  if (dmFontSize) $('danmakuFontSize').value = dmFontSize;
  const dmColor = localStorage.getItem('dmj_danmakuColor');
  if (dmColor) $('danmakuColor').value = dmColor;
  const dmFont = localStorage.getItem('dmj_danmakuFont');
  if (dmFont) $('danmakuFont').value = dmFont;
  const dmRandom = localStorage.getItem('dmj_swDanmakuRandom');
  if (dmRandom !== null) $('swDanmakuRandom').classList.toggle('on', dmRandom === '1');
  ['rate', 'pitch', 'volume', 'dedupWindow', 'queueCapacity', 'maxTextLength', 'enterNameMax', 'tailWord', 'voiceDanmaku', 'voiceEnter', 'voiceGift', 'voiceSC', 'voiceGuard'].forEach(id => {
    const v = localStorage.getItem('dmj_' + id);
    if (v !== null) $(id).value = v;
  });
  ['readDanmaku','readEnter','readUsername','onlyGuardEnter','readGift','readSC','readGuard'].forEach(id => {
    const v = localStorage.getItem('dmj_' + id);
    if (v !== null) $(id).checked = v === '1';
  });
  // 过滤规则开关回显（无存档时保持 HTML 默认 on/off）
  ['swFilterEmpty','swFilterEmoji','swReadFollowOnly','swReadFollowing','swPriorityGift','swAzureHighValue'].forEach(id => {
    const v = localStorage.getItem('dmj_' + id);
    if (v !== null) $(id).classList.toggle('on', v === '1');
  });
  // 屏蔽词数组（之前漏加载，刷新就丢）
  try {
    const bw = localStorage.getItem('dmj_blockWords');
    window._blockWordsList = bw ? JSON.parse(bw) : [];
  } catch (e) { window._blockWordsList = []; }
  renderBlockWords();
  syncEngineUI();
  $('rateVal').textContent = $('rate').value + '%';
  $('pitchVal').textContent = $('pitch').value + 'Hz';
  $('volumeNum').value = $('volume').value;
}
// 屏蔽词列表渲染（每个标签带"×"删除按钮）
// 屏蔽词自定义下拉：折叠态显示第一个词，展开最多 5 行 + 滚动，Ctrl/Shift 多选批量删
const dd = { sel: new Set(), open: false }; // sel=已勾选要删的词
function renderBlockWords() {
  const panel = $('blockWordPanel');
  const list = window._blockWordsList || [];
  // 关闭态：显示第一个屏蔽词（空则提示）
  $('blockWordShow').textContent = list.length ? list[0] : '（空）';
  // 展开面板：渲染全部词，多选高亮
  panel.innerHTML = '';
  if (!list.length) {
    const d = document.createElement('div');
    d.className = 'dd-opt empty';
    d.textContent = '还没有屏蔽词，输入词回车添加';
    panel.appendChild(d);
    return;
  }
  list.forEach(w => {
    const d = document.createElement('div');
    d.className = 'dd-opt' + (dd.sel.has(w) ? ' selected' : '');
    d.textContent = w;
    d.onmousedown = (e) => {
      e.preventDefault(); // 防止面板失焦收起
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        if (dd.sel.has(w)) dd.sel.delete(w); else dd.sel.add(w); // 多选切换
      } else {
        dd.sel.clear(); dd.sel.add(w); // 单击单选
      }
      renderBlockWords();
    };
    panel.appendChild(d);
  });
}
function toggleBlockDropdown(open) {
  dd.open = open;
  $('blockWordPanel').style.display = open ? 'block' : 'none';
}
function addBlockWord() {
  const input = $('blockWordInput');
  const w = input.value.trim();
  if (!w) return;
  if (!window._blockWordsList) window._blockWordsList = [];
  if (window._blockWordsList.includes(w)) { input.value = ''; return; } // 重复不添加
  window._blockWordsList.push(w);
  input.value = '';
  renderBlockWords();
  sendConfig();
  saveSettings();
}
// 引擎切换：sapi 时隐藏音色选择；azure 时显示 Key/区域配置；音色表随引擎切换
const ENGINE_DESC = {
  'edge': '🔊 edge在线（免费推荐）—— 微软 Edge 云端语音\n· 音色：14 个免费中文音色（晓晓 / 晓伊 / 云希 / 云健 / 云扬 / 云夏 + 东北 / 陕西 / 粤语 / 台湾）\n· 24kHz 高清，无限量，零配置，需要联网',
  'azure': '🔷 Azure官方 —— 微软 Azure 语音服务\n· 音色：48 个中文音色，含四川 / 河南 / 山东 / 广西 / 东北话、吴语、粤语简体\n· F0 免费层 50 万字符/月（永不过期），限流 20 次/60 秒\n· 撞到限流或断网会自动熔断一段时间，这期间直接走 edge 不白等，到点自动恢复，不会哑\n· 可勾选「仅礼物/SC/上舰用 Azure」，把额度留给付费互动\n· 需要填 Key（只存本机浏览器，不上传、不进分享包）',
  'sapi': '🔈 系统内置 —— Windows 本地语音\n· 零依赖、离线可用，永不哑巴\n· 秒响稳定（约 1.5 秒启动）\n· 音质一般（系统默认语音）'
};

// 音色表按引擎切换（Edge 14 个 / Azure 48 个）。
// 为什么要切：Azure 独有的四川话等音色在 Edge 表里不存在，如果不切表让用户在 Edge 下选了，
// 合成会直接失败（只能靠兜底），体验是"选了没反应"。
let voiceTableEngine = 'edge';
function loadVoiceTable(engine) {
  const e = engine || 'edge';
  if (e === 'sapi') return;            // sapi 无音色概念
  if (voiceTableEngine === e) return;  // 已经是该引擎的音色表
  fetch('/api/voices?engine=' + e)
    .then(r => r.ok ? r.json() : null)
    .then(list => {
      if (!Array.isArray(list) || !list.length) return;
      VOICES = list;
      voiceTableEngine = e;
      rebuildVoiceOptions();
      // 重建后按 localStorage 保存的选择恢复：
      // applyCfg 里会先设 engine 再设 voice，那时 VOICES 可能还是旧引擎的表 → 值落空被回退，这里补回来
      const saved = localStorage.getItem('dmj_voice');
      if (saved && VOICES.includes(saved)) {
        $('voice').value = saved;
        if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) sendConfig();
      }
    })
    .catch(() => { /* 拉不到就保持现有表，不影响播报 */ });
}

// 没填 Azure Key 时的提醒。
// 为什么必须有：Edge 免费通道只有 14 个音色，Azure 独有的方言（四川/河南/山东/广西话、
// 吴语、粤语简体）在 Edge 里压根不存在，降级后 pickEdgeVoice 只能回落成普通话 ——
// 用户听到的是「选了四川话，念出来还是普通话」，会误判成「切换没反应 / 功能坏了」。
// 实际上不是没切成功，是缺 Key。
function updateVoiceHint() {
  const el = $('voiceHint');
  if (!el) return;
  const eng = $('engine').value;
  const hasKey = $('azureKey') && $('azureKey').value.trim();
  if (eng === 'azure' && !hasKey) {
    el.style.display = '';
    el.textContent = '⚠️ 还没填 Azure Key：现在所有播报都会走 edge 免费通道。'
      + 'Azure 独有音色（四川 / 河南 / 山东 / 广西话、吴语、粤语简体）不会生效，'
      + '测试和播报听起来都还是普通话音色 —— 不是没切成功，是缺 Key。';
  } else {
    el.style.display = 'none';
  }
}

function syncEngineUI() {
  const eng = $('engine').value;
  $('voiceRow').style.display = eng === 'sapi' ? 'none' : '';
  const evs = $('eventVoiceSection'); // 分事件音色仅在线引擎有意义，sapi 时一并隐藏
  if (evs) evs.style.display = eng === 'sapi' ? 'none' : '';
  if ($('azureBox')) $('azureBox').style.display = eng === 'azure' ? '' : 'none';
  const desc = $('engineDesc');
  if (desc) desc.textContent = ENGINE_DESC[eng] || '';
  updateVoiceHint();
  loadVoiceTable(eng);
}
function sendConfig() {
  const dwRaw = parseInt($('dedupWindow').value);
  // 空值(NaN)/负数 → 兜底 60；显式设 0 = 关防刷屏（允许）
  const dedupMs = (!isNaN(dwRaw) && dwRaw >= 0) ? dwRaw * 1000 : 60000;
  // 队列容量：1-999 整数（与服务端兜底一致，设 >999 会被服务端静默拉回）；非法兜底 5
  const qcRaw = parseInt($('queueCapacity').value);
  const queueCapacity = (!isNaN(qcRaw) && qcRaw >= 1 && qcRaw <= 999) ? qcRaw : 5;
  // 最长字数：1-30 整数（B站直播弹幕上限30字）；非法兜底 30
  const mtlRaw = parseInt($('maxTextLength').value);
  const maxTextLength = (!isNaN(mtlRaw) && mtlRaw >= 1 && mtlRaw <= 30) ? mtlRaw : 30;
  // 进场昵称长度：1-20 整数（B站昵称上限20字，V2协议给完整昵称）；非法兜底 20
  const enmRaw = parseInt($('enterNameMax').value);
  const enterNameMax = (!isNaN(enmRaw) && enmRaw >= 1 && enmRaw <= 20) ? enmRaw : 20;
  // ★走 mqSend 而不是裸 ws.send★ 它会自动带上本机口令，服务端把 'config' 纳入
  // 鉴权后（PANEL_OP_TYPES），远端设备填对口令才能改配置；本机 127.0.0.1 一律放行
  mqSend({ type: 'config', cfg: {
    readDanmaku: $('readDanmaku').checked,
    readEnter: $('readEnter').checked,
    readUsername: $('readUsername').checked,
    onlyGuardEnter: $('onlyGuardEnter').checked,
    readGift: $('readGift').checked,
    readSC: $('readSC').checked,
    readGuard: $('readGuard').checked,
    giftThreshold: parseFloat($('giftThreshold').value) || 0,
    scThreshold: parseFloat($('scThreshold').value) || 0,
    blockWords: (window._blockWordsList || []).slice(),  // 屏蔽词数组（添加/删除时维护）
    tailWord: $('tailWord').value.trim(), // 自定义尾词（弹幕末尾自动加，留空=不加）
    dedupWindowMs: dedupMs,
    queueCapacity,      // 队列容量（弹幕超过时挤掉最旧的）
    maxTextLength,     // 最长字数（超长弹幕跳过不念）
    enterNameMax,      // 进场昵称可听长度（1-20，B站昵称上限20字）
    filterEmptyDanmaku: $('swFilterEmpty').classList.contains('on'), // 过滤空弹幕
    filterEmojiDanmaku: $('swFilterEmoji').classList.contains('on'), // 过滤只有表情的弹幕
    readFollowOnly: $('swReadFollowOnly').classList.contains('on'),  // 仅朗读粉丝牌/房管（舰长上舰必有牌自动包含）
    readFollowing: $('swReadFollowing').classList.contains('on'),    // 仅朗读关注（粉丝列表每 2 分钟刷新，取关生效最长延迟 ~2 分钟）
    priorityGift: $('swPriorityGift').classList.contains('on'),      // 打赏插队（礼物/SC/上舰优先念）
    // ---- 点歌机（服务端有兜底：非法值一律拉回默认）----
    musicEnabled: $('swMusic').classList.contains('on'),
    musicVolume: parseInt($('musicVolume').value) || 0,
    musicUserCooldown: parseInt($('musicUserCooldown').value) || 0,
    musicUserMax: parseInt($('musicUserMax').value) || 1,
    musicQueueMax: parseInt($('musicQueueMax').value) || 20,
    musicTtsOk: $('musicTtsOk').checked,       // 成功类提示音（点歌成功/切歌/暂停/音量…）
    musicTtsFail: $('musicTtsFail').checked,   // 失败类提示音（没找到/冷却中/队列满/没权限…）
    musicAllowSameSong: $('musicAllowSameSong').checked,   // 允许相同歌曲（含正在放的那首）
    // 在线点歌开关（v5.2）：改完要重启服务才生效（音源脚本子进程在启动时拉起）
    musicLocalEnabled: $('swLocal') ? $('swLocal').classList.contains('on') : true,
    musicOnlineEnabled: $('swMusicOnline').classList.contains('on'),
    musicDmOnlineFallback: $('swDmFallback') ? $('swDmFallback').classList.contains('on') : true,
    // 优先 UP 主（v5.4.x）：点歌时先把这些 UP 主的投稿顶上来（音质更稳）。留空=关闭
    musicPreferUps: $('musicPreferUps') ? $('musicPreferUps').value.trim() : '',
    // 操作权限矩阵：勾上谁谁有权限（房管 / 关注了主播的粉丝 / 其他人）
    musicPermAdd: {
      admin: $('musicPermAddAdmin').checked, fan: $('musicPermAddFan').checked, guest: $('musicPermAddGuest').checked,
    },
    musicPermSkip: {
      admin: $('musicPermSkipAdmin').checked, fan: $('musicPermSkipFan').checked, guest: $('musicPermSkipGuest').checked,
    },
    musicPermPause: {
      admin: $('musicPermPauseAdmin').checked, fan: $('musicPermPauseFan').checked, guest: $('musicPermPauseGuest').checked,
    },
    musicPermClear: {
      admin: $('musicPermClearAdmin').checked, fan: $('musicPermClearFan').checked, guest: $('musicPermClearGuest').checked,
    },
    musicPermVolume: {
      admin: $('musicPermVolumeAdmin').checked, fan: $('musicPermVolumeFan').checked, guest: $('musicPermVolumeGuest').checked,
    },
    // 面板口令（服务端列入不落盘字段，只在内存 + 浏览器 localStorage）
    musicOpPassword: $('musicOpPassword').value.trim(),
    engine: $('engine').value,
    // Azure 凭据只经 WebSocket 下发给本机服务端使用，服务端 SENSITIVE_FIELDS 里已排除，不写 config.json
    azureRegion: (($('azureRegion') && $('azureRegion').value.trim()) || 'eastasia'),
    azureKey: ($('azureKey') ? $('azureKey').value.trim() : ''),
    azureHighValueOnly: $('swAzureHighValue').classList.contains('on'), // Azure 额度分级：只给礼物/SC/上舰用
    voice: $('voice').value,
    voiceDanmaku: $('voiceDanmaku').value, // 分事件音色（''=跟随默认音色）
    voiceEnter: $('voiceEnter').value,
    voiceGift: $('voiceGift').value,
    voiceSC: $('voiceSC').value,
    voiceGuard: $('voiceGuard').value,
    rate: parseInt($('rate').value) || 0,
    pitch: parseInt($('pitch').value) || 0,
    volume: parseInt($('volume').value) || 0, // 服务端缩放音量（系统直出时也生效）
    danmakuMode: $('danmakuMode').value, // 弹幕小窗显示模式（list/fly，通过 cfg 广播同步给透明窗/OBS）
    danmakuFontSize: parseInt($('danmakuFontSize').value) || 32,   // 弹幕小窗字号（12-96）
    danmakuColor: $('danmakuColor').value,                         // 弹幕固定颜色（随机颜色关闭时生效）
    danmakuRandomColor: $('swDanmakuRandom').classList.contains('on'), // 循环颜色弹幕
    danmakuFont: $('danmakuFont').value,                           // 弹幕字体
  }});
}
// ★P4-3b★ applyCfg 的重 UI 依赖留可替换钩子（默认=真实现，浏览器零影响；Node 单测替换掉真实渲染）
const cfgViewHooks = { renderBlockWords: () => renderBlockWords(), syncEngineUI: () => syncEngineUI() };

function applyCfg(cfg) {
  // ★P3-2★ 缺参从 store 读；写也走 storeSet（渲染只读 store）
  if (cfg === undefined && typeof dmStore !== 'undefined') cfg = dmStore.cfg || {};
  if (typeof storeSet === 'function') storeSet({ cfg: cfg || {} });
  cfg = cfg || {};
  $('readDanmaku').checked = cfg.readDanmaku !== false;
  $('readEnter').checked = cfg.readEnter !== false;
  $('readUsername').checked = cfg.readUsername !== false;
  $('onlyGuardEnter').checked = !!cfg.onlyGuardEnter;
  $('readGift').checked = !!cfg.readGift;
  $('readSC').checked = !!cfg.readSC;
  $('readGuard').checked = cfg.readGuard !== false;
  $('giftThreshold').value = cfg.giftThreshold ?? 0.1;
  $('scThreshold').value = cfg.scThreshold ?? 0;
  // 屏蔽词：兼容老字符串 + 新数组（cfg 兜底）
  if (typeof cfg.blockWords === 'string' && cfg.blockWords) {
    window._blockWordsList = cfg.blockWords.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
  } else if (Array.isArray(cfg.blockWords)) {
    window._blockWordsList = cfg.blockWords.slice();
  } else {
    window._blockWordsList = [];
  }
  cfgViewHooks.renderBlockWords();
  // 防刷屏输入框不回写（避免服务端 cfg 回显覆盖用户正在编辑的值——删到空时会被回显成 60）
  $('engine').value = cfg.engine || 'edge';
  if ($('azureRegion')) $('azureRegion').value = cfg.azureRegion || 'eastasia';
  // Azure Key 不从服务端回写（服务端压根不存它），统一以本机 localStorage 为准，见 loadSettings()
  $('voice').value = cfg.voice || VOICES[0];
  // 分事件音色回写（老 config.json 无这些键 → 空值"跟随默认"）
  ['voiceDanmaku','voiceEnter','voiceGift','voiceSC','voiceGuard'].forEach(id => { $(id).value = (typeof cfg[id] === 'string') ? cfg[id] : ''; });
  $('tailWord').value = (typeof cfg.tailWord === 'string') ? cfg.tailWord : '喵'; // 尾词（跟 voice/engine 一样回写，config.json 是权威源）
  $('rate').value = cfg.rate ?? 0;
  $('rateVal').textContent = (cfg.rate ?? 0) + '%';
  $('pitch').value = cfg.pitch ?? 0;
  $('pitchVal').textContent = (cfg.pitch ?? 0) + 'Hz';
  // 过滤规则开关回显（服务端 cfg 权威；undefined 时保持当前 UI 状态）
  if (typeof cfg.filterEmptyDanmaku === 'boolean') $('swFilterEmpty').classList.toggle('on', cfg.filterEmptyDanmaku);
  if (typeof cfg.filterEmojiDanmaku === 'boolean') $('swFilterEmoji').classList.toggle('on', cfg.filterEmojiDanmaku);
  // ---- 点歌机 ----
  // 注意：这些输入框只在"值确实不同"时回写，否则用户正在编辑时会被服务端回显打断
  if (typeof cfg.musicEnabled === 'boolean') $('swMusic').classList.toggle('on', cfg.musicEnabled);
  const setIfDiff = (id, val) => {
    const el = $(id);
    if (el && document.activeElement !== el && String(el.value) !== String(val)) el.value = val;
  };
  // ★★v5.6 C7：这三个字段以前**完全没有回写**，是多设备配置互相覆盖的根因★★
  // 复现：设备 A 把队列容量改成 20 → 设备 B 打开面板，输入框还停在这个 HTML 里的默认值 5
  //      → B 随手切个音色就触发 sendConfig **全量推送** → 服务端被静默改回 5，A 那边也跟着变。
  // 补回写后：面板一收到 cfg 就把服务端真实值填进输入框，之后全量推送出去的才是真值。
  // 用 setIfDiff（带 activeElement 保护）：正在编辑的那个框不会被服务端回显打断。
  if (cfg.queueCapacity != null) setIfDiff('queueCapacity', cfg.queueCapacity);
  if (cfg.maxTextLength != null) setIfDiff('maxTextLength', cfg.maxTextLength);
  if (cfg.enterNameMax != null) setIfDiff('enterNameMax', cfg.enterNameMax);
  if (cfg.musicVolume != null) setIfDiff('musicVolume', cfg.musicVolume);
  if (cfg.musicUserCooldown != null) setIfDiff('musicUserCooldown', cfg.musicUserCooldown);
  if (cfg.musicUserMax != null) setIfDiff('musicUserMax', cfg.musicUserMax);
  if (cfg.musicQueueMax != null) setIfDiff('musicQueueMax', cfg.musicQueueMax);
  if (typeof cfg.musicTtsOk === 'boolean') $('musicTtsOk').checked = cfg.musicTtsOk;
  if (typeof cfg.musicTtsFail === 'boolean') $('musicTtsFail').checked = cfg.musicTtsFail;
  if (typeof cfg.musicAllowSameSong === 'boolean') $('musicAllowSameSong').checked = cfg.musicAllowSameSong;
  // 点歌来源：本地歌库开关（v5.3），服务端默认开，只认明确 false
  if ($('swLocal')) $('swLocal').classList.toggle('on', cfg.musicLocalEnabled !== false);
  // 在线点歌开关（v5.2）
  if (typeof cfg.musicOnlineEnabled === 'boolean') $('swMusicOnline').classList.toggle('on', cfg.musicOnlineEnabled);
  // 观众点歌回落：服务端默认开，只认明确 false
  if ($('swDmFallback')) $('swDmFallback').classList.toggle('on', cfg.musicDmOnlineFallback !== false);
  // 优先 UP 主（v5.4.x）
  if (cfg.musicPreferUps != null) setIfDiff('musicPreferUps', cfg.musicPreferUps);
  // 权限矩阵回显（口令不回显：输入框是唯一来源，存在浏览器本地，避免被别的标签页覆盖）
  ['Add', 'Skip', 'Pause', 'Clear', 'Volume'].forEach(k => {
    const p = cfg['musicPerm' + k];
    if (!p || typeof p !== 'object') return;
    ['admin', 'fan', 'guest'].forEach(f => {
      const el = $('musicPerm' + k + f.charAt(0).toUpperCase() + f.slice(1));
      if (el && typeof p[f] === 'boolean') el.checked = p[f];
    });
  });
  if (typeof cfg.readFollowOnly === 'boolean') $('swReadFollowOnly').classList.toggle('on', cfg.readFollowOnly);
  if (typeof cfg.readFollowing === 'boolean') $('swReadFollowing').classList.toggle('on', cfg.readFollowing);
  if (typeof cfg.priorityGift === 'boolean') $('swPriorityGift').classList.toggle('on', cfg.priorityGift);
  if (typeof cfg.azureHighValueOnly === 'boolean') $('swAzureHighValue').classList.toggle('on', cfg.azureHighValueOnly);
  if (typeof cfg.danmakuFontSize === 'number') $('danmakuFontSize').value = cfg.danmakuFontSize;
  if (typeof cfg.danmakuColor === 'string') $('danmakuColor').value = cfg.danmakuColor;
  if (typeof cfg.danmakuFont === 'string') $('danmakuFont').value = cfg.danmakuFont;
  if (typeof cfg.danmakuRandomColor === 'boolean') $('swDanmakuRandom').classList.toggle('on', cfg.danmakuRandomColor);
  cfgViewHooks.syncEngineUI();
  // 音量滑块以本地为准（不回写，避免回显覆盖正在拖动的值）；服务端用 cfg.volume 做系统直出缩放
}

// ---- 状态/日志 ----
function setStatus(text, ok) {
  // ★P3-2★ 缺参从 store 读（conn 由 ws status 消息写入 storeSet）
  if (text === undefined && typeof dmStore !== 'undefined') {
    const c = dmStore.conn;
    const L = { connecting: '连接中…', connected: '已连接', reconnecting: '重连中…', idle: '未连接', disconnected: '已断开', resolving: '解析房间…', error: '连接异常' };
    text = L[c.state] || c.msg || c.state;
    ok = !!c.ok;
  }
  const el = $('status');
  el.textContent = text;
  el.className = 'status ' + (ok ? 'on' : (text === '未连接' || text === '已断开' ? '' : 'off'));
}
function addLog(kind, data) {
  const log = $('log');
  const line = document.createElement('div');
  line.className = 'ev-line';
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  let body;
  if (kind === 'danmaku') body = `<span class="dm">💬 ${escapeHtml(data.uname)}：${escapeHtml(data.text)}</span>`;
  else if (kind === 'enter') body = data.msgType === 2
    ? `<span class="enter">❤ ${escapeHtml(data.uname)} 感谢关注直播间</span>`
    : `<span class="enter">🚪 ${escapeHtml(data.uname)} 进入直播间</span>`;
  else if (kind === 'gift') body = `<span class="sys">🎁 ${escapeHtml(data.uname)} 送出 ${data.num} 个 ${escapeHtml(data.giftName)}</span>`;
  else if (kind === 'superchat') body = `<span class="sys">💰 ${escapeHtml(data.uname)} 醒目留言：${escapeHtml(data.text)}</span>`;
  else if (kind === 'guard') body = `<span class="sys">🚢 ${escapeHtml(data.uname)} 大航海</span>`;
  else if (kind === 'welcome') body = `<span class="sys">🚢 ${escapeHtml(data.uname || data.text || '')} 舰长进场</span>`;
  else if (kind === 'effect_enter') body = `<span class="sys">🚪 ${escapeHtml(data.uname || data.text || '')} 来了</span>`;
  else if (kind === 'err') body = `<span class="err">${escapeHtml(data)}</span>`;
  else if (kind === 'suppressed') body = `<span class="sys" style="color:#9aa0a6;font-style:italic">🚫 ${escapeHtml(data.reason)}：${escapeHtml(data.uname)}：${escapeHtml(data.text)}</span>`;
  else body = `<span class="sys">${escapeHtml(data)}</span>`;
  line.innerHTML = `<span class="ev-time">${t}</span><span class="ev-body">${body}</span>`;
  log.appendChild(line);
  while (log.children.length > 200) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// ---- 失败提示 toast ----
// 与 addLog 的分工：addLog 记「发生过什么」（流水账，全留），toast 只报「你现在得知道的事」。
//
// ★为什么必须节流★ 断线时 ws 会连续抛错（error + close + 重连失败…），真按条弹的话
// 右上角会瞬间糊成一片，反而把真正要看的那条盖掉。所以：
//   · 同一标题在 TOAST_THROTTLE_MS 内只弹一次
//   · 同时最多 TOAST_MAX 条（超了掐最老的）
// ★所以 title 里不要拼动态内容★ 比如别把错误码拼进 title —— 每次都不一样，节流就形同虚设。
// 动态原因一律塞 detail，它不参与节流判断。
const TOAST_MS = 5000;             // 单条存活时长
const TOAST_THROTTLE_MS = 5000;    // 同标题最小间隔
const TOAST_MAX = 3;               // 同屏最多几条
const toastLastAt = {};            // 标题 → 上次弹出时间

function toast(title, detail) {
  const wrap = $('toastWrap');
  if (!wrap) return;
  const now = Date.now();
  if (toastLastAt[title] && now - toastLastAt[title] < TOAST_THROTTLE_MS) return;
  toastLastAt[title] = now;
  // 极端情况下（title 都拼了变量）这张表会无限长大，超了 200 条就整体清一次，够用且省事
  if (Object.keys(toastLastAt).length > 200) { for (const k in toastLastAt) delete toastLastAt[k]; }
  while (wrap.children.length >= TOAST_MAX) wrap.removeChild(wrap.firstChild);
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = '<span class="ti">⚠️</span>' +
    '<span class="tb"><b class="tt">' + escapeHtml(title) + '</b>' +
    '<span class="td">' + escapeHtml(detail || '') + '</span></span>' +
    '<span class="tc" title="关闭">✕</span>';
  let closed = false;
  function close() {
    if (closed || !el.parentNode) return;
    closed = true;
    el.classList.add('out');
    // 等退场动画走完再摘节点。用 setTimeout 而不是 animationend ——
    // 页面在后台标签页时动画可能不跑，animationend 永远不来，节点就永久留着了。
    setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 200);
  }
  el.addEventListener('click', close);
  wrap.appendChild(el);
  setTimeout(close, TOAST_MS);
}

// 渲染房间统计行（在线/人气/看过/赞/关注），缓存合并显示
// ★v4.0 语义纠正★ 「在线」= ws 的 ONLINE_RANK_COUNT（真实时人数）；「人气」= get_info 的 data.online（加权热度）
// 两者差一个数量级是正常的（实测 152 vs 6）。不要把人气当在线看，否则会误判"这么多人在看怎么没弹幕"。
function renderRoomStats() {
  const s = window._roomStatsCache || {};
  const fmt = (v) => v == null ? '--' : (typeof v === 'number' && v >= 10000 ? (v / 10000).toFixed(1) + '万' : v.toLocaleString());
  const el = $('roomStats');
  el.style.display = 'block';
  el.innerHTML =
    `<span style="color:#e05a5a;font-weight:600" title="实时在线人数 —— B站 ws 推送 ONLINE_RANK_COUNT。主播视角的真实在线，房间冷清时这个数会很小">在线 ${fmt(s.online)}</span>` +
    ` <span style="color:#9aa0a6;margin:0 6px">|</span> ` +
    `<span style="color:#c98a4b" title="人气值 —— B站按观看时长/互动加权的累计热度，远大于真实在线人数。别拿它判断有没有人说话">人气 ${fmt(s.popularity)}</span>` +
    ` <span style="color:#9aa0a6;margin:0 6px">|</span> ` +
    `<span style="color:#9aa0a6">看过 ${fmt(s.view)}</span>` +
    ` <span style="color:#9aa0a6;margin:0 6px">|</span> ` +
    `<span style="color:#f0a040">赞 ${fmt(s.like)}</span>` +
    ` <span style="color:#9aa0a6;margin:0 6px">|</span> ` +
    `<span style="color:#4caf50">关注 ${fmt(s.attention)}</span>`;
}

// ---- 初始化 ----
if (typeof module === 'undefined') (function init() {   // P4-3b：Node require（module 存在）时跳过初始化
  rebuildVoiceOptions(); // 先用内嵌兜底表填充，保证立即可用
  // 再从服务端拉权威音色表，按上次使用的引擎拉对应那张（edge 14 个 / azure 48 个）；失败静默用兜底表
  const initEngine = localStorage.getItem('dmj_engine') === 'azure' ? 'azure' : 'edge';
  fetch('/api/voices?engine=' + initEngine).then(r => r.ok ? r.json() : null).then(list => {
    if (!Array.isArray(list) || !list.length) return;
    // 若期间用户已切引擎（loadVoiceTable 抢先），不要用旧引擎的表覆盖
    if (voiceTableEngine !== 'edge' && voiceTableEngine !== initEngine) return;
    VOICES = list;
    voiceTableEngine = initEngine;
    rebuildVoiceOptions();
  }).catch(() => {});

  // 自定义弹幕字体：从服务端拉取 public/fonts/ 下的字体列表，动态填进「我的字体」分组
  function loadCustomFonts(selectFamily) {
    fetch('/api/fonts').then(r => r.ok ? r.json() : []).then(list => {
      const grp = $('danmakuFontCustom');
      grp.innerHTML = '';
      if (Array.isArray(list) && list.length) {
        list.forEach(f => {
          const o = document.createElement('option');
          o.value = f.family;
          o.textContent = f.family;
          grp.appendChild(o);
        });
      }
      // 补恢复：若保存的字体是自定义字体（此刻才加载出 option）且当前未选中，恢复并同步服务端
      // （防刷新时 fetch 晚于 loadSettings，导致 select.value 落空、sendConfig 发错值）
      const saved = localStorage.getItem('dmj_danmakuFont');
      if (saved && Array.isArray(list) && list.some(f => f.family === saved) && $('danmakuFont').value !== saved) {
        $('danmakuFont').value = saved;
        if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) sendConfig();
      }
      if (selectFamily) $('danmakuFont').value = selectFamily;
    }).catch(() => {});
  }
  loadCustomFonts();

  // 系统字体：动态读取 Windows 已装字体，填进「系统字体」分组（失败/为空则保留写死的 7 个兜底）
  function loadSystemFonts() {
    fetch('/api/system-fonts').then(r => r.ok ? r.json() : []).then(list => {
      if (!Array.isArray(list) || !list.length) return;
      const grp = document.querySelector('#danmakuFont optgroup[label="系统字体"]');
      if (!grp) return;
      const existing = new Set(Array.from(grp.querySelectorAll('option')).map(o => o.value));
      list.forEach(name => {
        if (existing.has(name)) return;   // 按 value 去重，避免「宋体(SimSun)」和动态「SimSun」重复
        const o = document.createElement('option');
        o.value = name;
        o.textContent = name;
        grp.appendChild(o);
        existing.add(name);
      });
      // 补恢复：若保存的字体是动态读到的系统字体且当前未选中（fetch 晚于 loadSettings），恢复并同步
      const saved = localStorage.getItem('dmj_danmakuFont');
      if (saved && list.includes(saved) && $('danmakuFont').value !== saved) {
        $('danmakuFont').value = saved;
        if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) sendConfig();
      }
    }).catch(() => {});
  }
  loadSystemFonts();
  // 「＋添加字体」：点按钮弹文件选择 → 读成 base64 → 上传服务端 → 刷新列表并自动选中
  $('btnAddFont').onclick = () => { $('fontFile').value = ''; $('fontFile').click(); };
  $('fontFile').addEventListener('change', () => {
    const f = $('fontFile').files && $('fontFile').files[0];
    if (!f) return;
    if (!/\.(ttf|otf)$/i.test(f.name)) { toast('字体文件不支持', '仅接受 .ttf / .otf 格式，这个文件是：' + f.name); return; }
    if (f.size > 30 * 1024 * 1024) { toast('字体文件过大', '上限约 30MB，这个文件 ' + Math.round(f.size / 1048576) + 'MB'); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const base64 = String(reader.result || '').split(',')[1] || '';
      if (!base64) { toast('字体文件读取失败', '文件可能被占用或损坏，换一个试试'); return; }
      fetch('/api/upload-font', {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name: f.name, data: base64 }),
      }).then(r => r.json()).then(res => {
        if (res && res.ok) {
          addLog('sys', '已添加字体「' + res.family + '」，透明窗/OBS 已同步');
          loadCustomFonts(res.family);   // 刷新列表并选中新字体
          sendConfig(); saveSettings();   // 同步透明窗/OBS + 本地保存
        } else {
          toast('字体添加失败', (res && res.msg) || '未知错误');
        }
      }).catch(() => { toast('字体上传失败', '请确认弹幕姬服务还在运行，重启后再试'); });
    };
    reader.readAsDataURL(f);
  });

  $('btnConnect').onclick = () => {
    const roomId = $('roomId').value.trim();
    const cookie = $('cookie').value.trim();
    localStorage.setItem('dmj_room', roomId);
    localStorage.setItem('dmj_cookie', cookie);
    if ($('btnConnect').textContent === '断开') {
      // 【断开 = 立即全停 + 刷新重置】先发 disconnect（服务端立刻清队列/PURGE/关连接，不等 ws 关闭——避免刷新窗口期第二句还在播）
      // 断开后刷新不自动重连，但保留房间号/Cookie（少爷要"断开后房间号别没"）
      try { mqSend({ type: 'disconnect' }); } catch (e) {}
      sessionStorage.setItem('dmj_skip_autoconnect', '1');
      setTimeout(() => location.reload(), 150); // 给 ws 消息留发送时间
      return;
    }
    // 登录状态提示：没填 cookie → 游客模式；填了但缺关键字段 → cookie 无效（按游客连，提醒重填）
    if (!cookie) {
      addLog('info', 'ℹ️ 未填 Cookie，以游客模式连接（5 分钟后弹幕发送者昵称会匿名化）');
    } else if (!/SESSDATA=/.test(cookie) || !/DedeUserID=/.test(cookie)) {
      addLog('err', '⚠️ Cookie 无效（缺少 SESSDATA 或 DedeUserID 字段），按游客模式连接；请重新扫码或复制完整 Cookie');
    }
    // ★v5.6★ 同 880 行：connect 要口令，走 mqSend
    mqSend({ type: 'connect', roomId, cookie });
    $('btnConnect').textContent = '断开';
  };
  $('btnTest').onclick = () => mqSend({ type: 'test' });
  // 一键健康体检：逐项检测运行环境，结果清单带修复建议（分享给别人"没声音"时先点这个）
  // 健康体检：抽成函数供「体检按钮」和「首次启动自动体检」共用
  async function runSelfcheck(firstRun) {
    const ov = $('checkOverlay'), body = $('checkBody'), tEl = $('checkTime');
    ov.style.display = 'flex';
    tEl.textContent = '';
    const h3 = ov.querySelector('h3');
    if (h3) h3.innerHTML = firstRun ? '🚀 首次启动自检' : '🩺 健康体检';
    body.innerHTML = '⏳ 检测中，约需 3~10 秒（含一次真实的晓晓合成测试）…';
    try {
      // ★安全 P0-3★ 服务端已给 /api/selfcheck 加了口令门槛（本机放行、远端要口令头）。
      // 口令走 X-Panel-Key 请求头（不进 URL），本机不带也照常能过。
      const r = await fetch('/api/selfcheck', { headers: apiHeaders() });
      // 403 单独给一句人能看懂的指引，别让远端设备只看到个光秃秃的 HTTP 403
      if (!r.ok) throw new Error('HTTP ' + r.status + (r.status === 403 ? '（远端体检需要先在面板填对操作口令）' : ''));
      const j = await r.json();
      const icon = s => s === 'ok' ? '✅' : (s === 'warn' ? '⚠️' : '❌');
      const color = s => s === 'ok' ? '#4caf50' : (s === 'warn' ? '#f0a040' : '#e05a5a');
      const bad = j.items.filter(it => it.status !== 'ok').length;
      tEl.innerHTML = escapeHtml(j.time) + ' · ' + (bad === 0 ? '<span style="color:#4caf50">全部正常 🎉</span>' : `<span style="color:#f0a040">${bad} 项需要处理</span>`);
      body.innerHTML = j.items.map(it =>
        `<div style="display:flex;gap:8px;margin-bottom:10px">` +
          `<span style="flex:0 0 auto">${icon(it.status)}</span>` +
          `<div style="flex:1;min-width:0">` +
            `<b style="color:${color(it.status)}">${escapeHtml(it.name)}</b>：<span style="color:var(--dim)">${escapeHtml(it.detail)}</span>` +
            (it.advice ? `<div style="color:#f0a040;margin-top:3px">→ ${escapeHtml(it.advice)}</div>` : '') +
          `</div>` +
        `</div>`).join('');
    } catch (e) {
      body.innerHTML = '<span style="color:#e05a5a">体检失败：' + escapeHtml(e.message) + '</span>';
    }
  }
  $('btnCheck').onclick = () => runSelfcheck(false);
  // 打开/关闭透明弹幕窗（双向开关）：点一下打开（文字变「关闭透明窗」），再点关闭（变回「打开透明窗」）
  let overlayOpen = false;
  $('btnDanmaku').onclick = async () => {
    const btn = $('btnDanmaku');
    const opening = !overlayOpen;
    try {
      const r = await fetch((opening ? '/api/open-overlay' : '/api/close-overlay'), { headers: apiHeaders() });
      const j = await r.json();
      if (j.ok) overlayOpen = opening;
      btn.textContent = overlayOpen ? '🪟 关闭透明窗' : '🪟 打开透明窗';
      btn.title = overlayOpen ? '关闭透明弹幕窗' : '打开透明桌面弹幕窗（透明+置顶+可拖动，进游戏也显示）';
      addLog(j.ok ? 'sys' : 'err', j.msg || (overlayOpen ? '已关闭透明弹幕窗' : '已打开透明弹幕窗'));
    } catch (e) {
      addLog('err', (opening ? '打开' : '关闭') + '透明弹幕窗失败: ' + e.message);
      // 透明窗是 OBS 抓屏用的，失败时画面上什么都不出现，主播会以为"OBS 配置错了"，
      // 实际是服务端没起来或 Electron 启动失败 —— 必须直接说出来
      toast(opening ? '透明弹幕窗打不开' : '透明弹幕窗关不掉', e.message);
    }
  };
  // 一键复制浏览器源链接：拼当前 origin（端口自动跟随）+ 所选显示模式
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise((resolve, reject) => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); resolve(); }
      catch (e) { reject(e); }
      finally { document.body.removeChild(ta); }
    });
  }
  $('btnCopyDanmaku').onclick = () => {
    const mode = $('danmakuMode').value === 'fly' ? 'fly' : 'list';
    const params = new URLSearchParams({
      mode,
      fontSize: $('danmakuFontSize').value || '32',
      color: $('danmakuColor').value || '#ffffff',
      random: $('swDanmakuRandom').classList.contains('on') ? '1' : '0',
      font: $('danmakuFont').value || 'Microsoft YaHei',
    });
    const url = location.origin + '/danmaku.html?' + params.toString();
    copyText(url).then(() => {
      const b = $('btnCopyDanmaku');
      const old = b.textContent;
      b.textContent = '✅ 已复制';
      b.style.color = 'var(--green)';
      setTimeout(() => { b.textContent = old; b.style.color = ''; }, 1500);
      addLog('sys', '已复制浏览器源链接：' + url);
    }).catch(() => {
      addLog('err', '自动复制失败，请手动复制：' + url);
    });
  };
  $('btnCheckClose').onclick = () => { $('checkOverlay').style.display = 'none'; };
  $('btnClearLog').onclick = () => $('log').innerHTML = '';
  // 导出诊断日志：下载 danmuji-diagnose.txt（含环境信息+完整诊断日志+事件记录），发给作者即可定位问题
  $('btnExportLog').onclick = async () => {
    try {
      const r = await fetch('/api/diagnose', { headers: apiHeaders() });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const blob = await r.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'danmuji-diagnose.txt';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      addLog('sys', '已导出诊断日志 danmuji-diagnose.txt，把这个文件发给作者就能快速定位问题');
    } catch (e) {
      addLog('err', '导出失败: ' + e.message);
    }
  };
  // 屏蔽词：点添加按钮 / 输入框回车 → 加词
  $('btnAddBlockWord').onclick = addBlockWord;
  $('blockWordInput').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addBlockWord(); } });
  // 自定义下拉：触发器展开/收起 + 点击外部关闭
  $('blockWordTrigger').onclick = (e) => { e.stopPropagation(); toggleBlockDropdown(!dd.open); };
  document.addEventListener('click', (e) => { if (!e.target.closest('#blockWordDropdown')) toggleBlockDropdown(false); });
  // 批量删除：Ctrl/Shift 多选后点按钮
  $('btnRemoveBlockWord').onclick = () => {
    if (!dd.sel.size) return;
    window._blockWordsList = (window._blockWordsList || []).filter(w => !dd.sel.has(w));
    dd.sel.clear();
    renderBlockWords(); sendConfig(); saveSettings();
  };

  // 清空浏览器记住的房间号和 Cookie（清 localStorage + 清空输入框）
  $('btnClearRoomCookie').onclick = () => {
    localStorage.removeItem('dmj_room');
    localStorage.removeItem('dmj_cookie');
    $('roomId').value = '';
    $('cookie').value = '';
    addLog('info', '已清空房间号和 Cookie（浏览器记忆已清，下次连接需重新填）');
  };

  // ---- B站扫码登录 ----
  let qrKey = null, qrTimer = null;
  $('btnScan').onclick = async () => {
    try {
      const r = await fetch('/api/qrcode');
      const j = await r.json();
      if (j.error) throw new Error(j.error);
      qrKey = j.key;
      $('qrImg').src = j.image;
      $('scanOverlay').style.display = 'flex';
      $('qrStatus').textContent = '用B站APP扫码，手机上确认登录';
      pollQr();
    } catch (e) { addLog('err', '扫码失败: ' + e.message); toast('二维码获取失败', e.message + '（检查网络或稍后再试）'); }
  };
  function pollQr() {
    clearTimeout(qrTimer);
    if (!qrKey) return;
    fetch('/api/qrcode/poll?key=' + qrKey)
      .then(r => r.json())
      .then(j => {
        if (j.code === 0 && j.cookie) {
          $('cookie').value = j.cookie;
          localStorage.setItem('dmj_cookie', j.cookie);
          qrKey = null;
          // 扫码成功后自动重连：原来只把 Cookie 填进输入框、不触发连接，
          // 用户还得手动点"连接"；而 Cookie 失效时旧连接已死，不主动重连就一直收不到弹幕。
          // （服务端 connectRoom 会自行判断旧连接死活：活着复用、死了自动关掉重建）
          const rid = ($('roomId').value || '').trim();
          if (rid) {
            $('qrStatus').textContent = '✅ 登录成功！正在重连...';
            addLog('info', '✅ B站扫码登录成功，Cookie 已保存，正在重连');
            setTimeout(() => {
              try { mqSend({ type: 'connect', roomId: rid, cookie: j.cookie }); } catch (e) { /* 忽略 */ }
              setTimeout(() => { $('scanOverlay').style.display = 'none'; }, 800);
            }, 500);
          } else {
            $('qrStatus').textContent = '✅ 登录成功！Cookie 已填入（请填房间号后点连接）';
            addLog('info', '✅ B站扫码登录成功，Cookie 已保存');
            setTimeout(() => { $('scanOverlay').style.display = 'none'; }, 1500);
          }
        } else if (j.code === 0) {
          // 登录成功但没提取到 Cookie（B站跨域跳转）
          $('qrStatus').textContent = '✅ 登录成功！但Cookie提取失败，请手动复制填入输入框';
          addLog('err', '登录成功但Cookie提取失败，请手动粘贴Cookie');
          qrKey = null;
          setTimeout(() => { $('scanOverlay').style.display = 'none'; }, 2500);
        } else if (j.code === 86101) {
          $('qrStatus').textContent = '等待扫码...';
          qrTimer = setTimeout(pollQr, 2000);
        } else if (j.code === 86090) {
          $('qrStatus').textContent = '已扫码，请在手机上确认';
          qrTimer = setTimeout(pollQr, 2000);
        } else if (j.code === 86038) {
          $('qrStatus').textContent = '二维码已过期，请重新点扫码登录';
          qrKey = null;
        } else {
          $('qrStatus').textContent = j.message || '等待中...';
          qrTimer = setTimeout(pollQr, 2000);
        }
      })
      .catch(() => { qrTimer = setTimeout(pollQr, 3000); });
  }
  $('btnQrCancel').onclick = () => { $('scanOverlay').style.display = 'none'; qrKey = null; clearTimeout(qrTimer); };

  // 恢复上次的房间号/Cookie
  const savedRoom = localStorage.getItem('dmj_room');
  const savedCookie = localStorage.getItem('dmj_cookie');
  if (savedRoom) $('roomId').value = savedRoom;
  if (savedCookie) $('cookie').value = savedCookie;

  // Cookie/房间号：失焦自动保存到 localStorage（手填/手改也要能保存，不依赖点连接按钮）
  $('cookie').addEventListener('change', () => { localStorage.setItem('dmj_cookie', $('cookie').value.trim()); });
  $('roomId').addEventListener('change', () => { localStorage.setItem('dmj_room', $('roomId').value.trim()); });

  // 通用控件：checkbox/radio/select 用 change（失焦触发即可），input/textarea 用 input（实时触发）
  ['readDanmaku','readEnter','readUsername','onlyGuardEnter','readGift','readSC','readGuard','giftThreshold','scThreshold','voice','engine','voiceDanmaku','voiceEnter','voiceGift','voiceSC','voiceGuard'].forEach(id => {
    $(id).addEventListener('change', () => { syncEngineUI(); sendConfig(); saveSettings(); });
  });
  // Azure 区域/密钥：用 change（失焦/回车才触发），避免每敲一个字符就下发一次配置
  ['azureRegion','azureKey'].forEach(id => {
    const el = $(id);
    // 填了 Key 立刻收掉「没填 Key」的提醒，不用等下一次切引擎
    if (el) el.addEventListener('change', () => { sendConfig(); saveSettings(); updateVoiceHint(); });
  });
  // 弹幕小窗显示模式：保存到 localStorage + 通过 config 广播同步给透明窗/OBS
  $('danmakuMode').addEventListener('change', () => { sendConfig(); saveSettings(); });
  // 弹幕小窗外观：字号/颜色/字体 + 循环颜色开关（按固定顺序循环取色）
  $('danmakuFontSize').addEventListener('change', () => { sendConfig(); saveSettings(); });
  $('danmakuColor').addEventListener('change', () => { sendConfig(); saveSettings(); });
  $('danmakuFont').addEventListener('change', () => { sendConfig(); saveSettings(); });
  $('swDanmakuRandom').addEventListener('click', () => { $('swDanmakuRandom').classList.toggle('on'); sendConfig(); saveSettings(); });
  // 过滤规则开关（sw 点击切换 on/off）
  ['swFilterEmpty','swFilterEmoji','swReadFollowOnly','swReadFollowing','swPriorityGift','swAzureHighValue'].forEach(id => {
    $(id).addEventListener('click', () => { $(id).classList.toggle('on'); sendConfig(); saveSettings(); });
  });

  // ---- 点歌机 ----
  $('swMusic').addEventListener('click', () => {
    $('swMusic').classList.toggle('on');
    const on = $('swMusic').classList.contains('on');
    sendConfig();
    addLog('info', on ? '🎵 点歌功能已开启' : '🎵 点歌功能已关闭');
  });
  // 数字输入框：只放行数字（纯文本不圆整，BACKSPACE 可自由删到空）
  const MQ_LIMITS = {
    musicVolume: [0, 100, 80],
    musicUserCooldown: [0, 3600, 120],
    musicUserMax: [1, 10, 1],       // 每人上限：1-10 首（含正在播的那首）
    musicQueueMax: [1, 20, 20],     // 总池子上限：最多 20 首
  };
  Object.keys(MQ_LIMITS).forEach(id => {
    $(id).addEventListener('input', () => {
      $(id).value = $(id).value.replace(/[^\d]/g, '').slice(0, 4);
    });
    $(id).addEventListener('change', () => {
      const [lo, hi, def] = MQ_LIMITS[id];
      const v = parseInt($(id).value, 10);
      if (isNaN(v)) $(id).value = def;
      else if (v < lo) $(id).value = lo;
      else if (v > hi) $(id).value = hi;
      sendConfig();
    });
  });
  // 提示音两个开关（v5.0）：成功类 / 失败类分开控制，关了不念但队列照常变、日志照记
  $('musicTtsOk').addEventListener('change', sendConfig);
  $('musicTtsFail').addEventListener('change', sendConfig);
  $('musicAllowSameSong').addEventListener('change', sendConfig);
  // 优先 UP 主：改完立即生效（服务端每次点歌实时读，不用重启）
  if ($('musicPreferUps')) {
    $('musicPreferUps').addEventListener('change', () => {
      sendConfig();
      addLog('info', '🎧 优先UP主：' + ($('musicPreferUps').value.trim() || '已关闭'));
    });
  }
  // ★v5.1：歌库目录已锁定在「程序目录/music」★
  // 输入框降级为只读展示（绝对路径由服务端通过 musicStatus.dir 下发，前端自己推不出来）。
  // 不再从 localStorage 读旧路径；老的 dmj_music_dir 键顺手删掉，
  // 免得以后排查时看到这个残留键，误以为填路径还有用。
  localStorage.removeItem('dmj_music_dir');
  $('btnMusicImport').addEventListener('click', () => {
    addLog('info', '📂 正在重新扫描歌库目录…');
    mqSend({ type: 'musicImport' });   // 不再传 dir：服务端只认当前歌库目录
  });

  // ★v6.3（P0-3）应用歌库目录★
  // 为什么走 config 消息而不是新造一个 musicSetDir 类型：
  //   'config' 早已在服务端 PANEL_OP_TYPES 鉴权保护集里 → 远端设备必须填对口令，
  //   本机 127.0.0.1 放行。新造类型就得记得同步加进保护集，忘一次就是"裸奔"
  //   （musicOnlineSearch 当年正是这么漏的，后果是同一 WiFi 谁都能刷）。
  // 真正落地（清旧索引 + 重建 + 不删硬盘文件）在服务端 applyMusicDir()，这里只送路径。
  const doApplyMusicDir = () => {
    const el = $('musicDir');
    if (!el) return;
    if (el.readOnly) { addLog('err', '歌库目录已被环境变量 DM_MUSIC_DIR 锁定，面板无法修改'); return; }
    const dir = String(el.value || '').trim();
    addLog('info', '📁 应用歌库目录：' + (dir || '（留空 → save\\music）'));
    mqSend({ type: 'config', cfg: { musicDir: dir } });
  };
  $('btnMusicDirApply').addEventListener('click', doApplyMusicDir);
  // 回车也应用（跟旁边的搜索框一致的操作习惯）
  $('musicDir').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); doApplyMusicDir(); }
  });
  // ★P3-1★ 本地歌库搜索：SearchController 统一接管（原 mqDoSearch + btn/keydown/input 三段手写已删）
  //   · 清空（input：× / 全选 Delete / 粘贴覆盖成空）→ clear()：列表 + 占位 + items 缓存三样一起清
  //   · 空关键词点「搜」/回车 → submit() 里 clear()，不发请求
  //   · 本地与在线的差别只剩参数：cfg（文案/条目模板）与 collapseOnClear=false（保留占位文案）
  const localSearchCtl = makeSearchController({
    input: $('musicSearch'),
    box: $('musicResults'),
    cfg: LOCAL_SEARCH_CFG,
    send: kw => mqSend({ type: 'musicSearch', kw, limit: 30 }),
  }).bind();
  $('btnMusicSearch').addEventListener('click', () => localSearchCtl.submit());
  // 搜索结果点 ＋ → 点歌（v5.1：排到队尾，连点多首按点击顺序播；服务端同时豁免观众级队列规则）
  $('musicResults').addEventListener('click', e => {
    const el = e.target.closest('[data-add]');
    if (!el) return;
    mqSend({ type: 'musicEnqueue', id: el.dataset.add, uname: '面板点歌' });
  });
  // 队列点 ✕ → 移出
  $('musicQueue').addEventListener('click', e => {
    const el = e.target.closest('[data-del]');
    if (!el) return;
    mqSend({ type: 'musicRemove', pos: parseInt(el.dataset.del, 10) });
  });
  $('btnMusicSkip').addEventListener('click', () => mqSend({ type: 'musicSkip' }));
  $('btnMusicPause').addEventListener('click', () => {
    // 按当前状态决定是"暂停"还是"继续"（按钮文案就是状态指示）
    const paused = !!(musicLastStatus && musicLastStatus.paused);
    mqSend({ type: paused ? 'musicResume' : 'musicPause' });
  });
  // 权限矩阵：任一勾选变化立刻同步给服务端
  [ 'musicPermAddAdmin', 'musicPermAddFan', 'musicPermAddGuest',
    'musicPermSkipAdmin', 'musicPermSkipFan', 'musicPermSkipGuest',
    'musicPermPauseAdmin', 'musicPermPauseFan', 'musicPermPauseGuest',
    'musicPermClearAdmin', 'musicPermClearFan', 'musicPermClearGuest',
    'musicPermVolumeAdmin', 'musicPermVolumeFan', 'musicPermVolumeGuest',
  ].forEach(id => $(id).addEventListener('change', sendConfig));
  // 面板口令：存浏览器本地，下次自动回填（服务端不落盘，重启后靠面板重新下发）
  $('musicOpPassword').value = localStorage.getItem('dmj_music_pwd') || '';
  $('musicOpPassword').addEventListener('change', () => {
    localStorage.setItem('dmj_music_pwd', $('musicOpPassword').value.trim());
    sendConfig();
  });
  $('btnMusicClearQueue').addEventListener('click', () => {
    if (!confirm('清空等待队列？正在播放的那首不受影响。')) return;
    mqSend({ type: 'musicClearQueue' });
  });
  $('btnMusicClearLib').addEventListener('click', () => {
    if (!confirm('清空歌库索引？\n硬盘上的音乐文件不会被删除，只是移出歌库。')) return;
    mqSend({ type: 'musicClearLibrary' });
  });

  // ---------------- 点歌来源：本地歌库（v5.3，少爷要求本地/在线分开）----------------
  // ★不用重启★ 指令层每次点歌都实时读 cfg（isLocalEnabled），跟「观众点歌搜B站」同理。
  // 关掉后要提醒一句：本地是唯一不依赖网络的来源，本地和在线都关 = 观众点不出歌。
  if ($('swLocal')) {
    $('swLocal').addEventListener('click', () => {
      const el = $('swLocal');
      el.classList.toggle('on');
      const on = el.classList.contains('on');
      sendConfig();
      saveSettings();
      const onlineOn = $('swMusicOnline').classList.contains('on');
      const fbOn = $('swDmFallback') ? $('swDmFallback').classList.contains('on') : true;
      if (on) {
        addLog('info', '🎵 弹幕点歌：先搜本地歌库，没命中再去 B 站搜');
      } else {
        const why = !onlineOn ? '「在线点歌」总开关没开'
          : (!fbOn ? '「观众点歌搜B站」没开' : '');
        addLog('info', '🎵 弹幕点歌：跳过本地，直接走在线'
          + (why ? '（⚠️ ' + why + '，观众会点不出歌，只会听到「点歌暂时用不了」）' : ''));
      }
    });
  }

  // ---------------- 在线点歌（v5.2）----------------
  // ★开关改完要重启服务★：音源脚本子进程是在服务启动时拉起的，
  // 不重启的话只改了配置文件，界面上勾了却还是"没开"（容易当成 bug）。
  $('swMusicOnline').addEventListener('click', () => {
    const el = $('swMusicOnline');
    el.classList.toggle('on');
    const on = el.classList.contains('on');
    sendConfig();
    saveSettings();
    addLog('info', on
      ? '🌐 在线点歌已设为开启，★重启服务后生效★'
      : '🌐 在线点歌已设为关闭，★重启服务后生效★');
    renderOnlineStatus({ enabled: false });   // 当前进程里的实际状态还没变，先如实显示"未开启"
    $('musicOnlineInfo').textContent = on ? '待重启' : '未开启';
  });

  // 观众点歌回落（v5.2+）：★不用重启★ 指令层每次实时读 cfg 判断（canOnlineFallback）
  if ($('swDmFallback')) {
    $('swDmFallback').addEventListener('click', () => {
      const el = $('swDmFallback');
      el.classList.toggle('on');
      const on = el.classList.contains('on');
      sendConfig();
      saveSettings();
      const onlineOn = $('swMusicOnline').classList.contains('on');
      addLog('info', on
        ? ('🌐 观众点歌：本地没有就搜 B 站' + (onlineOn ? '' : '（⚠️「B站点歌」总开关没开，实际不生效）'))
        : '🌐 观众点歌：只找本地歌库');
    });
  }

  // ★P3-1★ 在线搜歌：同一 SearchController，差异只剩参数 ——
  //   · cfg = ONLINE_SEARCH_CFG（条目模板带时长/来源标签、占位文案「在线没搜到」）
  //   · collapseOnClear = true（#onlineResults 初始就是 display:none；清空 = 收起回「从没搜过」）
  //   · send 里带日志 + limit 15
  // 原 clearOnlineResults / doOnlineSearch / 两段手写监听 / onlineCache 全部删除；
  // 本地与在线以后修一处两边都生效（N1 只修一边漏另一边的教训到此为止）。
  onlineSearchCtl = makeSearchController({
    input: $('onlineSearch'),
    box: $('onlineResults'),
    cfg: ONLINE_SEARCH_CFG,
    send: kw => {
      addLog('info', '🌐 在线搜索：' + kw);
      mqSend({ type: 'musicOnlineSearch', kw, limit: 15 });
    },
  }).bind();
  $('btnOnlineSearch').addEventListener('click', () => onlineSearchCtl.submit());
  $('onlineResults').addEventListener('click', e => {
    const el = e.target.closest('[data-online]');
    if (!el) return;
    const idx = parseInt(el.dataset.online, 10);
    // ★P3-1★ 缓存唯一真相 = 控制器的 items（原来的 onlineCache 第二份已删）
    const pick = onlineSearchCtl.items[idx];
    if (!pick) return;
    addLog('info', `🌐 正在下载并点歌：${pick.name} / ${pick.singer}`);
    // 回传用户选中的那条，服务端不再重搜（保证点的就是看到的）
    mqSend({
      type: 'musicOnlineEnqueue',
      uname: '面板点歌',
      result: {
        source: pick.source, songmid: pick.songmid, hash: pick.hash,
        bvid: pick.bvid,   // B 站源靠这个定位视频
        name: pick.name, singer: pick.singer, album: pick.album,
        duration: pick.duration, qualities: pick.qualities,
      },
    });
  });
  $('btnOnlineReload').addEventListener('click', () => {
    addLog('info', '🔄 正在重扫音源脚本…');
    mqSend({ type: 'musicOnlineReload' });
  });
  $('btnOnlineClean').addEventListener('click', () => {
    if (!confirm('清理过期的在线歌曲缓存？\n（默认保留 7 天内、总量 2GB 以内）')) return;
    mqSend({ type: 'musicOnlineCleanCache' });
  });
  // 防刷屏文本框：只允许数字（纯文本无 step 圆整，BACKSPACE 可自由删到 0）
  $('dedupWindow').addEventListener('input', () => {
    $('dedupWindow').value = $('dedupWindow').value.replace(/[^\d]/g, '').slice(0, 4);
    sendConfig();
    saveSettings();
  });
  // 队列容量 / 最长字数：只允许数字
  $('queueCapacity').addEventListener('input', () => {
    $('queueCapacity').value = $('queueCapacity').value.replace(/[^\d]/g, '').slice(0, 5);
    sendConfig();
    saveSettings();
  });
  $('maxTextLength').addEventListener('input', () => {
    $('maxTextLength').value = $('maxTextLength').value.replace(/[^\d]/g, '').slice(0, 2);
    const v = parseInt($('maxTextLength').value);
    if (!isNaN(v)) {
      if (v > 30) $('maxTextLength').value = '30';
      if (v < 1 && $('maxTextLength').value !== '') $('maxTextLength').value = '1';
    }
    sendConfig();
    saveSettings();
  });
  // 自定义尾词：文本直接保存（留空=不加尾词）
  $('tailWord').addEventListener('input', () => {
    sendConfig();
    saveSettings();
  });
  // 进场昵称长度：只允许数字，强制 1-20（B站昵称上限20字）
  $('enterNameMax').addEventListener('input', () => {
    $('enterNameMax').value = $('enterNameMax').value.replace(/[^\d]/g, '').slice(0, 2);
    const v = parseInt($('enterNameMax').value);
    if (!isNaN(v)) {
      if (v > 20) $('enterNameMax').value = '20';
      if (v < 1 && $('enterNameMax').value !== '') $('enterNameMax').value = '1';
    }
    sendConfig();
    saveSettings();
  });
  // 通用加减按钮（+1/-1，clamp 到 [min,max]）
  function spinInput(id, delta, min, max) {
    const el = $(id);
    let v = parseInt(el.value);
    if (isNaN(v)) v = min;
    v = Math.max(min, Math.min(max, v + delta));
    el.value = String(v);
    sendConfig();
    saveSettings();
  }
  // 各输入框的 [min, max]：防刷屏0-999 / 队列1-999 / 进场昵称1-20 / 弹幕字数1-30
  $('dedupWindowDown').onclick = () => spinInput('dedupWindow', -1, 0, 999);
  $('dedupWindowUp').onclick = () => spinInput('dedupWindow', 1, 0, 999);
  $('queueCapacityDown').onclick = () => spinInput('queueCapacity', -1, 1, 999);
  $('queueCapacityUp').onclick = () => spinInput('queueCapacity', 1, 1, 999);
  $('enterNameMaxDown').onclick = () => spinInput('enterNameMax', -1, 1, 20);
  $('enterNameMaxUp').onclick = () => spinInput('enterNameMax', 1, 1, 20);
  $('maxTextLengthDown').onclick = () => spinInput('maxTextLength', -1, 1, 30);
  $('maxTextLengthUp').onclick = () => spinInput('maxTextLength', 1, 1, 30);
  // 通用 BACKSPACE 拦截：个位数时按各输入框规则处理（不删空）
  // 值=1（最小数）→ 最大数（999/20/30）；值=2-9 → 1（最小数）；多位数正常删
  [['queueCapacity', 999], ['enterNameMax', 20], ['maxTextLength', 30]].forEach(([id, maxV]) => {
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && $(id).value.length === 1) {
        e.preventDefault();
        const v = parseInt($(id).value);
        $(id).value = (v <= 1) ? String(maxV) : '1';
        sendConfig();
        saveSettings();
      }
    });
  });
  // 防刷屏专用 BACKSPACE（少爷规则）：个位数(1-9) → 0；0 → 999（最大数）；多位数正常删
  $('dedupWindow').addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && $('dedupWindow').value.length === 1) {
      e.preventDefault();
      $('dedupWindow').value = ($('dedupWindow').value === '0') ? '999' : '0';
      sendConfig();
      saveSettings();
    }
  });
  $('rate').addEventListener('input', () => { $('rateVal').textContent = $('rate').value + '%'; sendConfig(); saveSettings(); });
  $('pitch').addEventListener('input', () => { $('pitchVal').textContent = $('pitch').value + 'Hz'; sendConfig(); saveSettings(); });
  // 音量 = 播报音量：服务端系统直出时也生效（PCM 缩放），必须实时同步服务端
  // 滑块 ↔ 数字框双向同步（v4.4 加的精确输入：拖动够快但不精确，要准确值得能打字）
  $('volume').addEventListener('input', () => {
    $('volumeNum').value = $('volume').value;
    sendConfig();
    saveSettings();
  });
  // 只放行数字（纯文本，BACKSPACE 可自由删到空；不圆整，光标不乱跳）
  $('volumeNum').addEventListener('input', () => {
    $('volumeNum').value = $('volumeNum').value.replace(/[^\d]/g, '').slice(0, 3);
  });
  const commitVolumeNum = () => {
    let v = parseInt($('volumeNum').value, 10);
    if (isNaN(v)) v = parseInt($('volume').value, 10) || 50;   // 空/非法 → 回退到滑块当前值
    v = Math.max(0, Math.min(100, v));
    $('volumeNum').value = v;
    $('volume').value = v;
    sendConfig();
    saveSettings();
  };
  $('volumeNum').addEventListener('change', commitVolumeNum);
  $('volumeNum').addEventListener('keydown', e => {
    if (e.key === 'Enter') { commitVolumeNum(); $('volumeNum').blur(); }
  });
  $('roomId').addEventListener('keydown', e => { if (e.key === 'Enter') $('btnConnect').click(); });

  // 首次启动自动体检：config.firstRunDone 未置位时，页面首次打开自动弹一次自检（朋友第一次打开就知道环境是否就绪）
  (async function firstRunCheck() {
    try {
      const r = await fetch('/api/firstrun');
      if (!r.ok) return;
      const j = await r.json();
      if (!j.done) {
        runSelfcheck(true);
        fetch('/api/firstrun', { method: 'POST' }).catch(() => {});
      }
    } catch (e) { /* 静默：首启检查失败不影响使用 */ }
  })();
})();

// 页面从后台切回时立即重连 ws（Chrome 后台标签页会节流 setTimeout，导致自动重连延迟）
if (typeof module === 'undefined') document.addEventListener('visibilitychange', () => {   // P4-3b：Node require（module 存在）时跳过
  if (document.hidden) {
    // 切到后台：主动 ping 一次检查 ws 活性（后台节流可能让 ws 半死）
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'ping' })); } catch (e) {}
    }
  } else {
    // 切回前台：立即重连
    if (ws && ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) {
      addLog('info', '页面回到前台，立即重连…');
      if (wsReconnectTimer) { clearInterval(wsReconnectTimer); wsReconnectTimer = null; }
      connectWs();
    }
  }
});

// 圆圈问号说明气泡：悬停跟随鼠标 + 点击固定显示 + 点别处关闭
if (typeof module === 'undefined') (function initTip() {   // P4-3b
  const tipbox = document.getElementById('tipbox');
  let pinned = null;
  function showTip(ev, el) {
    tipbox.textContent = el.dataset.tip || '';
    tipbox.classList.add('show');
    posTip(ev);
  }
  function posTip(ev) {
    const pad = 12;
    const r = tipbox.getBoundingClientRect();
    let x = ev.clientX + pad, y = ev.clientY + pad;
    if (x + r.width > innerWidth - 8) x = ev.clientX - r.width - pad;
    if (y + r.height > innerHeight - 8) y = ev.clientY - r.height - pad;
    tipbox.style.left = x + 'px';
    tipbox.style.top = y + 'px';
  }
  function hideTip() { if (!pinned) tipbox.classList.remove('show'); }
  document.querySelectorAll('.info').forEach(el => {
    el.addEventListener('mouseenter', (e) => { pinned = null; showTip(e, el); });
    el.addEventListener('mousemove', posTip);
    el.addEventListener('mouseleave', hideTip);
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      pinned = (pinned === el) ? null : el;
      document.querySelectorAll('.info').forEach(i => i.classList.toggle('active', i === el));
      if (pinned) showTip(e, el); else hideTip();
    });
  });
  document.addEventListener('click', () => {
    pinned = null;
    document.querySelectorAll('.info').forEach(i => i.classList.remove('active'));
    hideTip();
  });
})();

// ---- 右栏折叠分组 ----
// 右栏三块（屏蔽设置 / 弹幕小窗 / 点歌机）叠起来很长，直播时想瞄一眼点歌队列得滚半天。
// 现在点标题即可折叠，状态存 localStorage，下次打开保持。
//
// ★key 的三级兜底★ 优先 data-fold 属性（将来想固定 key 就加这个属性，最稳）；
// 没有再退到标题文本（取 h2 的**第一个文本节点**，避开里面那个 ? 提示图标的 span 文字）；
// 最后退到序号。任一层拿到空值都不会崩，最坏情况只是"折叠状态没被记住"。
//
// ★为什么点 ? 图标不会连带折叠★ tooltip 那段已经对 .info 的 click 调了 stopPropagation，
// 事件走不到 h2 上，所以不用在这里额外判断 target。
//
// ★存档策略：只存"折起来的"★ 展开的一律不写。这样存档不会越用越大，
// 而且将来新增/改名某一块时，缺省就是展开 —— 不会出现"面板打开一片光秃秃"的意外。
function initRightFold() {   // P4-3b：由 IIFE 改成具名函数（导出给单测），自动调用见文件末尾守卫
  const col = document.getElementById('colRight');
  if (!col) return;
  const cards = Array.prototype.slice.call(col.querySelectorAll(':scope > .card'));
  const KEY = 'dmj_fold';
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { saved = {}; }

  function persist() {
    try {
      const next = {};
      cards.forEach(c => { if (c.classList.contains('folded') && c.dataset.foldKey) next[c.dataset.foldKey] = true; });
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch (e) { /* localStorage 满/被禁：折叠照样能用，只是不记忆 */ }
  }

  cards.forEach((card, i) => {
    const h2 = card.querySelector(':scope > h2');
    if (!h2) return;
    const titleText = ((h2.firstChild && h2.firstChild.nodeValue) || '').trim();
    const key = card.dataset.fold || titleText || ('idx' + i);
    card.dataset.foldKey = key;
    // 只认 true：存档被写脏（比如手工改过）也不会把整栏全收起来
    if (saved[key] === true) card.classList.add('folded');
    h2.addEventListener('click', (ev) => {
      // ★双保险：点「?」提示图标时不许折叠★
      // tooltip 那段已经对 .info 的 click 调了 stopPropagation，但那是别处的既有逻辑 ——
      // 万一将来被改动（或某浏览器冒泡行为不符预期），点提示就会把整块收起来，
      // 表现为"我就想看个说明，结果卡片没了"。这里再判一次，成本几乎为零。
      // 用 closest 而不是 ===，因为 ? 图标里的文字节点也可能成为 target。
      if (ev && ev.target && typeof ev.target.closest === 'function' && ev.target.closest('.info')) return;
      card.classList.toggle('folded');
      persist();
    });
  });
}
if (typeof module === 'undefined') initRightFold();   // P4-3b：浏览器里照旧自动初始化

// ★P4-3b★ Node 单测可直接 require（浏览器里 module 未定义 → 跳过）
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    mqEsc, fmtDur, renderSearchList, makeSearchController, renderMusicResults, renderMusicStatus,
    musicSetLibraryInfo, npRender, setSpeaking, setSpeakEnd, dmStore, storeSet, LOCAL_SEARCH_CFG,
    ONLINE_SEARCH_CFG, escapeHtml, toast, applyCfg, initRightFold, cfgViewHooks,
  };
}
