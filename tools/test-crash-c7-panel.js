/**
 * C7 回归测试：面板收到 cfg 必须把字段真正回写进输入框（v5.6 C7）
 * =================================================
 * 为什么要专门测这个：
 *   `sendConfig()` 推送的是**全量配置**。凡是「面板有控件、applyCfg 却回写」的字段，
 *   设备 B 一联上就会拿 HTML 里的默认值把服务端真值覆盖回去 —— 静默、无日志、
 *   主播在电脑上刚改的设置被手机一开面板就吃掉。
 *
 * 测法：**从 public/index.html 抽出真实的 applyCfg 函数体，用 vm 在假 DOM 里真跑一遍**，
 *   断言字段值确实写进了元素。不是正则 grep 源码 —— grep 只能证明"代码里有这串字"，
 *   证明不了"跑起来真会写进去"。
 *
 * 三个有意不回写的字段（别当 bug 改掉，见各自的断言说明）：
 *   volume         —— 音量滑块以本机为准，回写会打断正在拖动的操作
 *   dedupWindowMs  —— 防刷屏输入框，删到空时回写会被填成 60
 *   danmakuMode    —— 本机 localStorage 优先；缺口已记录在文档 6.3，暂不处理
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const INDEX = path.join(ROOT, 'public', 'index.html');

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(48)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(48)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);

/** 从源码里按括号配平抽出一个具名函数的完整文本 */
function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('找不到函数 ' + name);
  let i = src.indexOf('{', start);
  let depth = 0, inS = null, inLine = false, inBlock = false;
  for (; i < src.length; i++) {
    const c = src[i], n = src[i + 1];
    if (inLine) { if (c === '\n') inLine = false; continue; }
    if (inBlock) { if (c === '*' && n === '/') { inBlock = false; i++; } continue; }
    if (inS) {
      if (c === '\\') { i++; continue; }
      if (c === inS) inS = null;
      continue;
    }
    if (c === '/' && n === '/') { inLine = true; i++; continue; }
    if (c === '/' && n === '*') { inBlock = true; i++; continue; }
    if (c === '"' || c === "'" || c === '`') { inS = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('函数 ' + name + ' 括号不配平');
}

/** 造一个够用的假 DOM 元素
 *  ★value 必须用 getter/setter 且强制 String()★
 *  真实的 input.value 是 DOMString：赋 17 读回来是 '17'。
 *  用普通对象属性存数字会让断言「期望 17 实得 17 却 FAIL」——测的不是真实语义。
 */
function makeEl(id) {
  const cls = new Set();
  let _v = '';
  let _t = '';
  return {
    id,
    checked: false,
    style: {},
    get value() { return _v; },
    set value(x) { _v = String(x); },
    get textContent() { return _t; },
    set textContent(x) { _t = String(x); },
    classList: {
      contains: c => cls.has(c),
      toggle: (c, on) => { if (on === undefined) { cls.has(c) ? cls.delete(c) : cls.add(c); } else { on ? cls.add(c) : cls.delete(c); } },
      add: c => cls.add(c), remove: c => cls.delete(c),
    },
  };
}

const html = fs.readFileSync(INDEX, 'utf8');
const fnSrc = extractFn(html, 'applyCfg');

// ---------------- 沙箱：把 applyCfg 真实跑起来 ----------------
const els = new Map();
const box = {
  $: id => { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); },
  document: { activeElement: null },
  window: {},
  VOICES: ['晓晓(女·普通话)'],
  localStorage: { _d: {}, getItem(k) { return this._d[k] ?? null; }, setItem(k, v) { this._d[k] = String(v); } },
  renderBlockWords: () => {},
  syncEngineUI: () => {},
  console,
};
box.globalThis = box;

let applyCfg;
try {
  applyCfg = vm.runInNewContext(fnSrc + '\n; applyCfg;', box);
} catch (e) {
  console.log('  ✗ 抽取或编译 applyCfg 失败：' + e.message);
  process.exit(1);
}
check(typeof applyCfg === 'function', 'P0 applyCfg 已从 index.html 抽出并可执行',
  typeof applyCfg === 'function' ? '长度 ' + fnSrc.length + ' 字符' : typeof applyCfg);

