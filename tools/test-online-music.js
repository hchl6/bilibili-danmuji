/**
 * 在线音乐编排层测试（点歌机 · 在线音源第四层）
 * 覆盖：音频嗅探、下载三道校验（假链接防护）、缓存命中、TTL/总量清理、真实端到端点一首歌
 * ★假链接用本地 HTTP 服务器模拟★（确定性、离线、不依赖善变的公益源）
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { OnlineMusic, sniffAudio, MIN_AUDIO_BYTES } = require('../lib/online-music.js');
const { LxHost } = require('../lib/lx-host.js');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(ROOT, 'save', 'tmp', '_test-online');
const CACHE = path.join(TMP, 'cache');
const SRC_DIR = path.join(ROOT, 'save', 'music-sources');

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(46)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(46)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);

function rimraf(p) {
  try { if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
}

// 造一段"听起来像音频"的假数据：ID3 头 + 指定大小
function fakeAudio(size) {
  const b = Buffer.alloc(size, 0);
  b.write('ID3', 0, 'latin1');
  b[3] = 3; b[4] = 0; b[5] = 0;
  return b;
}

(async () => {
  console.log('='.repeat(80));
  console.log('在线音乐编排层测试');
  console.log('='.repeat(80));
  rimraf(TMP);
  fs.mkdirSync(CACHE, { recursive: true });

  // ============ A 音频嗅探（纯逻辑）============
  console.log('\n[A] 音频文件头识别');
  check(sniffAudio(Buffer.from('ID3\x03\x00\x00xxxxxxx')).fmt === 'mp3', 'A1 认出 ID3(MP3)');
  check(sniffAudio(Buffer.from('fLaC\0\0\0\0xxxx')).fmt === 'flac', 'A2 认出 FLAC');
  check(sniffAudio(Buffer.from('OggS\0\0\0\0xxxx')).fmt === 'ogg', 'A3 认出 OGG');
  check(sniffAudio(Buffer.from('RIFF\0\0\0\0WAVE')).fmt === 'wav', 'A4 认出 WAV');
  check(sniffAudio(Buffer.from('\0\0\0\x20ftypM4A ')).fmt === 'm4a', 'A5 认出 M4A');
  check(sniffAudio(Buffer.from([0xFF, 0xFB, 0x90, 0x00, 1, 2, 3, 4, 5, 6, 7, 8])).fmt === 'mp3',
    'A6 认出裸 MP3 帧同步（没有 ID3 标签的老 MP3）');
  check(sniffAudio(Buffer.from('<html><body>blocked</body></html>')) === null, 'A7 HTML 判定为非音频');
  check(sniffAudio(Buffer.from('{"code":1,"msg":"no"}')) === null, 'A8 JSON 判定为非音频');
  check(sniffAudio(Buffer.alloc(5)) === null, 'A9 太短的数据判定为非音频');

  // ============ B 下载三道校验（本地假服务器）============
  console.log('\n[B] 下载校验（防假链接）');
  const srv = http.createServer((req, res) => {
    if (req.url === '/html') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });   // ★故意骗人★：声称是音频
      res.end('<html>防盗链打击音频</html>');
    } else if (req.url === '/tiny') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(fakeAudio(180 * 1024));                          // 180KB，像片段
    } else if (req.url === '/good') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(fakeAudio(600 * 1024));
    } else if (req.url === '/huge') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': String(200 * 1024 * 1024) });
      res.end(fakeAudio(1024));
    } else if (req.url === '/slowbig') {
      // ★模拟 B 站那种"连得上、不断线、就是慢"的节点★ 实测约 680KB/s：
      // 不触发连接超时、也不会跑到 90s 全程超时，只能靠"单位时间收多少字节"识别。
      const total = 8 * 1024 * 1024;
      const buf = fakeAudio(total);
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': String(total) });
      let off = 0;
      const CH = 64 * 1024;                     // 64KB / 120ms ≈ 533KB/s，跟实测慢节点同量级
      const timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) { clearInterval(timer); return; }
        res.write(buf.subarray(off, off + CH));
        off += CH;
        if (off >= total) { clearInterval(timer); res.end(); }
      }, 120);
      req.on('close', () => clearInterval(timer));
    } else if (req.url === '/fastbig') {
      const buf = fakeAudio(8 * 1024 * 1024);
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': String(buf.length) });
      res.end(buf);
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;

  const om = new OnlineMusic({ cacheDir: CACHE, log: () => {} });
  const meta = { name: '测试歌', singer: '测试歌手', source: 'kw', songmid: '1' };

  let e1 = null;
  try { await om.download(base + '/html', meta); } catch (e) { e1 = e.message; }
  check(!!e1 && /不是音频文件/.test(e1), 'B1 200 声称是音频但内容是 HTML → 拒收（假链接）', e1 || '竟然通过了');

  let e2 = null;
  try { await om.download(base + '/tiny', meta); } catch (e) { e2 = e.message; }
  check(!!e2 && /内容过小|片段/.test(e2), 'B2 只有 180KB 的"音频" → 拒收（片段）', e2 || '竟然通过了');

  let hugeErr = null;
  try { await om.download(base + '/huge', meta); } catch (e) { hugeErr = e.message; }
  check(!!hugeErr && /过大/.test(hugeErr), 'B3 声称 200MB 的文件 → 提前拒收（不下载）', hugeErr || '竟然通过了');

  let dl = null;
  try { dl = await om.download(base + '/good', meta); } catch (e) { dl = { error: e.message }; }
  check(dl && !dl.error && dl.bytes >= MIN_AUDIO_BYTES, 'B4 合格音频（600KB 真 ID3）→ 收下',
    dl && !dl.error ? `${(dl.bytes / 1024).toFixed(0)}KB ${dl.fmt}` : (dl && dl.error));
  check(dl && !dl.error && fs.existsSync(dl.file), 'B5 落盘到缓存目录');
  check(!fs.readdirSync(CACHE).some(n => n.endsWith('.part')), 'B6 没有残留 .part 半截文件');

  // ★慢节点自动切备用（v5.4.x）★
  // 场景：主地址是那种"连得上、不断线、就是 500KB/s"的 CDN 节点，备用地址正常。
  // 期望：2 秒内发现太慢 → 掐掉换备用 → 拿到完整文件，总耗时远小于硬等（这里硬等要 15 秒）。
  const metaSlow = { name: '慢歌', singer: '测试歌手', source: 'kw', songmid: '7' };
  const tSlow = Date.now();
  let dlSlow = null, slowErr = null;
  try { dlSlow = await om.download(base + '/slowbig', metaSlow, null, [base + '/fastbig']); }
  catch (e) { slowErr = e.message; }
  const slowMs = Date.now() - tSlow;
  check(!!dlSlow && !slowErr && dlSlow.bytes === 8 * 1024 * 1024,
    'B7 主节点太慢 → 自动切备用并拿到完整 8MB', slowErr || (dlSlow.bytes / 1048576).toFixed(1) + 'MB');
  check(slowMs < 6000, 'B8 切换后没白等（硬等慢节点要 15s）', slowMs + 'ms');
  check(!fs.readdirSync(CACHE).some(n => n.endsWith('.part')), 'B9 慢节点被掐掉后不留 .part 残留');

  // ============ C 缓存命中 ============
  console.log('\n[C] 缓存');
  const hit = om.findCache(meta);
  check(!!hit && fs.existsSync(hit), 'C1 同一首歌能命中缓存', hit ? path.basename(hit) : '未命中');
  const meta2 = { name: '测试歌', singer: '别的歌手', source: 'kg', songmid: '2' };
  check(om.findCache(meta2) === null, 'C2 不同歌手不误命中（缓存键含歌手）');
  // ★缓存键语义已改（v5.4.x）★
  // 旧语义：key 只取「歌名|歌手」，同歌换源就复用一份，图省空间。
  // 但 B 站这边「歌名/歌手」是视频标题里扒出来的，同一首歌的**两个不同视频**会撞成
  // 同一个 key → 点过 A 版（比如翻唱/AAC 版），后来加了优先 UP，再点这首歌时
  // findCache 直接命中旧文件，**连搜索和取流都不做**，优先 UP 等于白设。
  // 现在 key 里带上源内唯一 ID（bvid/songmid/hash），各存各的；
  // 空间代价交给 maxCache 总量上限 + TTL + 6 小时定时清理，不靠"撞车"省。
  const meta3 = { name: '测试歌', singer: '测试歌手', source: 'kw', songmid: '999' };
  check(om.findCache(meta3) === null, 'C3 同歌换版本（songmid 变了）不共用缓存，防错拿旧版');
  const metaSame = { name: '测试歌', singer: '测试歌手', source: 'kw', songmid: '1' };
  check(om.findCache(metaSame) === hit, 'C4 同源同 ID 仍正常命中缓存');
  const mb1 = { name: '测试歌', singer: '测试歌手', source: 'bili', bvid: 'BV1aa' };
  const mb2 = { name: '测试歌', singer: '测试歌手', source: 'bili', bvid: 'BV2bb' };
  check(om.findCache(mb1) === null && om.findCache(mb2) === null, 'C5 B站同歌不同视频（bvid 不同）互不串缓存');

  // ============ D 清理策略 ============
  console.log('\n[D] 缓存清理');
  // 造一个过期文件
  const oldFile = path.join(CACHE, 'deadbeefdeadbeef.mp3');
  fs.writeFileSync(oldFile, fakeAudio(600 * 1024));
  const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  fs.utimesSync(oldFile, old, old);
  // 造一个半截文件
  const partFile = path.join(CACHE, 'abcdabcdabcdabcd.part');
  fs.writeFileSync(partFile, Buffer.alloc(1024));

  const before = om.stats();
  const cl = om.cleanCache();
  check(!fs.existsSync(oldFile), 'D1 超过 TTL(7天) 的缓存被清掉', '删了 ' + cl.removed + ' 个');
  check(!fs.existsSync(partFile), 'D2 .part 半截文件一律清掉');
  check(fs.existsSync(dl.file), 'D3 新鲜缓存保留');
  check(cl.kept >= 1 && cl.removed >= 2, 'D4 清理统计正确', `删 ${cl.removed} 留 ${cl.kept} 共 ${(cl.bytes / 1024).toFixed(0)}KB`);

  const om2 = new OnlineMusic({ cacheDir: CACHE, log: () => {}, maxCache: 700 * 1024 });
  fs.writeFileSync(path.join(CACHE, 'newer.mp3'), fakeAudio(600 * 1024));
  const cl2 = om2.cleanCache();
  check(cl2.bytes <= 700 * 1024, 'D5 超出总量上限时按最旧优先删', `剩余 ${(cl2.bytes / 1024).toFixed(0)}KB`);
  check(cl2.kept >= 1, 'D6 不会把缓存删空（保留最新的）', 'kept=' + cl2.kept);
  check(before.files >= 1, 'D7 stats 能统计文件数', JSON.stringify(before));
  srv.close();
  rimraf(TMP);

  // ============ E 真实端到端 ============
  console.log('\n[E] 真实端到端点一首歌');
  const host = new LxHost({ dir: SRC_DIR, log: () => {}, debugLog: () => {} });
  const cache2 = path.join(ROOT, 'save', 'tmp', '_test-online2', 'cache');
  const om3 = new OnlineMusic({ host, cacheDir: cache2, log: m => console.log('    ' + m) });
  const st = await host.startAll();
  check(st.ready >= 1, 'E1 音源宿主有可用脚本', `${st.ready}/${st.total}`);

  const r1 = await om3.resolveSong('晴天 周杰伦', { limit: 5, log: m => console.log('    ' + m) });
  check(r1.ok, 'E2 点「晴天 周杰伦」成功拿到本地文件',
    r1.ok ? `${path.basename(r1.file)} 来自 ${r1.from} 总耗时 ${r1.totalMs}ms` : r1.reason + ' ' + JSON.stringify(r1.attempts || []));
  if (r1.ok) {
    const sz = fs.statSync(r1.file).size;
    // ★阈值别定太死★ 原来写 >3MB，实测偶发假失败：酷我偶尔给 ~90kbps 的完整版（2.94MB），
    // 歌是完整的、能正常播，但被断言打成"不是完整音频"。
    // 这条断言的**本意**是区分"完整歌"和"片段 / 0.18MB 防盗链打击音频"，
    // 1.5MB 已经完全够用（模块自己的 MIN_AUDIO_BYTES 就是 500KB），
    // 定 3MB 只是在给上游码率波动挖坑。
    check(sz > 1.5 * 1048576, 'E3 下载的是完整音频（>1.5MB，非片段）', (sz / 1048576).toFixed(2) + 'MB');
    check(/\.(mp3|flac|ogg|wav|m4a)$/.test(r1.file), 'E4 扩展名按真实格式（不是硬编码 .mp3）', path.extname(r1.file));
    check(r1.cached === false, 'E5 首次是联网取到的（cached=false）');
    // ★用「同一条曲目」验证缓存，别用「同一关键词」★
    // 踩过：原来第二次拿 '晴天 周杰伦' 又搜一遍，结果搜出来的**首选版本变了**
    // （洛雪那边 4.12MB 的 320k 和 10.8MB 的版本会交替排在第一位），key 不同 →
    // 自然不命中 → E6/E7/E8 集体假失败。缓存本来就是**按曲目（含源内 ID）**存的，
    // 关键词只是找曲目的手段，用关键词验证等于在测上游搜索的稳定性。
    // 这里直接用 E2 拿到的那条 meta 回点，语义才对应"观众点同一首"。
    const t0 = Date.now();
    const r2 = await om3.resolveOne(r1.meta, { quality: '320k' });
    const ms2 = Date.now() - t0;
    check(r2.ok && r2.cached === true, 'E6 同一首歌再点一次直接命中缓存', r2.ok ? `cached=${r2.cached}` : r2.reason);
    // 命中缓存就该**一次网络请求都不发**：没有取链、没有下载。
    // 别用墙钟卡死：墙钟里有上游搜索/取链的随机波动（洛雪公益站抽风过 25s）。
    const noDownload = r2.ok && !r2.bytes && r2.linkMs == null && r2.dlMs == null;
    check(noDownload, 'E7 命中缓存时没有取链/下载',
      r2.ok ? `linkMs=${r2.linkMs} dlMs=${r2.dlMs} bytes=${r2.bytes}` : '');
    check(ms2 < 3000, 'E7b 命中缓存是本地操作（<3s）', ms2 + 'ms');
    check(r2.ok && r2.file === r1.file, 'E8 缓存返回同一个文件');
  } else {
    ['E3', 'E4', 'E5', 'E6', 'E7', 'E7b', 'E8'].forEach(n => ng(n + ' 依赖 E2 成功，跳过'));
  }

  const r3 = await om3.resolveSong('zzzqzxqzx不存在的歌1234567890', { limit: 3, log: () => {} });
  check(!r3.ok, 'E9 搜不到的歌返回失败而不是抛异常', r3.reason);

  host.dispose();
  rimraf(path.join(ROOT, 'save', 'tmp', '_test-online2'));

  // ============ F 点歌索引（关键词 → 上次选中的曲目）============
  // 为什么需要它：缓存只省"下载"，因为算 key 之前必须先搜出 bvid/songmid；
  // 搜索本身 400ms 起，上游抖动时实测 25 秒。观众反复点同一首歌是常态。
  console.log('\n[F] 点歌索引');
  const IDX_DIR = path.join(ROOT, 'save', 'tmp', '_test-index');
  rimraf(IDX_DIR);
  const idxCache = path.join(IDX_DIR, 'cache');
  fs.mkdirSync(idxCache, { recursive: true });
  const idxFile = path.join(idxCache, '.keyword-index.json');
  const omI = new OnlineMusic({ cacheDir: idxCache, log: () => {} });

  const mBili = { name: '测试歌', singer: '测试歌手', source: 'bili', bvid: 'BV1aa', songmid: '' };
  check(omI.memoGet('测试歌 测试歌手') === null, 'F1 没记过就查不到');
  omI.memoSet('测试歌 测试歌手', mBili);
  const gotM = omI.memoGet('测试歌 测试歌手');
  check(!!gotM && gotM.bvid === 'BV1aa', 'F2 记完能查到，且是完整曲目（含 bvid）');
  check(omI.memoGet('测试歌 测试歌手', { source: 'bili' }) !== null, 'F3 按源过滤：bili 命中');
  // 这条是关键：面板/弹幕的 B 站分支只认 source==='bili'。
  // 万一索引里存的是洛雪那条（kg/kw），拿去 B 站分支白试一次还得回退，等于没加速。
  check(omI.memoGet('测试歌 测试歌手', { source: 'kw' }) === null, 'F4 按源过滤：换成 kw 不命中');
  check(omI.memoGet('完全不同的歌') === null, 'F5 不同关键词不串');

  const omI2 = new OnlineMusic({ cacheDir: idxCache, log: () => {} });
  check(!!omI2.memoGet('测试歌 测试歌手'), 'F6 换实例（相当于重启服务）索引还在');
  check(!!omI2.memoGet('  测试歌   测试歌手 '), 'F7 空格差异不影响命中（归一化）');

  // 索引文件就躺在缓存目录里，清理缓存时绝不能把它当音频删掉
  omI2.cleanCache();
  check(fs.existsSync(idxFile), 'F8 清理缓存不会误删索引文件');

  // 过期自动作废：写一条 13 小时前的进去（TTL 是 12 小时）
  fs.writeFileSync(idxFile, JSON.stringify({
    '老歌': { at: Date.now() - 13 * 3600 * 1000, meta: { name: '老歌', singer: '', source: 'bili', bvid: 'BVold' } },
  }));
  const omI3 = new OnlineMusic({ cacheDir: idxCache, log: () => {} });
  check(omI3.memoGet('老歌') === null, 'F9 超过 12 小时的条目自动作废（等更好的版本）');

  // 优先 UP 名单一改必须能一键清空，否则会一直复用旧版本
  omI.memoClear();
  check(omI.memoGet('测试歌 测试歌手') === null, 'F10 memoClear 清空（改优先UP时调用）');

  // 上限：不能无限长
  for (let i = 0; i < 210; i++) omI.memoSet('k' + i, { name: 'n' + i, source: 'bili', bvid: 'BV' + i });
  const idxObj = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
  check(Object.keys(idxObj).length <= 200, 'F11 索引有上限，不会无限长', Object.keys(idxObj).length + ' 条');
  check(!!omI.memoGet('k209') && omI.memoGet('k0') === null, 'F12 超上限时丢最旧的、保最新的');

  // ★最硬的一条：索引给的曲目 + 缓存文件还在 → 直接命中，一次网络都不发★
  // 把 bili 的 search / getUrl 都换成会抛异常的桩，只要碰了网络就会炸出来。
  const fcache = path.join(IDX_DIR, 'cache2');
  fs.mkdirSync(fcache, { recursive: true });
  const omStub = new OnlineMusic({
    bili: { search: () => { throw new Error('不该搜索'); }, getUrl: () => { throw new Error('不该取流'); } },
    cacheDir: fcache,
    log: () => {},
  });
  const tMeta = { name: '索引歌', singer: '测试歌手', source: 'bili', bvid: 'BVidx' };
  fs.writeFileSync(path.join(fcache, omStub.cacheKey(tMeta) + '.m4a'), fakeAudio(600 * 1024));
  let rs = null, rsErr = null;
  try { rs = await omStub.resolveOne(tMeta, { quality: '320k' }); } catch (e) { rsErr = e.message; }
  check(!!rs && rs.ok && rs.cached === true, 'F13 索引曲目 + 缓存存在 → 直接命中，不碰搜索/取流', rsErr || 'ok');

  rimraf(IDX_DIR);

  console.log('\n' + '='.repeat(80));
  console.log(`结果：${PASS} 通过 / ${FAIL} 失败 / 共 ${PASS + FAIL}`);
  if (FAIL) console.log('失败项：' + fails.join('、'));
  else console.log('全部通过');
  console.log('='.repeat(80));
  process.exit(FAIL ? 1 : 0);
})().catch(e => {
  console.error('测试本身崩了:', (e && e.stack) || e);
  process.exit(2);
});
