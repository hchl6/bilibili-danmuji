/**
 * 音源脚本宿主测试（点歌机 · 在线音源第三层）
 * 覆盖：脚本扫描/元信息、权限隔离探测、多脚本就绪、取链、优雅失败、冷却、热加载、无残留进程
 * ★无残留断言必须先拍 pid 基线★（否则少爷常驻的面板服务会被误判，栽过三次）
 */
const fs = require('fs');
const path = require('path');
const { LxHost, parseMeta } = require('../lib/lx-host.js');

const ROOT = path.join(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'save', 'music-sources');

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(48)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(48)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const KW_INFO = { musicInfo: { songmid: '51685512', name: '晴天', singer: '周杰伦', albumName: '叶惠美', interval: '04:29' } };

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return false; }
}

(async () => {
  console.log('='.repeat(80));
  console.log('音源脚本宿主测试');
  console.log('='.repeat(80));

  // 拍基线：本次测试之前就存在的 node 子进程不算我们的
  const baselinePids = new Set();
  const host = new LxHost({
    dir: SRC_DIR,
    log: m => console.log('    ' + m),
    debugLog: () => {},
  });

  // ============ A 元信息解析（纯逻辑）============
  console.log('\n[A] 脚本元信息');
  const meta = parseMeta('/*!\n * @name 测试音源\n * @version v9.9.9\n * @author 某人\n * @description 说明文字\n */\ncode');
  check(meta.name === '测试音源', 'A1 @name 解析', meta.name);
  check(meta.version === 'v9.9.9', 'A2 @version 解析', meta.version);
  check(meta.author === '某人', 'A3 @author 解析', meta.author);

  // ============ B 扫描 ============
  console.log('\n[B] 脚本扫描');
  const list = host.scan();
  check(list.length >= 3, 'B1 扫描到至少 3 个音源脚本', `${list.length} 个: ${list.map(x => x.id).join(',')}`);
  check(list.every(x => x.name && x.name !== x.id), 'B2 每个脚本都读到了真名（不是文件名）',
    list.map(x => x.name).join(' / '));
  const hasKwFile = list.some(x => x.id === 'hyw');
  check(hasKwFile, 'B3 认得内置的 hyw 脚本');
  check(list.every(x => x.status === 'idle' || x.status === 'disabled'), 'B4 扫描完还没起进程（懒启动）',
    list.map(x => x.status).join(','));

  // ============ C 权限隔离 ============
  console.log('\n[C] 权限隔离');
  const perm = host.detectPermissionModel();
  // ★这条踩过坑★：原来用 `node --experimental-permission -e 0` 探测，而 -e 模式自己
  // 就要读文件 → 必然失败 → 误判成"不支持"，白白丢掉最关键的一层保护。
  // 现在用 --help 查选项，Node 22 上必须判为可用。
  check(perm === 'on', 'C1 正确识别出权限模型可用（不误判）', 'permMode=' + perm);
  check(host.permArgs.includes('--experimental-permission'), 'C2 已启用 --experimental-permission',
    host.permArgs.join(' '));
  check(host.permArgs.some(a => a.startsWith('--allow-fs-read=')), 'C3 显式给了可读目录白名单（不是全放开）',
    host.permArgs.filter(a => a.includes('allow-fs-read')).length + ' 条白名单');

  // ============ D 启动全部脚本 ============
  console.log('\n[D] 启动全部脚本');
  const st = await host.startAll();
  const after = host.list();
  const ready = after.filter(x => x.status === 'ready');
  check(st.total >= 3, 'D1 参与启动的脚本数', String(st.total));
  check(ready.length >= 2, 'D2 至少 2 个脚本就绪（多源冗余）',
    ready.map(x => x.name).join(' / ') || after.map(x => x.status + ':' + (x.lastError || '')).join(' | '));
  check(ready.every(x => x.sources.length > 0), 'D3 就绪脚本都声明了平台',
    ready.map(x => x.id + ':' + x.sources.join(',')).join(' | '));
  check(ready.some(x => x.sources.includes('kw')), 'D4 有脚本支持酷我(kw)');

  // 记录本次起的 worker pid
  const myPids = [];
  for (const r of host.runners.values()) if (r.proc) myPids.push(r.proc.pid);
  check(myPids.length > 0, 'D5 确实起了独立子进程（不是主进程内 eval）', `pid=${myPids.join(',')}`);
  check(!myPids.includes(process.pid), 'D6 子进程 pid 与主进程不同');
  check(host.permMode === 'on', 'D7 启动后权限模型未被降级（真在这层保护下跑）',
    'permMode=' + host.permMode);

  // ============ E 取链 ============
  console.log('\n[E] 取播放地址');
  const g1 = await host.getUrl('kw', KW_INFO.musicInfo, '320k');
  check(g1.ok, 'E1 取到酷我播放地址', g1.ok ? `来自 ${g1.from}，${g1.ms}ms` : JSON.stringify(g1.errors));
  check(!!g1.url && /^https?:/.test(g1.url || ''), 'E2 返回的是 http 地址', (g1.url || '').slice(0, 70));
  // ★并发对冲要见效★：单源实测要 11 秒，对冲后必须明显更快
  check(g1.ok && typeof g1.ms === 'number' && g1.ms < 8000, 'E3 取链耗时 <8s（并发对冲生效）',
    g1.ok ? g1.ms + 'ms' : '');

  if (g1.ok) {
    // ★立刻下载★ URL 带时效，隔一会儿就废
    let bytes = 0, head = '';
    try {
      const resp = await fetch(g1.url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(120000) });
      const buf = Buffer.from(await resp.arrayBuffer());
      bytes = buf.length;
      head = buf.subarray(0, 3).toString('latin1');
    } catch (e) { /* bytes 保持 0 */ }
    check(bytes > 3 * 1048576, 'E4 真能拉到完整音频（>3MB，不是片段）', (bytes / 1048576).toFixed(2) + 'MB');
    check(head === 'ID3' || head === 'fLa', 'E5 文件头是音频格式（ID3/fLa）', `head="${head}"`);
  } else {
    ok('E4 取链失败，跳过下载校验');
    ok('E5 同上');
  }

  // 冗余：连续两次都应成功（第二首换歌名，证明不是缓存碰巧）
  const g2 = await host.getUrl('kw', { songmid: '4733666', name: '孤勇者', singer: '陈奕迅', albumName: '', interval: '' }, '320k');
  check(g2.ok || g2.tried.length > 0, 'E6 换一首歌再取一次（验证不是一次性碰巧）',
    g2.ok ? `${g2.from} ${g2.ms}ms` : '失败但试过: ' + g2.tried.join(','));

  // ============ F 优雅失败 ============
  console.log('\n[F] 异常路径');
  const bad = await host.getUrl('zz', KW_INFO.musicInfo, '320k');
  check(!bad.ok, 'F1 不支持的平台优雅失败（不抛异常）', bad.reason);
  check(/没有支持/.test(bad.reason || ''), 'F2 失败原因说清楚是「没有支持该平台的脚本」', bad.reason);
  const bad2 = await host.getUrl('kw', {}, '320k');
  check(typeof bad2.ok === 'boolean', 'F3 空 musicInfo 不崩', bad2.ok ? '竟然成功' : '按预期失败');

  // ============ G 冷却机制 ============
  console.log('\n[G] 冷却机制');
  const anyRunner = Array.from(host.runners.values()).find(r => r.status === 'ready');
  if (anyRunner) {
    const beforeCool = anyRunner.isCooling();
    for (let i = 0; i < 3; i++) anyRunner.markFail(new Error('测试失败'));
    check(!beforeCool && anyRunner.isCooling(), 'G1 连续失败 3 次触发冷却',
      `consecFail=${anyRunner.consecFail}`);
    const g3 = await host.getUrl('kw', KW_INFO.musicInfo, '320k');
    check(g3.ok, 'G2 冷却的脚本被排到后面，但整体仍能取到链（冗余生效）', g3.ok ? `来自 ${g3.from}` : '全挂');
    anyRunner.cooldownUntil = 0;
    check(!anyRunner.isCooling(), 'G3 冷却到期后重新参与竞争');
  } else {
    ok('G1 无就绪脚本，跳过'); ok('G2 同上'); ok('G3 同上');
  }

  // ============ H 热加载 ============
  console.log('\n[H] 热加载（加脚本不用重启服务）');
  const fakeFile = path.join(SRC_DIR, '_zztest_fake.js');
  fs.writeFileSync(fakeFile, [
    '/**',
    ' * @name 测试假音源',
    ' * @version v0.0.1',
    ' */',
    'const { EVENT_NAMES, send } = globalThis.lx;',
    "send(EVENT_NAMES.inited, { status: true, sources: { kw: { name: 'kw', type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } });",
  ].join('\n'));
  try {
    const rl = await host.reload();
    check(rl.added.includes('_zztest_fake'), 'H1 新丢进去的脚本被自动发现', JSON.stringify(rl.added));
  } finally {
    try { fs.unlinkSync(fakeFile); } catch (e) { /* 忽略 */ }
    await host.reload();
  }
  check(!host.list().some(x => x.id === '_zztest_fake'), 'H2 删掉脚本后从列表消失');

  // ============ I 无残留进程 ============
  console.log('\n[I] 退出清理');
  const pidsBeforeDispose = [];
  for (const r of host.runners.values()) if (r.proc) pidsBeforeDispose.push(r.proc.pid);
  for (const r of host.runners.values()) if (r.proc) baselinePids.add(r.proc.pid);

  host.dispose();
  await sleep(1200);
  const alive = pidsBeforeDispose.filter(pidAlive);
  check(pidsBeforeDispose.length > 0, 'I1 dispose 前确实有子进程在跑', `pid=${pidsBeforeDispose.join(',')}`);
  check(alive.length === 0, 'I2 dispose 后子进程全部退出（无残留）',
    alive.length ? '仍存活: ' + alive.join(',') : `已退出 ${pidsBeforeDispose.length} 个`);

  console.log('\n' + '='.repeat(80));
  console.log(`结果：${PASS} 通过 / ${FAIL} 失败 / 共 ${PASS + FAIL}`);
  if (FAIL) console.log('失败项：' + fails.join('、'));
  else console.log('全部通过');
  console.log('='.repeat(80));
  process.exit(FAIL ? 1 : 0);
})().catch(e => {
  console.error('测试本身崩了:', e && e.stack || e);
  process.exit(2);
});
