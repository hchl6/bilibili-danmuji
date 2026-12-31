'use strict';
// 测试：在线歌曲缓存清理 cleanCache 的统计口径（离线，require lib/online-music.js 真模块）
// 守的行为：removed/kept/bytes/failed 必须与磁盘实际一致——文件被占用删不掉时绝不能虚报 removed。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { OnlineMusic } = require('../lib/online-music.js');

let PASS = 0, FAIL = 0;
const check = (c, n, d) => {
  if (c) { PASS++; console.log('  ok   ' + n + (d !== undefined ? '  [' + d + ']' : '')); }
  else { FAIL++; console.log('  FAIL ' + n + (d !== undefined ? '  [' + d + ']' : '')); }
};
function fakeAudio(size) { const b = Buffer.alloc(size); b.write('ID3', 0, 'latin1'); return b; }
const oldDate = new Date(Date.now() - 30 * 24 * 3600 * 1000);

function mkd() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-'));
  return dir;
}
function cleanup(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} }

// CL1：真实删除 —— 过期文件 + 半截文件删掉、新鲜文件保留，统计与磁盘一致
{
  const dir = mkd();
  const exp = path.join(dir, 'expired00000000.mp3'); fs.writeFileSync(exp, fakeAudio(600 * 1024)); fs.utimesSync(exp, oldDate, oldDate);
  const part = path.join(dir, 'abcdabcdabcdabcd.part'); fs.writeFileSync(part, Buffer.alloc(1024));
  const fresh = path.join(dir, 'fresh0000000000.mp3'); fs.writeFileSync(fresh, fakeAudio(300 * 1024));
  const om = new OnlineMusic({ cacheDir: dir, log: () => {} });
  const c = om.cleanCache();
  check(c.removed === 2 && c.failed === 0 && c.kept === 1 && c.bytes === 300 * 1024,
    'CL1 过期+半截删掉、新鲜保留，removed/kept/bytes 与磁盘一致', JSON.stringify(c));
  check(!fs.existsSync(exp) && !fs.existsSync(part) && fs.existsSync(fresh), 'CL1b 磁盘实际状态与统计相符');
  cleanup(dir);
}
// CL2：总量超限按最旧优先删
{
  const dir = mkd();
  const om = new OnlineMusic({ cacheDir: dir, maxCache: 400 * 1024, log: () => {} });
  const old1 = path.join(dir, 'a.mp3'); fs.writeFileSync(old1, fakeAudio(300 * 1024)); fs.utimesSync(old1, oldDate, oldDate);
  const old2 = path.join(dir, 'b.mp3'); fs.writeFileSync(old2, fakeAudio(300 * 1024)); fs.utimesSync(old2, oldDate, oldDate);
  const new1 = path.join(dir, 'c.mp3'); fs.writeFileSync(new1, fakeAudio(300 * 1024));
  const c = om.cleanCache();
  check(c.removed === 2 && c.kept === 1 && c.bytes === 300 * 1024 && !fs.existsSync(old1) && !fs.existsSync(old2) && fs.existsSync(new1),
    'CL2 超出 maxCache 按最旧删，统计与磁盘一致', JSON.stringify(c));
  cleanup(dir);
}
// CL3：注入「删不掉」—— 绝不虚报 removed，failed 计数，文件仍在
{
  const dir = mkd();
  const exp = path.join(dir, 'expired00000000.mp3'); fs.writeFileSync(exp, fakeAudio(600 * 1024)); fs.utimesSync(exp, oldDate, oldDate);
  const part = path.join(dir, 'abcdabcdabcdabcd.part'); fs.writeFileSync(part, Buffer.alloc(1024));
  const om = new OnlineMusic({ cacheDir: dir, unlink: () => false, log: () => {} });
  const c = om.cleanCache();
  check(c.removed === 0 && c.failed === 2, 'CL3 删不掉时 removed=0、failed=2（不虚报）', JSON.stringify(c));
  check(fs.existsSync(exp) && fs.existsSync(part), 'CL3b 删不掉的文件仍在磁盘');
  cleanup(dir);
}
// CL4：unlink 抛异常同样不计数
{
  const dir = mkd();
  const exp = path.join(dir, 'expired00000000.mp3'); fs.writeFileSync(exp, fakeAudio(600 * 1024)); fs.utimesSync(exp, oldDate, oldDate);
  const om = new OnlineMusic({ cacheDir: dir, unlink: () => { throw new Error('locked'); }, log: () => {} });
  const c = om.cleanCache();
  check(c.removed === 0 && c.failed >= 1 && fs.existsSync(exp), 'CL4 unlink 抛异常不计数、文件仍在', JSON.stringify(c));
  cleanup(dir);
}
// CL5：运行途中缓存目录被外部删掉 —— cleanCache 不崩、返回全 0，且不把它重新建出来
// 坑（2027-01-01 修正）：OnlineMusic 构造器会 mkdirSync(cacheDir)，旧写法把 cacheDir 直接指向一个
// 「不存在的路径」，结果构造器先把它建了出来 —— 实际测的是「空目录」假场景，readdirSync 抛错的
// 「目录真不存在」分支根本没被覆盖，而且每次跑完 Temp 里还留一个空的 omc-不存在-<ts> 目录。
// 正确姿势：先 new（目录被建出来）→ 再删目录 → 再调 cleanCache，才是真分支；删完自然也不留残留。
{
  const dir = mkd();
  const om = new OnlineMusic({ cacheDir: dir, log: () => {} });
  fs.rmSync(dir, { recursive: true, force: true });   // 模拟外部把缓存目录删了
  const c = om.cleanCache();
  check(c.removed === 0 && c.kept === 0 && c.bytes === 0 && !fs.existsSync(dir),
    'CL5 cacheDir 不存在优雅返回 0、不重建目录', JSON.stringify(c));
}

console.log('='.repeat(60));
console.log('通过 ' + PASS + ' / 失败 ' + FAIL);
process.exit(FAIL ? 1 : 0);
