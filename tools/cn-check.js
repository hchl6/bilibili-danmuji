// ============================================================
//  弹幕姬 · 中文路径 / 编码自检工具（v3.9 新增）
//  目的：朋友机器出问题时，双击「中文自检.bat」→ 生成 report 文件 → 发回作者
//        一次性看清是「路径含中文」「系统代码页是 cp936」「Python 编码被 locale 接管」
//        还是「Cookie 失效/没开播」导致的「捕捉不到弹幕 / 没声音」。
//  依赖：只用 Node 内置模块 + 项目自带 runtime，不联网（除了最后一个 B站连通性测试）
// ============================================================
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '中文自检报告.txt');
const lines = [];

function say(s) {
  const t = String(s);
  lines.push(t);
  try { process.stdout.write(t + '\n'); } catch (e) { /* 控制台编码异常时忽略 */ }
}
function head(title) {
  say('');
  say('──────────────────────────────────────────────');
  say('■ ' + title);
  say('──────────────────────────────────────────────');
}
function ok(cond, good, bad) { say((cond ? '  [OK]   ' : '  [!!]   ') + (cond ? good : bad)); return cond; }

function pyEnv() {
  return Object.assign({}, process.env, {
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONLEGACYWINDOWSFSENCODING: '0',
  });
}

function findPython() {
  const bundled = path.join(ROOT, 'runtime', 'python', 'python.exe');
  if (fs.existsSync(bundled)) return bundled;
  if (process.env.DM_PYTHON) return process.env.DM_PYTHON;
  return 'python';
}

// 判定一个字符串是否「非纯 ASCII」（中文路径的判据）
function hasNonAscii(s) { return /[^\x00-\x7F]/.test(String(s)); }

