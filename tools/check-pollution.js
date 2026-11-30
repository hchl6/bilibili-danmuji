/**
 * 测试污染自检（v5.2）
 * =============================================================
 * 用途：跑完测试后确认「没碰少爷真实数据」。以前是临时敲一串命令，有两个坑：
 *
 *   坑 1 —— 判据太粗：用 `tasklist | grep python.exe` 判残留，把 ComfyUI
 *           （python_embeded\python.exe -s ComfyUI\main.py --port 8300）也算进来，
 *           永远显示「残留 1 个」，久了就没人看这条报警了。
 *           正确判据：看**命令行**里有没有 music_player.py / player.py。
 *
 *   坑 2 —— 只看「有没有生成文件」：临时目录生成了又删掉 vs 从没生成，看着一样；
 *           真正该看的是**真实文件的内容有没有变**（md5）。
 *           曾经靠「save/tmp 有几项」判断，漏过一次 config.json 被改写。
 *
 * 用法：
 *   node tools/check-pollution.js snap     # 跑测试前：拍基线
 *   node tools/check-pollution.js check    # 跑测试后：比对（退出码 0=干净 / 1=有污染）
 *
 * 基线放在系统临时目录，不落在项目里（否则自己就成了残留）。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SAVE = path.join(ROOT, 'save');
const MUSIC = path.join(SAVE, 'music');
const BASELINE = path.join(os.tmpdir(), 'dm-pollution-baseline.json');

// 真实数据里「绝不该被测试改动」的文件。config.json 是头号目标：
// 2026-11-24 它被写过一次却查不出是谁，就是因为没有基线可比。
// （save/ 里其它文件：port.txt 每次起服务必变、events.log 是追加日志、tmp/ 是临时区，
//   都不适合做判据。音源脚本目录只看数量，防被测试拷进/删掉。）
const WATCHED = [
  path.join(SAVE, 'config.json'),
  path.join(SAVE, 'music-library.json'),
];
const WATCHED_DIRS = [
  { name: '音源脚本', dir: path.join(SAVE, 'music-sources') },
];

function md5(p) {
  try { return crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex'); }
  catch (e) { return null; }
}

function countDir(d) {
  try { return fs.readdirSync(d).length; } catch (e) { return -1; }
}

// ★精确判残留★：只认命令行里带播放器脚本名的进程。
// 按进程名判会误伤 ComfyUI / 其它任何 python 项目。
function listPlayerPids() {
  try {
    const out = execSync(
      'powershell -NoProfile -NonInteractive -Command ' +
      '"Get-CimInstance Win32_Process -Filter \\"Name=\'python.exe\'\\" | ' +
      'Where-Object { $_.CommandLine -like \'*music_player.py*\' -or $_.CommandLine -like \'*player.py*\' } | ' +
      'Select-Object -ExpandProperty ProcessId"',
      { encoding: 'utf8', windowsHide: true, timeout: 15000 }
    );
    return out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  } catch (e) {
    return []; // 查不到不算污染，别把自检本身搞成红灯
  }
}

// 起服务的 node 进程（残留的服务会持续改写 config.json）
function listServerPids() {
  try {
    const out = execSync(
      'powershell -NoProfile -NonInteractive -Command ' +
      '"Get-CimInstance Win32_Process -Filter \\"Name=\'node.exe\'\\" | ' +
      'Where-Object { $_.CommandLine -like \'*server.js*\' } | ' +
      'Select-Object -ExpandProperty ProcessId"',
      { encoding: 'utf8', windowsHide: true, timeout: 15000 }
    );
    return out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  } catch (e) {
    return [];
  }
}

function snapshot() {
  const files = {};
  for (const p of WATCHED) files[path.basename(p)] = md5(p);
  const dirs = {};
  for (const d of WATCHED_DIRS) dirs[d.name] = countDir(d.dir);
  return {
    time: new Date().toLocaleString('zh-CN', { hour12: false }),
    files,
    dirs,
    tmpCount: countDir(path.join(SAVE, 'tmp')),
    musicCount: countDir(MUSIC),
    playerPids: listPlayerPids(),
    serverPids: listServerPids(),
  };
}

const mode = (process.argv[2] || 'check').toLowerCase();

if (mode === 'snap') {
  const s = snapshot();
  fs.writeFileSync(BASELINE, JSON.stringify(s, null, 2));
  console.log('基线已拍：' + BASELINE);
  console.log('  ' + s.time);
  for (const [k, v] of Object.entries(s.files)) console.log(`  ${k.padEnd(22)} ${v || '(不存在)'}`);
  for (const [k, v] of Object.entries(s.dirs)) console.log(`  ${k.padEnd(22)} ${v} 个`);
  console.log(`  save/tmp ${s.tmpCount} 项 · 歌库 ${s.musicCount} 个`);
  process.exit(0);
}

// ---- check ----
let base;
try { base = JSON.parse(fs.readFileSync(BASELINE, 'utf8')); }
catch (e) {
  console.log('❌ 没有基线，先跑：node tools/check-pollution.js snap');
  process.exit(1);
}

const now = snapshot();
let dirty = 0;
const bad = [], warn = [];

console.log('=== 测试污染自检 ===');
console.log(`基线 ${base.time}  →  现在 ${now.time}`);
console.log('');

console.log('-- 真实文件内容（md5）--');
for (const [name, m] of Object.entries(now.files)) {
  const b = base.files[name];
  if (b === m) {
    console.log(`  ✅ ${name.padEnd(22)} 未变`);
  } else {
    console.log(`  ❌ ${name.padEnd(22)} 被改写!\n       基线 ${b || '(无)'}\n       现在 ${m || '(无)'}`);
    bad.push(name + ' 被改写');
    dirty++;
  }
}

console.log('');
console.log('-- 临时目录 / 歌库 / 音源 --');
if (now.tmpCount === base.tmpCount) console.log(`  ✅ save/tmp  ${now.tmpCount} 项（与基线一致）`);
else { console.log(`  ⚠  save/tmp  ${base.tmpCount} → ${now.tmpCount} 项（测试没自清理）`); warn.push('save/tmp 有残留'); }
if (now.musicCount === base.musicCount) console.log(`  ✅ 歌库      ${now.musicCount} 个（与基线一致）`);
else { console.log(`  ❌ 歌库      ${base.musicCount} → ${now.musicCount} 个（真实歌库被改!）`); bad.push('歌库数量变了'); dirty++; }
for (const [name, n] of Object.entries(now.dirs)) {
  const b = base.dirs[name];
  if (b === n) console.log(`  ✅ ${name.padEnd(8)} ${n} 个（与基线一致）`);
  else { console.log(`  ❌ ${name.padEnd(8)} ${b} → ${n} 个（真实音源目录被改!）`); bad.push(name + '数量变了'); dirty++; }
}

console.log('');
console.log('-- 残留进程 --');
const newPlayers = now.playerPids.filter(p => !base.playerPids.includes(p));
const newServers = now.serverPids.filter(p => !base.serverPids.includes(p));
if (!newPlayers.length) console.log(`  ✅ 播放器    无新增残留（当前 ${now.playerPids.length} 个，与基线同）`);
else { console.log(`  ❌ 播放器    新增残留 PID: ${newPlayers.join(', ')}`); bad.push('播放器进程残留'); dirty++; }
if (!newServers.length) console.log(`  ✅ 服务      无新增残留（当前 ${now.serverPids.length} 个）`);
else { console.log(`  ❌ 服务      新增残留 PID: ${newServers.join(', ')}（会继续改写 config.json）`); bad.push('server.js 残留'); dirty++; }
// 提示但不算污染：ComfyUI 之类无关 python 不该再被误报
const allPy = (() => {
  try {
    return execSync('powershell -NoProfile -NonInteractive -Command "(Get-Process python -ErrorAction SilentlyContinue).Count"',
      { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim();
  } catch (e) { return '?'; }
})();
if (allPy !== '0' && allPy !== '?') {
  console.log(`  ·  另有机上 python 进程 ${allPy} 个（含 ComfyUI 等无关项目，按命令行判定已排除）`);
}

console.log('');
if (!dirty && !warn.length) {
  console.log('✅ 干净：真实数据未变、无残留进程、临时目录已自清理');
  process.exit(0);
}
console.log(dirty ? '❌ 有污染：' + bad.join(' / ') : '⚠ 有轻微残留：' + warn.join(' / '));
process.exit(dirty ? 1 : 0);
