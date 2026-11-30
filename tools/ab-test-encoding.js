// A/B 对照：验证「强制 PYTHONUTF8」是否真的能救中文路径
// A 组：模拟朋友那种 cp936 机器（PYTHONUTF8=0，locale 接管）→ 预期：中文路径在 stdin 里断掉
// B 组：加 v3.9 的 pyEnv（PYTHONUTF8=1）→ 预期：中文路径完整送达
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const PY = path.join(ROOT, 'runtime', 'python', 'python.exe');
const PLAYER = path.join(ROOT, 'player.py');
const probeDir = path.join(ROOT, 'save', '自检_AB对照');
fs.mkdirSync(probeDir, { recursive: true });
const fakePath = path.join(probeDir, '中文探针_这个不存在.wav');

function run(label, env) {
  return new Promise(resolve => {
    const p = spawn(PY, ['-u', PLAYER], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
    let err = '';
    p.stderr.on('data', d => err += d.toString('utf8'));
    p.on('error', () => resolve({ label, err: '(spawn失败)' }));
    try { p.stdin.write(fakePath + '\n'); } catch (e) { /* 忽略 */ }
    setTimeout(() => {
      try { p.stdin.write('__PURGE__\n'); } catch (e) { /* 忽略 */ }
      setTimeout(() => { try { p.kill(); } catch (e) {} resolve({ label, err }); }, 300);
    }, 2200);
  });
}

(async () => {
  console.log('探针路径:', fakePath);
  console.log('');

  // A 组：模拟 cp936 机器（关掉 UTF-8 模式，让 Python 按 locale 处理 stdio）
  const envA = Object.assign({}, process.env, { PYTHONUTF8: '0', PYTHONIOENCODING: 'gbk' });
  const a = await run('A 未加固(cp936模拟)', envA);
  const aLine = a.err.split(/\r?\n/).find(l => /忽略|收到任务|ERRO|Traceback|Unicode/.test(l)) || '(无相关输出)';
  console.log('【A 组 · 未加固 / cp936 模拟】');
  console.log('  ' + aLine);
  console.log('  中文完好: ' + (a.err.includes('中文探针_这个不存在') ? '是' : '否 ← 路径已损坏'));
  console.log('');

  // B 组：v3.9 pyEnv
  const envB = Object.assign({}, process.env, {
    PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONLEGACYWINDOWSFSENCODING: '0',
  });
  const b = await run('B 已加固(强制UTF-8)', envB);
  const bLine = b.err.split(/\r?\n/).find(l => /忽略|收到任务|ERRO|Traceback|Unicode/.test(l)) || '(无相关输出)';
  console.log('【B 组 · v3.9 加固 / 强制 UTF-8】');
  console.log('  ' + bLine);
  console.log('  中文完好: ' + (b.err.includes('中文探针_这个不存在') ? '是' : '否'));
  console.log('');

  try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch (e) {}
})();
