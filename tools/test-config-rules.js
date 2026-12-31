'use strict';
// P4-2c 单测：lib/config-rules.js（sanitizeCfg / validateVoiceCfg）—— 纯函数，不读 state 不碰 IO
const path = require('path');
const fs = require('fs');
const R = require(path.join(__dirname, '..', 'lib', 'config-rules.js'));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  ok   ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  FAIL ' + n + '  [' + (d || '') + ']'); }
};
const VOICES = { edge: ['晓晓(女·普通话)', '云希(男·普通话)'], azure: ['zh-CN-XiaoxiaoNeural', 'zh-CN-YunxiNeural'] };

console.log('\n[A] sanitizeCfg({}) 全部默认值');
{
  const cfg = {};
  R.sanitizeCfg(cfg, VOICES);
  const want = {
    dedupWindowMs: 0, volume: 50, blockWords: [], tailWord: '喵', danmakuMode: 'list',
    danmakuFontSize: 32, danmakuColor: '#ffffff', danmakuRandomColor: false, danmakuFont: 'Microsoft YaHei',
    queueCapacity: 5, maxTextLength: 30, enterNameMax: 20,
    filterEmptyDanmaku: true, filterEmojiDanmaku: false, readFollowOnly: false, readFollowing: false,
    priorityGift: true, azureHighValueOnly: false, azureRegion: 'eastasia', azureRateLimit: 20,
    musicEnabled: false, musicVolume: 80, musicDuckLevel: 4, musicUserCooldown: 120, musicUserMax: 1,
    musicQueueMax: 20, musicTrackCooldown: 0, musicBlockTitles: [], musicBlockArtists: [],
    musicReadDanmaku: true, musicTtsOk: true, musicTtsFail: true, musicAllowSameSong: false,
    musicOpPassword: '',
  };
  const bad = Object.keys(want).filter(k => JSON.stringify(cfg[k]) !== JSON.stringify(want[k]));
  ok('A1 数值/布尔/字符串默认值全对', bad.length === 0, bad.length ? bad.map(k => k + '=' + JSON.stringify(cfg[k])).join(', ') : '34 项');
  ok('A2 权限矩阵默认：Skip/Pause/Clear/Volume = 仅房管', ['skip', 'pause', 'clear', 'volume'].every(k =>
    cfg['musicPerm' + k.charAt(0).toUpperCase() + k.slice(1)].admin === true
    && cfg['musicPerm' + k.charAt(0).toUpperCase() + k.slice(1)].fan === false
    && cfg['musicPerm' + k.charAt(0).toUpperCase() + k.slice(1)].guest === false));
  ok('A3 点歌权限默认：三个全开（不倒退 v4.5）', cfg.musicPermAdd.admin === true && cfg.musicPermAdd.fan === true && cfg.musicPermAdd.guest === true);
  ok('A4 默认引擎(undefined)走 edge 音色表、voice 落到首个合法音色', cfg.voice === VOICES.edge[0], cfg.voice);
}

console.log('\n[B] 合法值保留 / 边界拉回');
{
  const cfg = { volume: 30, queueCapacity: 100, maxTextLength: 12, blockWords: ['广告'], tailWord: '呀', danmakuMode: 'fly', azureRegion: 'japan', azureRateLimit: 5, dedupWindowMs: 3000 };
  R.sanitizeCfg(cfg, VOICES);
  ok('B1 合法值不被改', cfg.volume === 30 && cfg.queueCapacity === 100 && cfg.maxTextLength === 12 && JSON.stringify(cfg.blockWords) === '["广告"]' && cfg.tailWord === '呀' && cfg.danmakuMode === 'fly' && cfg.azureRegion === 'japan' && cfg.azureRateLimit === 5 && cfg.dedupWindowMs === 3000);
}
{
  const cfg = { volume: 101, queueCapacity: 0, maxTextLength: 31, enterNameMax: 0, tailWord: '12345678901', danmakuMode: 'x', azureRegion: '  ', azureRateLimit: 0, dedupWindowMs: -1, danmakuColor: 'red', danmakuFontSize: 5 };
  R.sanitizeCfg(cfg, VOICES);
  ok('B2 越界/非法全部拉回默认', cfg.volume === 50 && cfg.queueCapacity === 5 && cfg.maxTextLength === 30 && cfg.enterNameMax === 20 && cfg.tailWord === '喵' && cfg.danmakuMode === 'list' && cfg.azureRegion === 'eastasia' && cfg.azureRateLimit === 20 && cfg.dedupWindowMs === 0 && cfg.danmakuColor === '#ffffff' && cfg.danmakuFontSize === 32,
    JSON.stringify({ v: cfg.volume, q: cfg.queueCapacity, d: cfg.dedupWindowMs }));
}

