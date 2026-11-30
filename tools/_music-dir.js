/**
 * 真实歌库目录定位 · 测试公共件（v5.1）
 *
 * ★为什么要有这个文件★
 * v5.1 把本地点歌机的歌库从「程序目录/music」改成了「save/music」（少爷实际把歌放这儿了）。
 * 但 5 个测试脚本里各自硬编码了一遍旧路径 `..\测试音乐`，那目录已经被搬空 → 全都会红。
 * 与其在 5 个文件里各改一遍（下次再搬必漏），不如统一收到这里：**只有这一个真相来源**。
 *
 * ★判定规则★
 * 优先用当前正式路径 save/music；它没歌了才回退到历史路径，方便老机器/老分支还能跑。
 * 两边都空就返回主路径，让测试自己报「目录里没歌」，而不是静默拿到一个不存在的路径。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const AUDIO_RE = /\.(mp3|flac|wav|ogg)$/i;

// ★注意顺序即优先级★ 第一项必须跟 server.js 里的 MUSIC_DIR 保持一致。
// 想换歌库位置时，改 server.js 那一处 + 这里第一项，两处即可。
const CANDIDATES = [
  path.join(ROOT, 'save', 'music'),
  'D:\\workbudd\\2026-08-27-05-54-11\\测试音乐',
];

/** 数一下目录里有几首音频；目录不存在/读不动返回 -1 */
function countAudio(dir) {
  try { return fs.readdirSync(dir).filter(n => AUDIO_RE.test(n)).length; } catch (e) { return -1; }
}

function resolveMusicDir() {
  for (const d of CANDIDATES) {
    if (countAudio(d) > 0) return d;
  }
  return CANDIDATES[0];
}

const MUSIC_DIR = resolveMusicDir();

module.exports = { ROOT, CANDIDATES, AUDIO_RE, countAudio, resolveMusicDir, MUSIC_DIR };
