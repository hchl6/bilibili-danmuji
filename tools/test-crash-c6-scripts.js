/**
 * C6 回归测试：启动/停止脚本不许误杀别人家的进程（v5.6 C6）
 * =================================================
 * 原 bug：`findstr ":%PORT%"` 是**纯子串匹配**，PORT=3000 时 `:30000`、`:13000`
 *   全部命中，命中后无条件 taskkill —— 机器上监听这些端口的无关程序被无故杀掉。
 *
 * 测法：**从 .bat 里抽取真实的 PowerShell 命令行原样执行**（不手抄一份，
 *   否则脚本改了测试还绿，等于没测）。用测试自己的临时 BOTDIR + 高位端口，
 *   起假 node 进程分「属于本项目」「不属于本项目」两组，验证只杀前者。
 *
 * ★安全★ 假进程全部起在 save/tmp 下，BOTDIR 也指向临时目录。
 *   所以：
 *     · 少爷正在跑的弹幕姬（真实项目目录）→ 路径不匹配 → 绝不会被碰
 *     · 跑测试的这个 node 本身 → 路径不匹配 → 绝不会被碰
 */
const fs = require('fs');
const path = require('path');
const { spawn, execSync, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(ROOT, 'save', 'tmp', '_test-c6');
const BOT = path.join(TMP, 'fakeproject');   // 冒充"本项目"
const OTHER = path.join(TMP, 'othertool');   // 冒充"别人家的程序"
const BOTDIR = BOT + path.sep;               // 与 bat 的 %~dp0 一致：带尾部反斜杠

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(48)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(48)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 从 .bat 里抽出 -NoProfile -Command 之后的完整 PowerShell 文本（原样，不手抄） */
function extractPs(batFile, nth = 1) {
  const lines = fs.readFileSync(batFile, 'utf8').split(/\r?\n/);
  const hits = lines.filter(l => l.includes('-NoProfile -Command'));
  const line = hits[nth - 1];
  if (!line) throw new Error(`${path.basename(batFile)} 找不到第 ${nth} 段 PowerShell`);
  const KEY = '-NoProfile -Command ';
  const rest = line.slice(line.indexOf(KEY) + KEY.length).trim();
  return rest.replace(/^"/, '').replace(/"$/, '');
}

/** 原样执行抽出来的 PowerShell；BOTDIR/DPORT 走环境变量，和 bat 的做法一致 */
function runPs(cmdText, env) {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmdText], {
      encoding: 'utf8', timeout: 60000,
      env: Object.assign({}, process.env, env),
    });
    return { out: out || '', errCode: 0 };
  } catch (e) {
    return { out: (e.stdout || '') + (e.stderr || ''), errCode: e.status || -1 };
  }
}