console.log('\n[C] validateVoiceCfg 三引擎');
{
  const cfg = { engine: 'edge', voice: '不存在', voiceDanmaku: '坏音色', voiceEnter: VOICES.edge[1], voiceGift: '' };
  R.validateVoiceCfg(cfg, VOICES);
  ok('C1 edge：非法 voice→首个合法；非法分事件音色→空；合法/空不动',
    cfg.voice === VOICES.edge[0] && cfg.voiceDanmaku === '' && cfg.voiceEnter === VOICES.edge[1] && cfg.voiceGift === '');
}
{
  const cfg = { engine: 'azure', voice: VOICES.edge[0], voiceDanmaku: VOICES.azure[1] };
  R.validateVoiceCfg(cfg, VOICES);
  ok('C2 azure：用 azure 表校验（edge 音色被判非法→ azure 首个；azure 音色保留）',
    cfg.voice === VOICES.azure[0] && cfg.voiceDanmaku === VOICES.azure[1], cfg.voice);
}
{
  const cfg = { engine: 'sapi', voice: '任旧值', voiceDanmaku: '任旧值' };
  R.validateVoiceCfg(cfg, VOICES);
  ok('C3 sapi：完全跳过校验（用户选择不丢）', cfg.voice === '任旧值' && cfg.voiceDanmaku === '任旧值');
}

console.log('\n[D] 杂项：密码截断 / 权限脏数据');
{
  const cfg = { musicOpPassword: 'x'.repeat(40), musicPermSkip: { admin: 'yes', fan: 1, guest: null }, musicPermAdd: null, musicTtsOk: 'nope' };
  R.sanitizeCfg(cfg, VOICES);
  ok('D1 密码 >32 截断为 32', cfg.musicOpPassword.length === 32 && cfg.musicOpPassword === 'x'.repeat(32));
  ok('D2 权限脏数据拉回默认（仅房管）', cfg.musicPermSkip.admin === true && cfg.musicPermSkip.fan === false && cfg.musicPermSkip.guest === false);
  ok('D3 musicPermAdd 非对象也补全为全开', cfg.musicPermAdd.admin === true && cfg.musicPermAdd.fan === true && cfg.musicPermAdd.guest === true);
  ok('D4 musicTtsOk 非布尔 → 跟随 musicReadDanmaku(默认 true)', cfg.musicTtsOk === true);
}

console.log('\n[S] 静态锚点：server.js 已改为薄封装、config-rules 是纯函数');
{
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'config-rules.js'), 'utf8');
  ok('S1 server.js require ./lib/config-rules', srv.includes("require('./lib/config-rules')"));
  ok('S2 server.js 薄封装注入 state.cfg + 音色表', srv.includes('configRules.sanitizeCfg(state.cfg, voiceTables())') && srv.includes('configRules.validateVoiceCfg(state.cfg, voiceTables())'));
  ok('S3 调用点仍在（loadConfig / ws config 路由）', (srv.match(/\bsanitizeConfig\(\);/g) || []).length >= 2);
  ok('S4 lib/config-rules.js 不读 state（纯函数）', !lib.includes('state.cfg') && lib.includes('module.exports = { sanitizeCfg, validateVoiceCfg }'));
  ok('S5 server.js 不再保留旧清洗规则体（queueCapacity 兜底只在 lib）', !srv.includes("if (typeof qc !== 'number' || isNaN(qc) || qc < 1 || qc > 999) state.cfg.queueCapacity = 5;"));
}

console.log('\n' + '='.repeat(60));
console.log('通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
