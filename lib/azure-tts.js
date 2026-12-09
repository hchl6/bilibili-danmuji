// Azure AI Speech 合成通道（v4.1 新增）
//
// 为什么要多这一条：Edge 免费通道只有 14 个中文音色，Azure 有 48+（含四川/河南/山东/广西/东北方言、
// 吴语、粤语简体、多语种音色）。两者音色同源（都是微软神经网络），所以音质在同一水平线上。
//
// 与 lib/edge-tts.js 的接口完全一致：synthesize(text, voiceKey, opts, cfg) -> Promise<Buffer>(WAV)
// 输出格式统一成 riff-24khz-16bit-mono-pcm（和 Edge 一模一样的 WAV 头），播放链路 player.py 一行不用改。
//
// 与 Edge 的关键差异：
//   1. Azure 是纯 HTTPS REST，不需要 Python 子进程 → 少了 spawn 开销和中文路径/编码的历史坑
//   2. 需要 API Key + 区域（F0 免费层：50 万字符/月，永不过期）
//   3. **F0 免费层限流 20 次/60 秒**（官方配额），超了会 429 → 本模块本地先做滑动窗口拦截，
//      抛 code='AZURE_RATE_LIMIT'，让上层降级到 Edge（无限免费），而不是把弹幕丢掉
//
// 拿 Key：https://portal.azure.com → 创建「语音服务」资源 → 定价层选 F0(免费) → 复制「密钥」和「区域」
const fs = require('fs');
const path = require('path');

// 音色表：voices.azure.json 为单一数据源（拿到 Key 后可调 listVoices() 动态刷新覆盖）
let VOICES = {};
try {
  VOICES = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'voices.azure.json'), 'utf8'));
} catch (e) {
  // 兜底：至少要能念普通话（防 voices.azure.json 被误删导致整个引擎瘫痪）
  console.warn('[azure-tts] voices.azure.json 读取失败，兜底仅晓晓:', e.message);
  VOICES = { '晓晓(女·普通话)': 'zh-CN-XiaoxiaoNeural' };
}

// ---------- F0 免费层本地限流（滑动窗口） ----------
// 官方配额 20 次/60 秒。本地先拦，能省下无效请求，也避免 429 把日志刷满。
let callTimes = [];
const WINDOW_MS = 60000;

function takeToken(maxPerMin) {
  const now = Date.now();
  callTimes = callTimes.filter(t => now - t < WINDOW_MS);
  if (callTimes.length >= maxPerMin) {
    // 窗口已满：返回「最早那次调用滑出窗口的时刻」= 下一个 token 的释放时间。
    // 上层据此精确冷却，而不是粗暴固定等 60 秒 —— 一到点立刻恢复用 Azure。
    return { ok: false, nextFreeAt: (callTimes[0] || now) + WINDOW_MS };
  }
  callTimes.push(now);
  return { ok: true };
}

// ---------- 熔断器（v4.1） ----------
// 为什么需要：Azure 失败一律会降级 Edge，但「先失败再降级」本身是有代价的：
//   · 401 Key 失效  → 每条弹幕白等一次完整请求往返
//   · 网络不通/超时  → 每条弹幕白等 20 秒，队列直接雪崩（比没声音还糟）
//   · 服务端 429    → 每条白等一次往返
//   · 本地窗口打满   → 纯内存判断，不慢，但会把日志刷满
// 熔断 = 坏掉之后一段时间内直接跳过 Azure（上层先 isAvailable()，连函数都不进），
// 到点自动恢复试探。冷却时间取「最大剩余」，绝不累加 —— 否则密集失败会把恢复时间无限推后。
let circuitUntil = 0;
let circuitReason = '';

const COOLDOWN = {
  AZURE_RATE_LIMIT: 60000,   // 服务端限流：与官方 20 次/60 秒 窗口对齐
  AZURE_BAD_KEY: 300000,     // Key 失效：5 分钟（Key 不会自己变好，别每条都试）
  AZURE_NO_KEY: 300000,      // 压根没填 Key：同上，省得每条都白跑
  AZURE_NET: 30000,          // 网络故障/超时：30 秒后重试
  AZURE_BAD_AUDIO: 60000,    // 返回的不是合法 WAV
};

// 按错误码冷却
function cooldown(code) {
  const ms = COOLDOWN[code];
  if (!ms) return;
  const t = Date.now() + ms;
  if (t > circuitUntil) { circuitUntil = t; circuitReason = code; }
}

// 精确冷却到某个时间点（本地窗口打满时用）
function cooldownUntil(ts) {
  if (ts > circuitUntil) { circuitUntil = ts; circuitReason = 'AZURE_LOCAL_LIMIT'; }
}

function isAvailable() {
  return Date.now() >= circuitUntil;
}

