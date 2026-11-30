/**
 * 本地歌库测试 · 真实音乐（点歌机 P1）
 * 真实曲目目录由 tools/_music-dir.js 统一解析（v5.1 起为 save/music）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MusicLibrary, parseName, normalize } = require('../lib/music-library.js');
// ★路径不再硬编码★ 统一走公共件，歌库搬家不会漏改（v5.1）
const { ROOT, MUSIC_DIR } = require('./_music-dir.js');
const TMP_STORE = path.join(ROOT, 'save', 'tmp', '_test-music-library.json');
// ★不许往真实歌库里写测试垃圾★ 真实歌库现在是 save/music（少爷的歌），
// 测试用的非法格式文件放临时目录，代码路径完全一样（addFile 只校验后缀+存在性）。
const TMP_JUNK = path.join(ROOT, 'save', 'tmp', '_test-music-library-junk');

let PASS = 0;
let FAIL = 0;
const fails = [];

function ok(name, detail) {
  PASS++;
  console.log(`  PASS  ${name.padEnd(44)} ${detail || ''}`);
}
function ng(name, detail) {
  FAIL++;
  fails.push(name);
  console.log(`  FAIL  ${name.padEnd(44)} ${detail || ''}`);
}
function check(cond, name, detail) {
  cond ? ok(name, detail) : ng(name, detail);
}

function clean() {
  try { if (fs.existsSync(TMP_STORE)) fs.unlinkSync(TMP_STORE); } catch (e) {}
}

(async () => {
  console.log('='.repeat(78));
  console.log('本地歌库测试 · 真实音乐');
  console.log('音乐目录:', MUSIC_DIR);
  console.log('='.repeat(78));
  clean();

  if (!fs.existsSync(MUSIC_DIR)) {
    console.log('!! 音乐目录不存在，退出');
    process.exit(1);
  }
  const audioFiles = fs.readdirSync(MUSIC_DIR).filter(n => /\.(mp3|flac|wav|ogg)$/i.test(n));
  console.log(`目录内音频文件: ${audioFiles.length} 个\n`);

  const lib = new MusicLibrary(TMP_STORE);

  // ============ A 导入 ============
  console.log('[A] 导入');
  const r1 = lib.importFolder(MUSIC_DIR);
  check(r1.ok && r1.added === audioFiles.length, 'A1 导入全部音频',
    `added=${r1.added} 期望=${audioFiles.length} 总计=${lib.tracks.length}`);

  const r2 = lib.importFolder(MUSIC_DIR);
  check(r2.added === 0 && r2.skipped === audioFiles.length, 'A2 重复导入全部跳过',
    `added=${r2.added} skipped=${r2.skipped}`);

  // 不支持的格式（放临时目录，别污染真实歌库）
  try { fs.mkdirSync(TMP_JUNK, { recursive: true }); } catch (e) {}
  const badFile = path.join(TMP_JUNK, '_test_unsupported.txt');
  fs.writeFileSync(badFile, 'x');
  const r3 = lib.addFile(badFile);
  check(!r3.ok && /不支持/.test(r3.reason || ''), 'A3 拒绝不支持的格式', r3.reason);
  try { fs.unlinkSync(badFile); } catch (e) {}
  try { fs.rmdirSync(TMP_JUNK); } catch (e) {}   // ← 只删文件会留个空目录在 save/tmp 里

  const r4 = lib.addFile(path.join(MUSIC_DIR, '不存在的歌.mp3'));
  check(!r4.ok, 'A4 拒绝不存在的文件', r4.reason);

  // ============ B 文件名解析 ============
  console.log('\n[B] 文件名解析');
  const p1 = parseName('D:\\x\\G.E.M.邓紫棋 - 光年之外.mp3');
  check(p1.artist === 'G.E.M.邓紫棋' && p1.title === 'G.E.M.邓紫棋 - 光年之外',
    'B1 歌手-歌名 拆分', `artist=${p1.artist} title=${p1.title}`);

  const p2 = parseName('D:\\x\\Michael Jackson - Billie Jean.flac');
  check(p2.artist === 'Michael Jackson', 'B2 带空格英文名', `artist=${p2.artist}`);

  const p3 = parseName('D:\\x\\王英姿 - 月亮船 (《快乐星球》电视剧片尾曲).flac');
  check(p3.title.includes('月亮船') && p3.artist === '王英姿',
    'B3 带括号后缀', `title=${p3.title}`);

  const p4 = parseName('D:\\x\\01. 稻香.mp3');
  check(!/^0/.test(p4.title), 'B4 去序号前缀', `title=${p4.title}`);

  // ============ C 搜索（真实数据）============
  console.log('\n[C] 搜索（21 首真实曲目）');

  const cases = [
    ['光年之外', '光年之外', 'C1 完整歌名精确命中'],
    ['唯一', '唯一', 'C2 短歌名精确命中'],
    ['邓紫棋', '邓紫棋', 'C3 按歌手搜索'],
    ['billie jean', 'Billie Jean', 'C4 英文小写搜索'],
    ['BILLIE JEAN', 'Billie Jean', 'C5 英文大写搜索'],
    ['光年', '光年之外', 'C6 部分匹配'],
    ['月亮船', '月亮船', 'C7 带括号歌名搜索'],
    ['循迹', '循迹', 'C8 中文歌名'],
    ['night dancer', 'NIGHT DANCER', 'C9 英文带空格'],
    ['周杰伦', null, 'C10 无结果返回空'],
  ];

  for (const [kw, expect, label] of cases) {
    const res = lib.search(kw, 8);
    if (expect === null) {
      check(res.length === 0, label, `搜索「${kw}」→ ${res.length} 条`);
    } else {
      const first = res[0];
      const hit = first && normalize(first.title).includes(normalize(expect));
      check(hit, label, `搜索「${kw}」→ 「${first ? first.title : '(空)'}」`);
    }
  }

  // 分词乱序
  const r5 = lib.search('邓紫棋 魔鬼', 8);
  check(r5.length > 0 && normalize(r5[0].title).includes('魔鬼'), 'C11 分词乱序搜索',
    `→ ${r5.length} 条，首位「${r5[0] ? r5[0].title : ''}」`);

  // 全角
  const r6 = lib.search('ＮＩＧＨＴ　ＤＡＮＣＥＲ', 8);
  check(r6.length > 0, 'C12 全角字符搜索', `→ ${r6.length} 条`);

  // 空关键词
  check(lib.search('', 8).length === 0 && lib.search('   ', 8).length === 0,
    'C13 空/空白关键词返回空');

  // limit
  const r7 = lib.search('的', 3);
  check(r7.length <= 3, 'C14 limit 生效', `limit=3 实际=${r7.length}`);

  // 搜索不存在的
  check(lib.search('zzzzzz', 8).length === 0, 'C15 乱码关键词返回空');

  // ============ D 持久化 ============
  console.log('\n[D] 持久化');
  const saved = lib.save();
  check(saved && fs.existsSync(TMP_STORE), 'D1 save 落盘');

  const lib2 = new MusicLibrary(TMP_STORE);
  check(lib2.tracks.length === audioFiles.length, 'D2 重新加载数量一致',
    `${lib2.tracks.length}/${audioFiles.length}`);

  const raw = JSON.parse(fs.readFileSync(TMP_STORE, 'utf8'));
  check(raw.version === 1 && Array.isArray(raw.tracks), 'D3 存储结构正确',
    `version=${raw.version}`);

  // 内存里的 get
  const anyId = lib2.tracks[0].id;
  check(lib2.get(anyId) !== null, 'D4 get(id) 可查');

  // 文件失效剔除：伪造一条指向不存在文件的记录
  raw.tracks.push({ id: 'fake', path: 'D:\\没有这个文件.mp3', title: '幽灵', artist: '', filename: '幽灵.mp3', ext: '.mp3', addedAt: Date.now() });
  fs.writeFileSync(TMP_STORE, JSON.stringify(raw, null, 2), 'utf8');
  const lib3 = new MusicLibrary(TMP_STORE);
  check(lib3.tracks.length === audioFiles.length, 'D5 加载时自动剔除失效文件',
    `${lib3.tracks.length}/${audioFiles.length}`);

  // ============ E 删除 ============
  console.log('\n[E] 增删');
  const before = lib3.tracks.length;
  const removed = lib3.remove(lib3.tracks[0].id);
  check(removed && lib3.tracks.length === before - 1, 'E1 remove 生效',
    `${before} → ${lib3.tracks.length}`);
  check(lib3.remove('不存在id') === false, 'E2 remove 不存在的 id 返回 false');

  // ============ 汇总 ============
  console.log('\n' + '='.repeat(78));
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
  if (fails.length) {
    console.log('\n失败项:');
    fails.forEach(f => console.log('  ✗', f));
  } else {
    console.log('全部通过');
  }
  console.log('='.repeat(78));

  // 展示导入后的曲目一览
  console.log('\n导入曲目一览:');
  lib2.tracks.slice(0, 25).forEach((t, i) => {
    console.log(`  ${String(i + 1).padStart(2)}. ${t.title}   [artist=${t.artist || '(空)'}]`);
  });

  clean();
  process.exit(FAIL ? 1 : 0);
})();
