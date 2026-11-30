// Azure TTS 通道自测（拿到 Key 后跑这个，不用启动整个弹幕姬）
//
// 用法：
//   node tools/test-azure-tts.js <AzureKey> [区域] [音色键或voiceId]
//   例：node tools/test-azure-tts.js 你的KEY eastasia
//       node tools/test-azure-tts.js 你的KEY eastasia 云希·四川话(男)
//
// 也可以不传 Key，从环境变量读：AZURE_SPEECH_KEY / AZURE_SPEECH_REGION
//
// 它会做四件事：
//   1. 校验音色表（voices.azure.json）有没有语法/重复问题
//   2. 拉一次线上音色列表，核对本地表里的 ID 是否都真实存在（防止我写错）
//   3. 用几个代表性音色各合成一句，存到 azure-out/ 并报告耗时和字节数
//   4. 校验输出是不是真 WAV（player.py 只认 RIFF 头）
const fs = require('fs');
const path = require('path');
const azure = require('../lib/azure-tts');

const KEY = process.argv[2] || process.env.AZURE_SPEECH_KEY || '';
const REGION = process.argv[3] || process.env.AZURE_SPEECH_REGION || 'eastasia';
const ONLY = process.argv[4] || '';
const OUT = path.join(__dirname, '..', 'azure-out');

const TEXT = '主播这波操作真的秀。感谢老铁送的火箭，欢迎新来的朋友。';

function wavInfo(buf) {
  if (buf.slice(0, 4).toString() !== 'RIFF') return null;
  let off = 12, sr = 0, ch = 0, bits = 0, dataSize = 0;
  while (off < buf.length - 8) {
    const id = buf.slice(off, off + 4).toString();
    const sz = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') { ch = buf.readUInt16LE(off + 10); sr = buf.readUInt32LE(off + 12); bits = buf.readUInt16LE(off + 22); }
    if (id === 'data') { dataSize = sz; }
    off += 8 + sz + (sz % 2);
  }
  return { sr, ch, bits, sec: sr ? +(dataSize / (sr * ch * (bits / 8))).toFixed(2) : 0 };
}

(async () => {
  // ---- 1) 音色表自检 ----
  console.log('===== 1. 音色表自检 =====');
  const raw = fs.readFileSync(path.join(__dirname, '..', 'voices.azure.json'), 'utf8');
  let table;
  try { table = JSON.parse(raw); } catch (e) { console.log('❌ voices.azure.json 语法错误:', e.message); process.exit(1); }
  const ids = Object.values(table);
  const dupIds = ids.filter((v, i) => ids.indexOf(v) !== i);
  console.log('音色数:', ids.length, dupIds.length ? '❌ voiceId 重复: ' + [...new Set(dupIds)].join(', ') : '✅ 无重复 voiceId');

  // ---- 2) 线上核对 ----
  if (!KEY) {
    console.log('\n⚠️  没有提供 Key，跳过线上核对和合成测试。');
    console.log('   拿到 Key 后：node tools/test-azure-tts.js <Key> <区域>');
    process.exit(0);
  }

  console.log('\n===== 2. 线上音色列表核对（区域 ' + REGION + '）=====');
  let online = [];
  try {
    const all = await azure.listVoices(KEY, REGION);
    online = all.map(v => v.ShortName);
    console.log('线上中文音色数:', online.length);
    const missing = ids.filter(id => !online.includes(id));
    if (missing.length) {
      console.log('⚠️  本地表里有 ' + missing.length + ' 个 ID 线上不存在（可能是区域不支持或拼写错）：');
      missing.forEach(m => console.log('   -', m));
    } else {
      console.log('✅ 本地表所有 voiceId 线上都存在');
    }
  } catch (e) {
    console.log('❌ 拉取失败:', e.message, '（Key 错 / 区域错 / 语音资源没建）');
    process.exit(1);
  }

  // ---- 3) 合成测试 ----
  console.log('\n===== 3. 合成测试 =====');
  fs.mkdirSync(OUT, { recursive: true });
  const picks = ONLY ? [ONLY] : [
    '晓晓(女·普通话)',        // 基准，和 Edge 对比
    '云希·四川话(男)',        // 方言（Edge 拿不到）
    '云登·河南话(男)',        // 方言
    '晓北(女·东北话)',        // Edge 也有，可横向比
    '云野(男·角色)',          // 角色感
    '晓双(女·童声)',          // 童声
  ];
  const rows = [];
  for (const k of picks) {
    const t0 = Date.now();
    try {
      const buf = await azure.synthesize(TEXT, k, { rate: 0, pitch: 0 }, { azureKey: KEY, azureRegion: REGION, azureRateLimit: 20 });
      const ms = Date.now() - t0;
      const info = wavInfo(buf);
      const safe = k.replace(/[()·\s]/g, '_');
      const file = path.join(OUT, 'azure_' + safe + '.wav');
      fs.writeFileSync(file, buf);
      const id = table[k] || k;
      if (!info) { console.log('❌', k, '返回的不是 WAV'); continue; }
      rows.push({ k, id, ms, kb: (buf.length / 1024).toFixed(0), sec: info.sec, sr: info.sr });
      console.log('✅', k.padEnd(20), id.padEnd(38), ms + 'ms', info.sr + 'Hz', info.sec + 's', (buf.length / 1024).toFixed(0) + 'KB');
    } catch (e) {
      console.log('❌', k.padEnd(20), e.code || '', e.message.slice(0, 160));
    }
  }

  // ---- 4) 汇总 ----
  console.log('\n===== 4. 汇总 =====');
  if (rows.length) {
    const avg = Math.round(rows.reduce((s, r) => s + r.ms, 0) / rows.length);
    console.log('成功', rows.length + '/' + picks.length, '| 平均耗时', avg + 'ms', '| 音频输出目录', OUT);
    console.log('\n和 Edge 比：Edge 那边单句约 2000ms（含 Python 启动 + 网络），Azure 是纯 HTTP，理论上更快。');
    console.log('F0 免费层配额：50 万字符/月，限流 20 次/60 秒。本脚本已用掉', rows.length, '次。');
  } else {
    console.log('❌ 全部合成失败');
  }
})();
