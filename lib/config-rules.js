'use strict';

/**
 * 配置清洗规则（P4-2c 从 server.js 抽出）
 * 纯函数：参数化 cfg 对象与音色表（{ edge: [...], azure: [...] }），不读全局 state、不碰 IO。
 * 行为与原 server.js 的 sanitizeConfig() / sanitizeVoiceConfig() 逐字一致；
 * server.js 保留同名薄封装把全局配置对象与当前音色表注入进来。
 */

function validateVoiceCfg(cfg, voices) {
  let validVoices;
  if (cfg.engine === 'azure') {
    validVoices = voices.azure;   // 48 个中文音色
  } else if (cfg.engine === 'sapi') {
    return;  // 系统内置无音色概念：完全跳过校验，保留用户选择（切回在线引擎时不丢）
  } else {
    validVoices = voices.edge;    // 14 个免费音色
  }

  if (typeof cfg.voice !== 'string' || !validVoices.includes(cfg.voice)) {
    cfg.voice = validVoices[0] || '晓晓(女·普通话)';
  }
  ['voiceDanmaku', 'voiceEnter', 'voiceGift', 'voiceSC', 'voiceGuard'].forEach(k => {
    if (typeof cfg[k] !== 'string' || (cfg[k] && !validVoices.includes(cfg[k]))) cfg[k] = '';
  });
}