// 给上层/体检看的状态
function circuitState() {
  const leftMs = Math.max(0, circuitUntil - Date.now());
  return { open: leftMs > 0, reason: circuitReason, leftSec: Math.round(leftMs / 1000) };
}

// SSML 转义：弹幕里出现 & < > 会导致整个请求 400，必须全转
function escSsml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// 从音色 ID 推 locale：取前两段
//   zh-CN-XiaoxiaoNeural          -> zh-CN
//   zh-CN-sichuan-YunxiNeural     -> zh-CN   （方言音色的 SSML 语言仍是 zh-CN）
//   zh-HK-HiuMaanNeural           -> zh-HK
//   wuu-CN-XiaotongNeural         -> wuu-CN
//   zh-CN-Xiaoxiao:DragonHDLatestNeural -> zh-CN （冒号后缀不影响前两段）
function localeOf(voiceId) {
  const parts = String(voiceId).split('-');
  if (parts.length >= 2) return parts[0] + '-' + parts[1];
  return 'zh-CN';
}

/**
 * 合成一段文本为 WAV（与 edge-tts.synthesize 签名一致）
 * @param {string} text 文本
 * @param {string} voiceKey 音色键（VOICES 的 key，也接受直接传 voiceId）
 * @param {object} opts { rate: 语速(±50%), pitch: 音调(±50%) }
 * @param {object} cfg { azureKey, azureRegion, azureRateLimit }
 * @returns {Promise<Buffer>} WAV
 */
async function synthesize(text, voiceKey = '晓晓(女·普通话)', opts = {}, cfg = {}) {
  // 熔断中直接拒绝（上层本应先用 isAvailable() 拦过，这里是双保险）
  if (!isAvailable()) {
    const st = circuitState();
    const e = new Error('Azure 冷却中（' + st.reason + '，剩余 ' + st.leftSec + 's）');
    e.code = 'AZURE_CIRCUIT_OPEN';
    throw e;
  }

  const key = cfg.azureKey;
  const region = cfg.azureRegion || 'eastasia';
  if (!key) {
    cooldown('AZURE_NO_KEY');   // 没填 Key 别每条都白跑一遍
    const e = new Error('未配置 Azure Key（azureKey 为空）');
    e.code = 'AZURE_NO_KEY';
    throw e;
  }

  const voiceId = VOICES[voiceKey] || voiceKey; // 允许直接传 voiceId
  const rateNum = Math.round(opts.rate || 0);
  const pitchNum = Math.round(opts.pitch || 0);
  // Azure prosody 用百分比；正数带 +、负数带 -
  const rate = (rateNum >= 0 ? '+' : '') + rateNum + '%';
  const pitch = (pitchNum >= 0 ? '+' : '') + pitchNum + '%';

  const maxPerMin = Number(cfg.azureRateLimit || 20);
  const gate = takeToken(maxPerMin);
  if (!gate.ok) {
    // 本地窗口打满：精确冷却到下一个 token 释放的时刻（不粗暴等 60 秒）
    cooldownUntil(gate.nextFreeAt);
    const waitSec = Math.ceil((gate.nextFreeAt - Date.now()) / 1000);
    const e = new Error('Azure 免费层限流（' + maxPerMin + ' 次/分钟，' + waitSec + 's 后恢复）');
    e.code = 'AZURE_RATE_LIMIT';
    e.local = true;
    throw e;
  }

  const ssml =
    "<speak version=\"1.0\" xmlns=\"http://www.w3.org/2001/10/synthesis\" xml:lang=\"" + localeOf(voiceId) + "\">" +
    '<voice name="' + voiceId + '">' +
    '<prosody rate="' + rate + '" pitch="' + pitch + '">' + escSsml(text) + '</prosody>' +
    '</voice></speak>';

  const url = 'https://' + region + '.tts.speech.microsoft.com/cognitiveservices/v1';
  // ★★v5.6 防崩溃 B3：超时必须覆盖到 body 读完，不能收到响应头就 clearTimeout★★
  // 旧代码在 `await fetch()` 返回后立刻 clearTimeout：微软把**响应头**吐出来了、body 却中途停住时，
  // 后面的 `await res.arrayBuffer()` 完全没有超时保护 → 这个 await **永久挂起**。
  // 危害比直接崩溃更阴：上层（server.js 的合成队列）是在 finally 里清 synthesizing 标志的，
  // 它永不返回 → synthesizing 永远 true → 之后所有 TTS 弹幕**静默堵死**，日志里一条错都没有，
  // 只能重启进程才恢复。所以现在：同一个 ctl/timer 用 try/finally 覆盖「请求头 + body」全生命周期。
  // ★铁律：别再额外加第二个 timer★ 两个 timer 各清各的，必然出现"清早了"或"重复 abort"。
  const MAX_BODY_BYTES = 20 * 1024 * 1024; // 20MB：24kHz/16bit/mono WAV 约 2.7MB/分钟，20MB 够 7 分钟，远超弹幕朗读长度
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': key,
          'Content-Type': 'application/ssml+xml',
          // 与 Edge 输出同格式，player.py 无需任何改动
          'X-Microsoft-OutputFormat': 'riff-24khz-16bit-mono-pcm',
          'User-Agent': 'danmuji',
        },
        body: ssml,
        signal: ctl.signal,
      });
    } catch (err) {
      // 网络故障/超时：最贵的一种失败（超时 20 秒 × 每条弹幕），必须熔断，否则队列雪崩
      cooldown('AZURE_NET');
      const e = new Error('Azure 请求失败: ' + (err.name === 'AbortError' ? '超时(20s)' : err.message));
      e.code = 'AZURE_NET';
      throw e;
    }

    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 300); } catch (e) { /* 忽略 */ }
      const e = new Error('Azure 合成失败 HTTP ' + res.status + ' ' + detail);
      // 401=Key 错，403=区域/订阅不匹配（配置错，重试无用），429=服务端限流
      e.code = res.status === 401 ? 'AZURE_BAD_KEY'
        : res.status === 429 ? 'AZURE_RATE_LIMIT'
          : res.status === 403 ? 'AZURE_HTTP_403'
            : 'AZURE_HTTP_' + res.status;
      // 403 属于配置错误（Key 与区域不匹配 / 订阅被停），按 Key 失效处理，长冷却
      cooldown(e.code === 'AZURE_HTTP_403' ? 'AZURE_BAD_KEY' : e.code);
      throw e;
    }

    // ★v5.6 B3★ body 也要有体积上限：万一对端开始灌数据，arrayBuffer() 会一路往内存里吃 → 进程 OOM。
    // 先看 Content-Length 预拦，再对真实读到的字节数复查（对端可以不发、也可能谎报这个头）。
    const clen = Number(res.headers.get('content-length') || 0);
    if (clen > MAX_BODY_BYTES) {
      try { ctl.abort(); } catch (e2) { /* 忽略 */ }
      const e = new Error('Azure 返回体积异常（Content-Length ' + clen + ' 字节），已拒绝');
      e.code = 'AZURE_BAD_AUDIO';
      throw e;
    }

    let buf;
    try {
      // 这一句以前是裸的：body 卡住就永久挂起（见上面注释）。现在同一个 timer 会 abort 它。
      buf = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      cooldown('AZURE_NET');
      const e = new Error('Azure 读取音频失败: ' + (err.name === 'AbortError' ? '超时(20s，body 阶段)' : err.message));
      e.code = 'AZURE_NET';
      throw e;
    }
    if (buf.length > MAX_BODY_BYTES) {
      const e = new Error('Azure 返回体积异常（' + buf.length + ' 字节），已拒绝');
      e.code = 'AZURE_BAD_AUDIO';
      throw e;
    }
    if (!buf.length || buf.slice(0, 4).toString() !== 'RIFF') {
      const e = new Error('Azure 返回的不是 WAV（' + buf.length + ' 字节）');
      e.code = 'AZURE_BAD_AUDIO';
      throw e;
    }
    return buf;
  } finally {
    // 成功/失败/超时都要清：否则一个 20 秒的 timer 句柄会把进程吊住不退出（测试里尤其明显）
    clearTimeout(timer);
  }
}

