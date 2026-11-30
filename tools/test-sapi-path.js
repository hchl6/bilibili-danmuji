// 验证 sapi.js 的 Base64 传参改造：中文 / emoji / 全角 / 危险符号 是否都能原样还原
const { spawnSync } = require('child_process');

const cases = [
  '你好，这是一条普通中文弹幕',
  '带 emoji 的弹幕 😀🎉🚀',
  '全角符号（）【】《》——……',
  '危险符号：$ ( ) ` " & | < > %',
  "单引号 ' 和双引号 \" 混排",
  '混合 中文abc123😀`$(1+1)`',
];

let pass = 0;
for (const text of cases) {
  // 与 sapi.js 完全一致的构造方式
  const b64 = Buffer.from(String(text), 'utf8').toString('base64');
  const ps = `$t = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); ` +
    `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Write-Output $t`;
  const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], {
    windowsHide: true, encoding: 'buffer',
  });
  const got = r.stdout ? r.stdout.toString('utf8').replace(/\r?\n$/, '') : '';
  const same = got === text;
  if (same) pass++;
  console.log((same ? '[OK]  ' : '[FAIL]') + ' 输入: ' + text);
  if (!same) console.log('        输出: ' + got);
}

// 对照：旧写法（直接拼进 -Command）会怎样
console.log('');
console.log('--- 对照：旧写法（直接拼进 -Command）---');
const danger = '弹幕里带了 $(1+1) 和 " 引号';
const oldPs = `Add-Type -AssemblyName System.Speech; Write-Output '${danger.replace(/'/g, "''")}'`;
const r2 = spawnSync('powershell', ['-NoProfile', '-Command', '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;' + oldPs],
  { windowsHide: true, encoding: 'buffer' });
console.log('输入: ' + danger);
console.log('输出: ' + (r2.stdout ? r2.stdout.toString('utf8').trim() : '(空)') + '   ← 注意 $(1+1) 是否被当成代码执行成了 2');

console.log('');
console.log(`Base64 方式通过 ${pass}/${cases.length}`);
