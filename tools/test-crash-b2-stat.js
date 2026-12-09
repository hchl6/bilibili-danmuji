// B 组防崩溃回归测试 B2：歌库扫描的 TOCTOU 不再崩主进程（v5.6）。
// 手法：patch fs，精确造出「existsSync 通过、statSync 却抛」的窗口 —— 这就是文件在两步之间被删的真实时序。
// 双向对照：对照组直接裸调 statSync，确认 patch 真的会让它抛（否则探针测的是空气）。
const fs = require('fs');
const path = require('path');
const { MusicLibrary } = require('../lib/music-library.js');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(ROOT, 'save', 'tmp', '_probe-b2');
const STORE = path.join(TMP, 'lib-test.json');

let uncaught = [];
process.on('uncaughtException', e => {
  uncaught.push(e);
  console.log('    ! 捕获 uncaughtException:', e.code || e.name, e.message);
});

// 造 3 个真实音频文件（后缀合法即可，库不解析内容）
const files = ['歌A.mp3', '歌B.mp3', '歌C.mp3'].map(n => path.join(TMP, n));

const origStat = fs.statSync;
const origExists = fs.existsSync;
// 幻影路径：existsSync 说"存在"，但 statSync 抛 —— 模拟检查后被删
const GHOST_FILE = path.join(TMP, '幻影.mp3');
const GHOST_DIR = path.join(TMP, '幻影目录');
const GHOST_MID = files[1];   // 扫描到一半突然消失的那首

function installPatch() {
  fs.existsSync = p => {
    const s = String(p);
    if (s === GHOST_FILE || s === GHOST_DIR) return true;
    return origExists(p);
  };
  fs.statSync = p => {
    const s = String(p);
    if (s === GHOST_FILE || s === GHOST_DIR || s === GHOST_MID) {
      const e = new Error("ENOENT: no such file or directory, stat '" + s + "'");
      e.code = 'ENOENT';
      throw e;
    }
    return origStat(p);
  };
}
function restore() {
  fs.statSync = origStat;
  fs.existsSync = origExists;
}

async function main() {
  let pass = 0, fail = 0;
  const ok = (n, c, d) => { if (c) { pass++; console.log('  PASS  ' + n + (d ? '   ' + d : '')); } else { fail++; console.log('  FAIL  ' + n + (d ? '   ' + d : '')); } };

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  fs.mkdirSync(TMP, { recursive: true });
  const wav = fs.readFileSync(path.join(require('./_music-dir.js').MUSIC_DIR, fs.readdirSync(require('./_music-dir.js').MUSIC_DIR).filter(n => /\.(mp3|flac|wav|ogg)$/i.test(n))[0]));
  files.forEach(f => fs.writeFileSync(f, wav));

  const lib = new MusicLibrary(STORE);

  // ---------- 对照：确认 patch 真能让 statSync 抛 ----------
  installPatch();
  let rawThrew = null;
  try { fs.statSync(GHOST_FILE); } catch (e) { rawThrew = e; }
  ok('B2-0 对照：裸 statSync 确实会抛（证明 TOCTOU 窗口真实存在）', !!rawThrew && rawThrew.code === 'ENOENT', rawThrew && rawThrew.code);

  // ---------- B2-1：addFile 撞上"检查通过但文件没了" ----------
  uncaught = [];
  let r1 = null;
  try { r1 = lib.addFile(GHOST_FILE); } catch (e) { r1 = { threw: e }; }
  ok('B2-1 addFile 不再抛异常（返回 ok:false）', r1 && r1.ok === false && !r1.threw, r1 && (r1.reason || String(r1.threw)));
  ok('B2-1 addFile 没有冒出 uncaughtException', uncaught.length === 0, '捕获 ' + uncaught.length + ' 次');

  // ---------- B2-2：importFolder 撞上"目录检查通过但目录没了" ----------
  uncaught = [];
  let r2 = null;
  try { r2 = lib.importFolder(GHOST_DIR); } catch (e) { r2 = { threw: e }; }
  ok('B2-2 importFolder 目录消失不抛（返回 ok:false）', r2 && r2.ok === false && !r2.threw, r2 && (r2.reason || String(r2.threw)));
  ok('B2-2 importFolder 没有冒出 uncaughtException', uncaught.length === 0, '捕获 ' + uncaught.length + ' 次');

  // ---------- B2-3：扫描整目录，中途某一首消失 → 跳过它继续，不影响其余 ----------
  uncaught = [];
  let r3 = null;
  try { r3 = lib.importFolder(TMP); } catch (e) { r3 = { threw: e }; }
  ok('B2-3 扫描中文件消失不抛异常', r3 && !r3.threw, r3 && (r3.threw ? String(r3.threw) : 'added=' + r3.added + ' skipped=' + r3.skipped));
  ok('B2-3 消失的那首被跳过，其余正常入库', r3 && r3.added === 2 && r3.skipped === 1, r3 && ('added=' + r3.added + ' skipped=' + r3.skipped));
  ok('B2-3 没有冒出 uncaughtException', uncaught.length === 0, '捕获 ' + uncaught.length + ' 次');
  const got = lib.list().map(t => t.filename);
  ok('B2-3 入库的正是活下来的两首', got.length === 2 && got.includes('歌A.mp3') && got.includes('歌C.mp3'), got.join(','));

  restore();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  console.log('\n结果: PASS ' + pass + ' / FAIL ' + fail);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { restore(); console.error('探针自身异常:', e); process.exit(2); });