/**
 * 拉取该区域全部音色（需要 Key）。用于拿到 Key 后动态刷新音色表，
 * 避免以后微软加了新音色还要手改 voices.azure.json。
 * @returns {Promise<Array<{ShortName, Locale, Gender, DisplayName, StyleList}>>}
 */
async function listVoices(key, region) {
  if (!key) throw new Error('未配置 Azure Key');
  const url = 'https://' + (region || 'eastasia') + '.tts.speech.microsoft.com/cognitiveservices/voices/list';
  const res = await fetch(url, { headers: { 'Ocp-Apim-Subscription-Key': key } });
  if (!res.ok) throw new Error('拉取音色列表失败 HTTP ' + res.status);
  const all = await res.json();
  // 只留中文相关（zh-*/wuu-CN/yue-CN）
  return all.filter(v => {
    const l = String(v.Locale || '');
    return l.startsWith('zh') || l === 'wuu-CN' || l === 'yue-CN';
  });
}

// 手动复位：用户改了 Key / 区域，或手动切回 Azure 时调用。
// 同时清空滑动窗口 —— 否则"Key 填错了触发 5 分钟熔断，改对了还要干等"，
// 以及"刚切到 Azure 就赶上上一轮窗口满"这类冤案。人工低频操作，不存在被用来滥用限流。
function resetCircuit() {
  circuitUntil = 0;
  circuitReason = '';
  callTimes = [];
}

// isAvailable 只供本模块内部 synthesize() 双保险检查用，上层一律走 circuitState().open，故不导出
module.exports = { synthesize, listVoices, VOICES, circuitState, resetCircuit };