function isAlive(pid) {
  try {
    const out = execSync(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`, { encoding: 'utf8', timeout: 20000 });
    return out.includes('"' + pid + '"');
  } catch (e) { return false; }
}

function killQuiet(pid) {
  try { execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' }); } catch (e) {}
}

function mkScript(file, code) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, code);
  return file;
}

function startFake(scriptPath, extraEnv) {
  const p = spawn(process.execPath, [scriptPath], {
    windowsHide: true, stdio: 'ignore',
    env: Object.assign({}, process.env, extraEnv || {}),
  });
  return p;
}

async function main() {
  console.log('='.repeat(80));
  console.log('C6 回归测试 · 脚本不许误杀别人的进程（v5.6）');
  console.log('='.repeat(80));

  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(BOT, { recursive: true });
  fs.mkdirSync(OTHER, { recursive: true });

  const idleJs = mkScript(path.join(BOT, 'fake-bot.js'), 'setInterval(()=>{},1000);');
  const idleOther = mkScript(path.join(OTHER, 'fake-other.js'), 'setInterval(()=>{},1000);');

  // 高位端口，避免和真实服务撞车
  const PORT = 39997;
  const listenJs = (file) => mkScript(file,
    `require('http').createServer((q,s)=>s.end('x')).listen(${PORT},'127.0.0.1');setInterval(()=>{},1000);`);
  const listenBot = listenJs(path.join(BOT, 'fake-listen-bot.js'));
  const listenOther = listenJs(path.join(OTHER, 'fake-listen-other.js'));

  const started = [];
  const cleanup = () => started.forEach(p => { try { p.kill(); } catch (e) {} });

  try {
    // ================= S1/S2：start.bat 的按路径清理 =================
    console.log('\n[S1] start.bat 第一段：按路径清理旧实例');
    const psStart = extractPs(path.join(ROOT, 'start.bat'), 1);
    check(psStart.length > 100, 'S0 已从 start.bat 抽出真实 PowerShell', psStart.length + ' 字符');

    const a = startFake(idleJs); const b = startFake(idleOther);
    started.push(a, b);
    await sleep(1500);
    check(isAlive(a.pid) && isAlive(b.pid), 'S1a 两个假进程都已就绪', `bot=${a.pid} other=${b.pid}`);

    const r1 = runPs(psStart, { BOTDIR });
    await sleep(800);
    check(!isAlive(a.pid), 'S1b ★本项目目录下的进程被清理（CommandLine 含 BOTDIR）',
      isAlive(a.pid) ? `PID ${a.pid} 仍存活` : `PID ${a.pid} 已停止`);
    check(isAlive(b.pid), 'S1c ★别家目录的进程毫发无损（原 bug 的核心断言）',
      isAlive(b.pid) ? `PID ${b.pid} 存活` : `⚠ 误杀了 PID ${b.pid}！`);
    check(r1.out.includes('Stopped old instance'), 'S1d 停止动作有日志输出',
      (r1.out.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || '无输出').slice(0, 60));

    // 端口子串匹配已彻底移除
    const startBat = fs.readFileSync(path.join(ROOT, 'start.bat'), 'utf8');
    const stopBat = fs.readFileSync(path.join(ROOT, '停止弹幕姬.bat'), 'utf8');
    const liveStart = startBat.split(/\r?\n/).filter(l => !l.trim().startsWith('REM')).join('\n');
    const liveStop = stopBat.split(/\r?\n/).filter(l => !l.trim().startsWith('REM')).join('\n');
    check(!/findstr[^\n]*:\d/.test(liveStart), 'S2a start.bat 已无端口子串匹配（注释不算）');
    check(!/findstr[^\n]*:\d/.test(liveStop), 'S2b 停止弹幕姬.bat 已无端口子串匹配（注释不算）');

    // ================= S3：停止脚本遇到「别人的程序占着端口」 =================
    console.log('\n[S3] 停止弹幕姬.bat 第一段：端口被无关程序占用');
    const psStop1 = extractPs(path.join(ROOT, '停止弹幕姬.bat'), 1);
    check(psStop1.length > 100, 'S3a 已从停止脚本抽出第一段 PowerShell', psStop1.length + ' 字符');

    const c = startFake(listenOther);
    started.push(c);
    await sleep(2000);
    check(isAlive(c.pid), 'S3b 无关程序已在 ' + PORT + ' 监听', 'PID=' + c.pid);

    const r3 = runPs(psStop1, { BOTDIR, DPORT: String(PORT) });
    await sleep(800);
    check(r3.out.includes('held by another program'), 'S3c ★报告为「被别的程序占用」而非强杀',
      (r3.out.match(/Port \d+ is held by another program[^\r\n]*/) || ['未出现该提示'])[0].slice(0, 70));
    check(isAlive(c.pid), 'S3d ★无关程序端口占用者毫发无损',
      isAlive(c.pid) ? `PID ${c.pid} 存活` : `⚠ 误杀了 PID ${c.pid}！`);

    // ================= S4：端口被「本项目服务」占用 → 应该杀掉 =================
    console.log('\n[S4] 停止弹幕姬.bat 第一段：端口被本项目服务占用');
    killQuiet(c.pid);
    await sleep(1200);
    const d = startFake(listenBot);
    started.push(d);
    await sleep(2000);
    check(isAlive(d.pid), 'S4a 本项目假服务已在 ' + PORT + ' 监听', 'PID=' + d.pid);

    const r4 = runPs(psStop1, { BOTDIR, DPORT: String(PORT) });
    await sleep(800);
    check(!isAlive(d.pid), 'S4b ★本项目服务被正确停止',
      isAlive(d.pid) ? `PID ${d.pid} 仍存活` : `PID ${d.pid} 已停止`);
    check(r4.out.includes('Stopped server'), 'S4c 停止动作有日志输出',
      (r4.out.match(/Stopped server PID \d+/) || ['无该日志'])[0]);

    // ================= S5：第二段清理本项目孤儿（含 python） =================
    console.log('\n[S5] 停止弹幕姬.bat 第二段：清理本项目孤儿进程');
    const psStop2 = extractPs(path.join(ROOT, '停止弹幕姬.bat'), 2);
    check(psStop2.length > 100, 'S5a 已抽出第二段 PowerShell', psStop2.length + ' 字符');

    const e = startFake(idleJs); const f = startFake(idleOther);
    started.push(e, f);
    await sleep(1500);
    const r5 = runPs(psStop2, { BOTDIR });
    await sleep(800);
    check(!isAlive(e.pid), 'S5b 本项目的 node 被清理', isAlive(e.pid) ? `PID ${e.pid} 存活` : `PID ${e.pid} 已停`);
    check(isAlive(f.pid), 'S5c 别家的 node 毫发无损',
      isAlive(f.pid) ? `PID ${f.pid} 存活` : `⚠ 误杀了 PID ${f.pid}！`);

    // ================= S6：静态守卫 =================
    console.log('\n[S6] 静态守卫');
    for (const f2 of ['start.bat', '停止弹幕姬.bat', '一键卸载.bat', 'start-hidden.vbs', 'start-overlay.vbs']) {
      const p = path.join(ROOT, f2);
      if (!fs.existsSync(p)) { ng('S6 ' + f2 + ' 存在', '文件不存在'); continue; }
      const bad = fs.readFileSync(p, 'latin1').split(/\r?\n/).filter(l => /[^\x00-\x7F]/.test(l));
      check(bad.length === 0, 'S6 ' + f2 + ' 纯 ASCII（含注释）',
        bad.length ? '有 ' + bad.length + ' 行非 ASCII' : 'OK');
    }

  } finally {
    cleanup();
    await sleep(600);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('\n' + '='.repeat(80));
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
  if (FAIL) console.log('失败项: ' + fails.join('、'));
  console.log('='.repeat(80));
  process.exit(FAIL ? 1 : 0);
}

main().catch(e => {
  ng('测试异常中断', e.message);
  console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
  process.exit(1);
});
