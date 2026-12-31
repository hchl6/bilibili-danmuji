// A/B/C 对照：Electron 加载 overlay 的三种路径写法
// A = 绝对路径（旧写法）  B = 相对 "overlay"  C = 相对 "./overlay"
// 目的是确认 sh.CurrentDirectory + 相对路径 是否真能替代绝对路径。
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ELECTRON = path.join(ROOT, 'runtime', 'electron', 'electron.exe');
// A 档收尾：日志落临时隔离目录，不再读写真实 save/overlay.log
const TEST_SAVE = fs.mkdtempSync(path.join(os.tmpdir(), 'ovr-'));
const OLOG = path.join(TEST_SAVE, 'overlay.log');

function runOne(label, appArg) {
  return new Promise(resolve => {
    try { fs.unlinkSync(OLOG); } catch (e) {}
    let err = '';
    // 关键：开发环境（Electron 宿主/WorkBuddy）会注入 ELECTRON_RUN_AS_NODE=1，
    // 它会让 electron.exe 以纯 Node 模式运行 → require('electron') 直接报
    // "Cannot find module 'electron'"。测试时必须剔除，否则测的压根不是 Electron。
    const env = Object.assign({}, process.env);
    delete env.ELECTRON_RUN_AS_NODE;
    env.DM_SAVE_DIR = TEST_SAVE;   // overlay 的日志/port.txt 走隔离目录，不碰真实 save
    const p = spawn(ELECTRON, [appArg], { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    p.stdout.on('data', d => err += d.toString('utf8'));
    p.stderr.on('data', d => err += d.toString('utf8'));
    p.on('error', e => { err += 'SPAWN_ERR: ' + e.message; });
    setTimeout(() => {
      const has = fs.existsSync(OLOG);
      const log = has ? fs.readFileSync(OLOG, 'utf8') : '';
      try { p.kill(); } catch (e) {}
      setTimeout(() => {
        try { require('child_process').execSync('taskkill /PID ' + p.pid + ' /T /F', { stdio: 'ignore' }); } catch (e) {}
        resolve({
          label, appArg,
          hasLog: has,
          ready: /app ready/.test(log),
          loaded: /did-finish-load/.test(log),
          firstLines: log.split(/\r?\n/).filter(Boolean).slice(0, 4),
          procOut: err.split(/\r?\n/).filter(Boolean).slice(0, 4),
        });
      }, 700);
    }, 5000);
  });
}

(async () => {
  const results = [];
  results.push(await runOne('A 绝对路径', path.join(ROOT, 'overlay')));
  results.push(await runOne('B 相对 overlay', 'overlay'));
  results.push(await runOne('C 相对 ./overlay', './overlay'));

  console.log('');
  console.log('══════════ 结果汇总 ══════════');
  for (const r of results) {
    console.log('');
    console.log('【' + r.label + '】 参数: ' + r.appArg);
    console.log('  overlay.log 生成: ' + r.hasLog + '   app ready: ' + r.ready + '   页面加载: ' + r.loaded);
    r.firstLines.forEach(l => console.log('    log| ' + l));
    r.procOut.forEach(l => console.log('    out| ' + l));
  }
  console.log('');
  console.log('══════════ 判定 ══════════');
  const best = results.filter(r => r.ready && r.loaded).map(r => r.label);
  console.log(best.length ? '可用方案: ' + best.join(' / ') : '三种方案全部不可用（可能是环境问题，不是路径问题）');
  try { fs.rmSync(TEST_SAVE, { recursive: true, force: true }); } catch (e) { /* 隔离目录残留可忽略 */ }
})();
