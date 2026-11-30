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
  // musicOnlineSearch 是只读查询，故意不拦（远端看歌单不敏感，拦了反而没法试听）
  'musicOnlineEnqueue', 'musicOnlineCleanCache', 'musicOnlineReload',
  // ★整个弹幕姬的全局配置（v5.2+ 补）★ 之前漏了这一条，后果比点歌严重得多：
  // 同一个 WiFi 下任何设备打开面板都能改音量/音色/屏蔽词，甚至把 musicOpPassword 改成空
  // —— 口令机制本身被它绕过去了。注意这是"写"操作：只读的 cfg 广播不受影响。
  'config',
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
