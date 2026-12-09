/**
 * 面板操作鉴权（点歌机 v4.4）
 * =================================================
 * 为什么需要：`server.listen(port)` 没绑 host = 监听 0.0.0.0，
 * 同一局域网里任何设备都能打开面板。播放控制 / 歌库写操作要是没门槛，
 * 谁进来都能把你的歌切了、把你的库清了。
 *
 * 规则（简单到不会配错）：
 *   · 本机（127.0.0.1 / ::1 / ::ffff:127.0.0.1）→ 一律放行（就是主播自己）
 *   · 其他地址 → 必须带对面板口令；**没设口令就一律拒绝**（安全默认，绝不默认放行）
 *
 * 口令不落盘（server.js 的 SENSITIVE_FIELDS 里有 musicOpPassword），
 * 只存在于服务端内存 + 浏览器 localStorage，服务重启后靠面板重新下发。
 */
const PANEL_OP_TYPES = new Set([
  'musicEnqueue', 'musicSkip', 'musicStop', 'musicPause', 'musicResume',
  'musicRemove', 'musicClearQueue', 'musicVolume',
  'musicImport', 'musicDeleteTrack', 'musicClearLibrary',
  // 在线音源（v5.2）：会联网、会写缓存、会往队列塞歌，都算写操作。
  // ★安全 P0-2（原 v6.0 全盘复查发现）★ musicOnlineSearch 原注释写的是"只读查询故意不拦"，
  // 那是误判：它虽然不写本地文件，但**每次调用都会真实发起 B站/常规源网络请求**（server.js 里
  // onlineSearch + biliMusic.search 两路并发），而且当年没有任何频控 —— 同一 WiFi 下任何设备
  // 都能无口令高频刷，拿主播的公网 IP 去打 B站搜索。一旦被风控（-352 请求被拦截），
  // 倒霉的是主播自己的点歌全被拒。只读 ≠ 无成本，涉及出网就得算写操作。
  'musicOnlineSearch', 'musicOnlineEnqueue', 'musicOnlineCleanCache', 'musicOnlineReload',
  // ★整个弹幕姬的全局配置（v5.2+ 补）★ 之前漏了这一条，后果比点歌严重得多：
  // 同一个 WiFi 下任何设备打开面板都能改音量/音色/屏蔽词，甚至把 musicOpPassword 改成空
  // —— 口令机制本身被它绕过去了。注意这是"写"操作：只读的 cfg 广播不受影响。
  'config',
  // ★连接/断开/测试（v5.6 安全加固 A2）★ 之前漏了这三条，破坏力其实最大：
  // 同一 WiFi 任何设备能发 disconnect 把弹幕姬当场全停（含音乐）、发 connect 把弹幕源
  // 换成任意房间、发 test 让音箱出声。面板这三处必须走 mqSend 带口令（index.html 已同步）。
  'connect', 'disconnect', 'test',
]);

function isLocalAddress(ip) {
  const s = String(ip || '');
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

/** 从 ws 连接上取来源 IP（取不到就当远端，宁可严一点） */
function wsIsLocal(ws) {
  const ip = (ws && ws._socket && ws._socket.remoteAddress) || '';
  return isLocalAddress(ip);
}

/**
 * @param {object} ws  WebSocket 连接
 * @param {object} msg 收到的消息（远端需带 msg.pwd）
 * @param {string} password 当前配置的面板口令
 */
function panelOpAllowed(ws, msg, password) {
  if (wsIsLocal(ws)) return true;
  const pwd = String(password || '');
  if (!pwd) return false;   // 没设口令 → 远端一律不许操作
  return String((msg && msg.pwd) || '') === pwd;
}

module.exports = { PANEL_OP_TYPES, isLocalAddress, wsIsLocal, panelOpAllowed };