function sanitizeCfg(cfg, voices) {
  // 防刷屏窗口兜底：非法值恢复默认 0（不防刷屏）
  const dw = cfg.dedupWindowMs;
  if (typeof dw !== 'number' || isNaN(dw) || dw < 0 || dw > 999000) cfg.dedupWindowMs = 0;
  // 音量兜底：非法值恢复 50
  const v = cfg.volume;
  if (typeof v !== 'number' || isNaN(v) || v < 0 || v > 100) cfg.volume = 50;
  // 屏蔽词兜底：非数组恢复 []（空列表=不屏蔽）
  if (!Array.isArray(cfg.blockWords)) cfg.blockWords = [];
  // 尾词兜底：非字符串/超长恢复 '喵'
  if (typeof cfg.tailWord !== 'string' || cfg.tailWord.length > 10) cfg.tailWord = '喵';
  // 弹幕小窗模式兜底：非 list/fly 恢复 list
  if (cfg.danmakuMode !== 'list' && cfg.danmakuMode !== 'fly') cfg.danmakuMode = 'list';
  // 弹幕小窗外观兜底
  const dfs = cfg.danmakuFontSize;
  if (typeof dfs !== 'number' || isNaN(dfs) || dfs < 12 || dfs > 96) cfg.danmakuFontSize = 32;
  if (typeof cfg.danmakuColor !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(cfg.danmakuColor)) cfg.danmakuColor = '#ffffff';
  if (typeof cfg.danmakuRandomColor !== 'boolean') cfg.danmakuRandomColor = false;
  if (typeof cfg.danmakuFont !== 'string' || !cfg.danmakuFont.trim()) cfg.danmakuFont = 'Microsoft YaHei';
  // 队列容量兜底：1-999 整数；非法恢复 5
  const qc = cfg.queueCapacity;
  if (typeof qc !== 'number' || isNaN(qc) || qc < 1 || qc > 999) cfg.queueCapacity = 5;
  // 最长字数兜底：1-30 整数；非法恢复 30（与前端默认一致）
  const mtl = cfg.maxTextLength;
  if (typeof mtl !== 'number' || isNaN(mtl) || mtl < 1 || mtl > 30) cfg.maxTextLength = 30;
  // 进场昵称长度兜底：1-20 整数；非法恢复 20
  const enm = cfg.enterNameMax;
  if (typeof enm !== 'number' || isNaN(enm) || enm < 1 || enm > 20) cfg.enterNameMax = 20;
  // 过滤规则开关兜底：非布尔恢复默认（空弹幕 on / 表情 off / 仅关注 on）
  if (typeof cfg.filterEmptyDanmaku !== 'boolean') cfg.filterEmptyDanmaku = true;
  if (typeof cfg.filterEmojiDanmaku !== 'boolean') cfg.filterEmojiDanmaku = false;
  if (typeof cfg.readFollowOnly !== 'boolean') cfg.readFollowOnly = false;
  if (typeof cfg.readFollowing !== 'boolean') cfg.readFollowing = false;
  if (typeof cfg.priorityGift !== 'boolean') cfg.priorityGift = true; // 打赏插队默认开
  // Azure 额度分级兜底：非布尔恢复 false（默认全部走 Azure）
  if (typeof cfg.azureHighValueOnly !== 'boolean') cfg.azureHighValueOnly = false;
  // Azure 区域兜底：非字符串/空 → eastasia（填错区域会导致全部 403）
  if (typeof cfg.azureRegion !== 'string' || !cfg.azureRegion.trim()) cfg.azureRegion = 'eastasia';
  // Azure 限流兜底：1-200 整数
  const arl = Number(cfg.azureRateLimit);
  if (!Number.isFinite(arl) || arl < 1 || arl > 200) cfg.azureRateLimit = 20;
  // 音色兜底（全局 + 分事件统一）：非法/不存在的音色名拉回合法值，防历史假音色残留导致合成失败落 SAPI
  validateVoiceCfg(cfg, voices);
  // ---- 点歌机配置兜底（非法值一律拉回默认，防前端传脏数据把队列规则搞乱）----
  // ★注意本函数的边界★：这里只做「数值/类型归一化」，不产生任何副作用。
  // 「开关变了要通知音乐进程」（musicService.stop/setVolume）属于联动，留在收 config 的分支里做，
  // 因为它需要对比 oldMusicEnabled / oldMusicVolume —— 那是调用方的上下文，函数里拿不到。
  if (typeof cfg.musicEnabled !== 'boolean') cfg.musicEnabled = false;
  const mv = Number(cfg.musicVolume);
  cfg.musicVolume = (Number.isFinite(mv) && mv >= 0 && mv <= 100) ? Math.round(mv) : 80;
  // 【已弃用 v5.0】闪避等级固定 4%，这里只做存档归一化，运行时不再读它
  const mdl = Number(cfg.musicDuckLevel);
  cfg.musicDuckLevel = (Number.isFinite(mdl) && mdl >= 0 && mdl <= 100) ? Math.round(mdl) : 4;
  const muc = Number(cfg.musicUserCooldown);
  cfg.musicUserCooldown = (Number.isFinite(muc) && muc >= 0 && muc <= 3600) ? Math.round(muc) : 120;
  const mum = Number(cfg.musicUserMax);
  // 每人上限 1-10（少爷 2026-11-13 定：每人最多 10 首）
  cfg.musicUserMax = (Number.isFinite(mum) && mum >= 1 && mum <= 10) ? Math.round(mum) : 1;
  const mqm = Number(cfg.musicQueueMax);
  // 总池子上限 20 首
  cfg.musicQueueMax = (Number.isFinite(mqm) && mqm >= 1 && mqm <= 20) ? Math.round(mqm) : 20;
  const mtc = Number(cfg.musicTrackCooldown);
  cfg.musicTrackCooldown = (Number.isFinite(mtc) && mtc >= 0 && mtc <= 1440) ? Math.round(mtc) : 0;
  if (!Array.isArray(cfg.musicBlockTitles)) cfg.musicBlockTitles = [];
  if (!Array.isArray(cfg.musicBlockArtists)) cfg.musicBlockArtists = [];
  // v5.0：旧总开关 → 两个细分开关。老配置里如果 musicReadDanmaku=false（他关过播报），
  // 两个新开关继承为 false，别让升级后突然开始念；之后只认新字段。
  if (typeof cfg.musicReadDanmaku !== 'boolean') cfg.musicReadDanmaku = true;
  if (typeof cfg.musicTtsOk !== 'boolean') cfg.musicTtsOk = cfg.musicReadDanmaku !== false;
  if (typeof cfg.musicTtsFail !== 'boolean') cfg.musicTtsFail = cfg.musicReadDanmaku !== false;
  if (typeof cfg.musicAllowSameSong !== 'boolean') cfg.musicAllowSameSong = false;
  // 权限矩阵兜底：字段缺失/类型不对一律回到「只勾房管」（绝不能因为脏数据变成默认放开）
  ['musicPermSkip', 'musicPermPause', 'musicPermClear', 'musicPermVolume'].forEach(k => {
    const v = (cfg[k] && typeof cfg[k] === 'object') ? cfg[k] : {};
    cfg[k] = {
      admin: typeof v.admin === 'boolean' ? v.admin : true,
      fan: typeof v.fan === 'boolean' ? v.fan : false,
      guest: typeof v.guest === 'boolean' ? v.guest : false,
    };
  });
  // 点歌权限单独兜底：★默认三个全开★，因为 v4.5 之前点歌对所有人开放，
  // 跟着上面那套默认（只勾房管）会把观众的嘴一下堵上 —— 那是行为倒退，不是修复。
  {
    const pa = (cfg.musicPermAdd && typeof cfg.musicPermAdd === 'object') ? cfg.musicPermAdd : {};
    cfg.musicPermAdd = {
      admin: typeof pa.admin === 'boolean' ? pa.admin : true,
      fan: typeof pa.fan === 'boolean' ? pa.fan : true,
      guest: typeof pa.guest === 'boolean' ? pa.guest : true,
    };
  }
  if (typeof cfg.musicOpPassword !== 'string') cfg.musicOpPassword = '';
  cfg.musicOpPassword = cfg.musicOpPassword.slice(0, 32);
}

module.exports = { sanitizeCfg, validateVoiceCfg };