// 模拟服务端推来的一份完整 cfg（值都故意与"面板默认"不同，才能看出有没有回写）
const CFG = {
  readDanmaku: true, readEnter: false, readUsername: true, onlyGuardEnter: true,
  readGift: false, readSC: true, readGuard: true,
  giftThreshold: 5.5, scThreshold: 30,
  blockWords: ['屏蔽甲', '屏蔽乙'],
  tailWord: '嗷',
  queueCapacity: 17, maxTextLength: 23, enterNameMax: 11,      // ★C7 三字段★
  filterEmptyDanmaku: true, filterEmojiDanmaku: true,
  readFollowOnly: true, readFollowing: true, priorityGift: true,
  musicEnabled: true, musicVolume: 33, musicUserCooldown: 77, musicUserMax: 4, musicQueueMax: 19,
  musicTtsOk: false, musicTtsFail: true, musicAllowSameSong: false,
  musicLocalEnabled: false, musicOnlineEnabled: false, musicDmOnlineFallback: false,
  musicPreferUps: 'ABCD',
  musicPermAdd: { admin: true, fan: false, guest: false },
  engine: 'azure', azureRegion: 'eastasia', azureHighValueOnly: true,
  voice: '晓晓(女·普通话)', voiceDanmaku: '', voiceEnter: 'v1', voiceGift: '', voiceSC: '', voiceGuard: '',
  rate: 12, pitch: -8,
  danmakuFontSize: 44, danmakuColor: '#ff0000', danmakuFont: 'SimHei', danmakuRandomColor: true,
  // 以下三个是**有意不参与回写**的对照组
  volume: 88, dedupWindowMs: 123000, danmakuMode: 'fly',
  musicOpPassword: '不该回写', azureKey: '不该回写',
};

// 预置"面板初始状态"，模拟一台刚打开、还没收到配置的设备
box.$('queueCapacity').value = '5';
box.$('maxTextLength').value = '30';
box.$('enterNameMax').value = '20';
box.$('volume').value = '45';
box.$('dedupWindow').value = '60';
box.$('danmakuMode').value = 'list';
box.$('danmakuMode').addEventListener = () => {};

try {
  applyCfg(CFG);
} catch (e) {
  ng('P1 applyCfg 执行不报错', e.message);
}

// ---------------- ★C7 核心三字段★ ----------------
console.log('\n[C7] 三个字段必须回写（多设备覆盖的根因）');
check(box.$('queueCapacity').value === '17', 'C7-1 queueCapacity 回写为服务端值',
  '期望 17，实得 ' + box.$('queueCapacity').value);
check(box.$('maxTextLength').value === '23', 'C7-2 maxTextLength 回写为服务端值',
  '期望 23，实得 ' + box.$('maxTextLength').value);
check(box.$('enterNameMax').value === '11', 'C7-3 enterNameMax 回写为服务端值',
  '期望 11，实得 ' + box.$('enterNameMax').value);

// 回写后立刻再推一次（模拟"设备 B 触发全量推送"的往返），值不能被改回默认
applyCfg(CFG);
check(box.$('queueCapacity').value === '17' && box.$('maxTextLength').value === '23'
  && box.$('enterNameMax').value === '11',
  'C7-4 反复推送后仍保持服务端值（幂等）',
  box.$('queueCapacity').value + '/' + box.$('maxTextLength').value + '/' + box.$('enterNameMax').value);

// ---------------- 正在编辑的框不许被打断 ----------------
console.log('\n[保护] 正在编辑的输入框不被回显打断');
box.$('queueCapacity').value = '99';
box.document.activeElement = box.$('queueCapacity');
applyCfg(CFG);
check(box.$('queueCapacity').value === '99', 'G1 正在编辑的框（activeElement）不被回写打断',
  '期望保持 99，实得 ' + box.$('queueCapacity').value);