async function main() {
  say('弹幕姬 中文路径 / 编码自检报告');
  say('生成时间: ' + new Date().toLocaleString('zh-CN', { hour12: false }));
  say('工具版本: v3.9');

  // ── 1. 路径本身 ──────────────────────────────────────────
  head('1. 项目路径');
  say('  项目目录: ' + ROOT);
  // 这里是纯信息项，不计入「问题」统计（中文路径本身完全合法，只是需要下游各处都做好编码）
  if (hasNonAscii(ROOT)) {
    say('  [信息] 路径含中文 —— 属于 v3.9 重点加固的场景，请看下面各节是否全部 OK。');
  } else {
    say('  [信息] 路径为纯英文。');
  }
  if (/\s/.test(ROOT)) {
    say('  [信息] 路径含空格 —— 命令行拼接场景需特别注意（v3.9 已改为相对路径规避）。');
  }

  // ── 2. 系统与运行时 ──────────────────────────────────────
  head('2. 系统与运行时');
  say('  操作系统 : ' + process.platform + ' ' + process.arch + ' (' + os.release() + ')');
  say('  Node     : ' + process.version + '  (' + process.execPath + ')');
  let acp = '';
  try {
    const r = spawnSync('cmd', ['/c', 'chcp'], { windowsHide: true, timeout: 3000 });
    // chcp 的中文提示（"活动代码页: 936"）本身是 GBK 字节，直接 latin1/utf8 解会乱码，
    // 这里用 GBK 解码后只取末尾数字，避免输出成 `»î¶¯´úÂëÒ³: 936`
    let txt = '';
    try { txt = new TextDecoder('gbk').decode(r.stdout || Buffer.alloc(0)); }
    catch (e) { txt = (r.stdout || Buffer.alloc(0)).toString('latin1'); }
    const m = txt.match(/(\d{3,5})\s*$/);
    acp = m ? m[1] : txt.trim();
  } catch (e) { /* 忽略 */ }
  const acpNum = parseInt(acp, 10);
  say('  控制台代码页: ' + (acp || '(读取失败)') + (acpNum ? ' (' + (acpNum === 936 ? 'GBK' : acpNum === 65001 ? 'UTF-8' : acpNum === 437 ? 'OEM-US' : '本地代码页') + ')' : ''));
  const isUtf8Acp = acpNum === 65001;
  say('  → ' + (isUtf8Acp
    ? '控制台是 UTF-8。注意：这类机器上 GBK 相关的老问题【不会】复现，本地测不出朋友机器的毛病。'
    : '控制台是本地代码页（中文系统通常是 936/GBK）—— 编码类 bug 的高发环境。'));
  say('  （真正决定 Python 行为的是第 3 节的「默认首选编码」，那项是 utf-8 就没问题）');

  // ── 3. Python 与编码 ────────────────────────────────────
  head('3. Python 运行时与编码');
  const PY = findPython();
  say('  Python 路径: ' + PY);
  ok(fs.existsSync(PY), '解释器存在', '解释器不存在！合成与播放都会失效');
  if (fs.existsSync(PY) || PY === 'python') {
    const probe = [
      'import sys, locale, json',
      'sys.stdout.reconfigure(encoding="utf-8", errors="replace")',
      'print(json.dumps({',
      '  "ver": sys.version.split()[0],',
      '  "preferred": locale.getpreferredencoding(False),',
      '  "stdin": getattr(sys.stdin,"encoding",None),',
      '  "stdout": getattr(sys.stdout,"encoding",None),',
      '  "stderr": getattr(sys.stderr,"encoding",None),',
      '  "filesystem": sys.getfilesystemencoding(),',
      '  "utf8mode": sys.flags.utf8_mode,',
      '}, ensure_ascii=False))',
    ].join('\n');
    const r = spawnSync(PY, ['-c', probe], { windowsHide: true, env: pyEnv(), timeout: 10000 });
    const raw = r.stdout ? r.stdout.toString('utf8').trim() : '';
    if (r.status === 0 && raw) {
      try {
        const j = JSON.parse(raw);
        say('  Python 版本      : ' + j.ver);
        say('  UTF-8 模式       : ' + j.utf8mode + (j.utf8mode ? '  (已开启，推荐)' : '  (未开启)'));
        say('  默认首选编码     : ' + j.preferred);
        say('  stdin 编码       : ' + j.stdin);
        say('  stdout 编码      : ' + j.stdout);
        say('  stderr 编码      : ' + j.stderr);
        say('  文件系统编码     : ' + j.filesystem);
        ok(String(j.preferred).toLowerCase() === 'utf-8',
          '默认编码为 UTF-8，中文读写安全',
          '默认编码为 ' + j.preferred + ' —— 本项目已在启动子进程时强制 PYTHONUTF8=1 规避（v3.9）');
      } catch (e) { say('  探测输出解析失败: ' + raw.slice(0, 200)); }
    } else {
      say('  [!!] Python 探测失败 status=' + r.status);
      if (r.stderr) say('       stderr: ' + r.stderr.toString('utf8').slice(0, 400));
    }

    // 依赖自检（合成必需）
    const dep = spawnSync(PY, ['-c', 'import edge_tts, soundfile; print("DEPS_OK")'],
      { windowsHide: true, env: pyEnv(), timeout: 20000 });
    const depOut = dep.stdout ? dep.stdout.toString('utf8') : '';
    ok(/DEPS_OK/.test(depOut), '合成依赖 edge_tts + soundfile 齐全',
      '合成依赖缺失（edge_tts / soundfile）—— 晓晓合成会失败，只能走 SAPI 兜底');
    if (dep.stderr && !/DEPS_OK/.test(depOut)) say('       ' + dep.stderr.toString('utf8').slice(0, 400));

    // 播放依赖
    const dep2 = spawnSync(PY, ['-c', 'import miniaudio; print("MINI_OK", miniaudio.__version__)'],
      { windowsHide: true, env: pyEnv(), timeout: 20000 });
    const dep2Out = dep2.stdout ? dep2.stdout.toString('utf8').trim() : '';
    ok(/MINI_OK/.test(dep2Out), '播放库 miniaudio 可用 (' + dep2Out.replace('MINI_OK ', '') + ')',
      '播放库 miniaudio 缺失 —— 会退回 winsound（可能静默无声）');
  }

  // ── 4. 中文文件名读写 ───────────────────────────────────
  head('4. 中文文件名读写（文件系统层）');
  const tmpDir = path.join(ROOT, 'save', '自检_中文目录_' + Date.now());
  const tmpFile = path.join(tmpDir, '中文文件_测试.txt');
  const content = '弹幕姬中文读写测试 ✅ emoji 😀 全角符号（）';
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(tmpFile, content, 'utf8');
    const back = fs.readFileSync(tmpFile, 'utf8');
    ok(back === content, '中文目录 + 中文文件名 写入/读取一致', '读回内容与写入不一致！');
  } catch (e) {
    ok(false, '', '中文路径读写失败: ' + e.message);
  }

  // ── 5. player.py stdin 中文路径回环（最关键的一项）──────
  head('5. player.py stdin 中文路径传递（播放链核心）');
  say('  说明：这里故意发送一个【不存在的】中文路径给播放进程。');
  say('        如果它回显的路径与发送的一致 → stdin 编码正常；');
  say('        如果变成 `寮瑰箷濮` 这类乱码 → stdin 被系统 locale 接管，中文路径的任务会被静默丢弃（=没声音）。');
  const playerPy = path.join(ROOT, 'player.py');
  if (!fs.existsSync(playerPy)) {
    ok(false, '', 'player.py 不存在');
  } else {
    const fakePath = path.join(tmpDir, '这个文件不存在_探针.wav');
    const p = spawn(PY, ['-u', playerPy], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: pyEnv() });
    let errBuf = '';
    p.stderr.on('data', d => errBuf += d.toString('utf8'));
    p.on('error', () => { });
    try { p.stdin.write(fakePath + '\n'); } catch (e) { /* 忽略 */ }
    await new Promise(res => setTimeout(res, 2500));
    try { p.stdin.write('__PURGE__\n'); } catch (e) { /* 忽略 */ }
    await new Promise(res => setTimeout(res, 300));
    try { p.kill(); } catch (e) { /* 忽略 */ }

    const whole = errBuf;
    say('  ---- player.py 回显 ----');
    whole.split(/\r?\n/).filter(Boolean).slice(0, 12).forEach(l => say('    ' + l));
    say('  ------------------------');
    const gotRight = whole.includes('这个文件不存在_探针');
    if (gotRight) {
      ok(true, '中文路径完整无损送达播放进程（stdin 编码正常）', '');
    } else if (/[\ufffd]|寮瑰|鐜|锟斤拷/.test(whole)) {
      ok(false, '', '中文路径在传递途中断裂（出现乱码）—— 这就是「没声音」的根因');
    } else if (/miniaudio .* ready/.test(whole)) {
      ok(false, '', '播放进程起来了，但没收到那条中文路径（可能被忽略或走了异常分支，见上方回显）');
    } else {
      ok(false, '', '播放进程没有任何输出 —— 可能启动失败，见上方回显');
    }
  }

  // ── 6. 关键文件 ────────────────────────────────────────
  head('6. 关键文件');
  const need = [
    ['server.js', '主服务'],
    ['player.py', '播放进程'],
    ['tts.py', '晓晓合成'],
    ['voices.json', '音色表'],
    ['public/index.html', '控制面板'],
    ['public/danmaku.html', '弹幕小窗'],
    ['node_modules/ws', 'WebSocket 依赖'],
    ['runtime/node/node.exe', '绿色 Node'],
    ['runtime/python/python.exe', '绿色 Python'],
    ['overlay/main.js', '透明窗壳'],
    ['runtime/electron/electron.exe', 'Electron 运行时'],
  ];
  need.forEach(([rel, desc]) => {
    ok(fs.existsSync(path.join(ROOT, rel)), desc + ' (' + rel + ')', '缺失：' + desc + ' (' + rel + ')');
  });

  // ── 7. 端口 ────────────────────────────────────────────
  head('7. 端口与服务');
  let port = 3000;
  try {
    const pt = fs.readFileSync(path.join(ROOT, 'save', 'port.txt'), 'utf8').trim();
    if (/^\d+$/.test(pt)) port = parseInt(pt, 10);
  } catch (e) { /* 忽略 */ }
  say('  上次使用的端口: ' + port + (fs.existsSync(path.join(ROOT, 'save', 'port.txt')) ? ' (读自 save/port.txt)' : ' (默认值)'));
  const probePort = await new Promise(res => {
    const s = require('net').connect({ host: '127.0.0.1', port }, () => { s.destroy(); res(true); });
    s.on('error', () => res(false));
    s.setTimeout(1200, () => { s.destroy(); res(false); });
  });
  say('  端口 ' + port + ' 当前: ' + (probePort ? '有服务在监听（弹幕姬正在运行）' : '无服务监听'));

  // ── 8. 弹幕链路（B站 API 连通性）────────────────────────
  head('8. B站 弹幕链路连通性');
  try {
    const t0 = Date.now();
    const res = await fetch('https://api.live.bilibili.com/room/v1/Room/get_info?room_id=1', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0' },
      signal: AbortSignal.timeout(8000),
    });
    const j = await res.json();
    say('  HTTP ' + res.status + '  耗时 ' + (Date.now() - t0) + 'ms  code=' + j.code);
    ok(j.code === 0, '能访问 B站直播 API（可正常解析房间）',
      'B站 API 返回异常 code=' + j.code + ' msg=' + (j.message || '') + '（网络/风控问题，与中文路径无关）');
  } catch (e) {
    ok(false, '', '访问 B站 API 失败: ' + e.message + '（网络不通或被拦截，与中文路径无关）');
  }
  say('');
  say('  提示：以上通过 ≠ 一定能收到弹幕。以下两种【非路径问题】也会表现为「捕捉不到弹幕」：');
  say('    ① 直播间没开播 —— B站未开播时只推系统消息，互动事件一个都不推；');
  say('    ② Cookie 失效 —— 看控制面板状态提示是否显示「Cookie 失效，请重新扫码」。');

  // ── 收尾 ───────────────────────────────────────────────
  head('结论');
  const bad = lines.filter(l => l.startsWith('  [!!]'));
  if (!bad.length) {
    say('  全部通过。中文路径/编码层面没有发现问题。');
    say('  若仍然「捕捉不到弹幕」，请把控制面板「导出日志」得到的 diagnose.log 一并发给作者。');
  } else {
    say('  发现 ' + bad.length + ' 项问题：');
    bad.forEach(l => say('  ' + l.trim()));
    say('');
    say('  若运行的是 v3.8 或更早的包，请先换成 v3.9 再复测（v3.9 已修复中文路径/编码系列问题）。');
  }

  // 清理临时目录
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }

  lines.push('');
  lines.push('（报告结束）');
  try {
    fs.writeFileSync(OUT, lines.join('\r\n'), 'utf8');
    console.log('\n报告已保存到: ' + OUT);
  } catch (e) {
    console.log('\n报告保存失败: ' + e.message);
  }
}

main().catch(e => {
  console.error('自检脚本异常: ' + (e && e.stack || e));
  try {
    fs.writeFileSync(OUT, '自检脚本崩溃：\n' + (e && e.stack || e), 'utf8');
  } catch (e2) { /* 忽略 */ }
});