box.document.activeElement = null;
applyCfg(CFG);
check(box.$('queueCapacity').value === '17', 'G2 焦点移开后恢复正常回写',
  '期望 17，实得 ' + box.$('queueCapacity').value);

// ---------------- 有意不回写的对照组 ----------------
console.log('\n[有意设计] 这几个字段**不许**回写，改了就是引入新 bug');
check(box.$('volume').value === '45', 'N1 volume 不回写（本机为准，防打断拖动）',
  '应为初始 45，实得 ' + box.$('volume').value);
check(box.$('dedupWindow').value === '60', 'N2 dedupWindowMs 不回写（删空会被填成 60）',
  '应为初始 60，实得 ' + box.$('dedupWindow').value);
check(box.$('danmakuMode').value === 'list', 'N3 danmakuMode 不回写（本机 localStorage 优先；缺口见文档 6.3）',
  '应为初始 list，实得 ' + box.$('danmakuMode').value);

// ---------------- 其余字段顺带回归 ----------------
console.log('\n[回归] 其余该回写的字段没被 C7 改动碰坏');
check(box.$('tailWord').value === '嗷', 'R1 tailWord 回写', box.$('tailWord').value);
check(box.$('musicVolume').value === '33', 'R2 musicVolume 回写', box.$('musicVolume').value);
check(box.$('musicUserCooldown').value === '77', 'R3 musicUserCooldown 回写', box.$('musicUserCooldown').value);
check(box.$('musicUserMax').value === '4', 'R4 musicUserMax 回写', box.$('musicUserMax').value);
check(box.$('musicQueueMax').value === '19', 'R5 musicQueueMax 回写', box.$('musicQueueMax').value);
check(box.$('musicPreferUps').value === 'ABCD', 'R6 musicPreferUps 回写', box.$('musicPreferUps').value);
check(box.$('giftThreshold').value === '5.5', 'R7 giftThreshold 回写', String(box.$('giftThreshold').value));
check(box.$('scThreshold').value === '30', 'R8 scThreshold 回写', String(box.$('scThreshold').value));
check(box.$('rate').value === '12', 'R9 rate 回写', String(box.$('rate').value));
check(box.$('rateVal').textContent === '12%', 'R10 rateVal 文案同步', box.$('rateVal').textContent);
check(box.$('pitchVal').textContent === '-8Hz', 'R11 pitchVal 负数文案正确', box.$('pitchVal').textContent);
check(box.$('readEnter').checked === false, 'R12 复选框按服务端值回写', String(box.$('readEnter').checked));
check(box.$('onlyGuardEnter').checked === true, 'R13 onlyGuardEnter 回写', String(box.$('onlyGuardEnter').checked));
check(box.$('musicOnlineEnabled').classList.contains('on') === false,
  'R14 开关类（classList）按服务端值同步', String(box.$('musicOnlineEnabled').classList.contains('on')));
check(box.$('swAzureHighValue').classList.contains('on') === true,
  'R15 Azure 额度分级开关同步', String(box.$('swAzureHighValue').classList.contains('on')));
check(box.$('danmakuFontSize').value === '44', 'R16 danmakuFontSize 回写', String(box.$('danmakuFontSize').value));
check(Array.isArray(box.window._blockWordsList) && box.window._blockWordsList.length === 2,
  'R17 屏蔽词数组已载入', JSON.stringify(box.window._blockWordsList));
check(box.$('musicPermAddFan').checked === false && box.$('musicPermAddAdmin').checked === true,
  'R18 权限矩阵回显', 'Add:admin=' + box.$('musicPermAddAdmin').checked + ' fan=' + box.$('musicPermAddFan').checked);

console.log('\n' + '='.repeat(80));
console.log(`结果: PASS ${PASS} / FAIL ${FAIL}`);
if (FAIL) console.log('失败项: ' + fails.join('、'));
console.log('='.repeat(80));
process.exit(FAIL ? 1 : 0);
