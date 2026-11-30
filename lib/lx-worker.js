/**
 * 洛雪（lx-music）音源脚本运行进程（点歌机 · 在线音源第三层）
 * =================================================
 * ★为什么单开一个子进程，而不是在主服务里 eval★
 * 这些脚本是网上匿名发布的**混淆 JS**，不是我们自己写的代码。在主进程里跑，
 * 它想读 save/config.json（里面有 B站 Cookie）、想 crash 整个弹幕机，都是一行的事。
 * 所以关进子进程：
 *   1. 崩了只死自己，主服务照跑，宿主会重启它
 *   2. 随时能 kill（超时、卡死、疑似作恶）
 *   3. 拿不到主进程的任何内存/对象
 *
 * ★三重限制★
 *   1. 独立进程（父进程用 spawn 起，见 lx-host.js，带权限模型参数）
 *   2. vm 沙箱 + codeGeneration:false —— 挡掉 new Function / eval 这类逃逸起手式
 *   3. ★不做绝对安全承诺★：vm 不是硬沙箱，恶意脚本理论上仍能拿到 host 函数再绕。
 *      真正兜底的是第 1 条（可 kill）+ 父进程传的 --experimental-permission
 *      （脚本读不到歌库、Cookie、配置）。**只用你信得过的脚本。**
 *
 * ★通信协议★ stdin/stdout 逐行 JSON，脚本自己的 console 一律打到 stderr，
 * 免得它 print 点东西就把协议搅乱（这个坑很常见）。
 */
const readline = require('readline');
const vm = require('vm');
const fs = require('fs');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const ncrypto = require('crypto');

const REQ_TIMEOUT_MAX = 30000;

// 脚本的 console 全部转 stderr，绝不污染 stdout 协议
const safeConsole = {
  log: (...a) => process.stderr.write('[src] ' + a.map(fmt).join(' ') + '\n'),
  info: (...a) => safeConsole.log(...a),
  warn: (...a) => process.stderr.write('[src][warn] ' + a.map(fmt).join(' ') + '\n'),
  error: (...a) => process.stderr.write('[src][err] ' + a.map(fmt).join(' ') + '\n'),
  debug: () => {},
  group: () => {}, groupEnd: () => {}, table: () => {},
};
function fmt(v) {
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch (e) { return String(v); }
}

function toBuf(v) {
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v);
  return Buffer.from(String(v));
}

// ---------------- 网络请求（唯一给脚本的出口） ----------------
function lxRequest(url, options, callback) {
  const cb = typeof callback === 'function' ? callback : () => {};
  const o = options || {};
  let u;
  try { u = new URL(url); } catch (e) { cb(new Error('bad url')); return; }

  const method = (o.method || 'GET').toUpperCase();
  const headers = Object.assign({}, o.headers);
  let bodyData = null;

  if (o.form) {
    bodyData = Buffer.from(new URLSearchParams(o.form).toString());
    headers['Content-Type'] = headers['Content-Type'] || 'application/x-www-form-urlencoded';
  } else if (o.body !== undefined && o.body !== null) {
    bodyData = Buffer.isBuffer(o.body) ? o.body : Buffer.from(typeof o.body === 'string' ? o.body : JSON.stringify(o.body));
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
  }
  if (bodyData) headers['Content-Length'] = bodyData.length;

  const mod = u.protocol === 'https:' ? https : http;
  const req = mod.request({
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    path: u.pathname + u.search,
    method,
    headers,
    timeout: Math.min(o.timeout || REQ_TIMEOUT_MAX, REQ_TIMEOUT_MAX),
    rejectUnauthorized: false,
  }, res => {
    const chunks = [];
    res.on('data', c => chunks.push(c));
    res.on('end', () => {
      let raw = Buffer.concat(chunks);
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      try {
        if (enc === 'gzip') raw = zlib.gunzipSync(raw);
        else if (enc === 'deflate') raw = zlib.inflateSync(raw);
        else if (enc === 'br') raw = zlib.brotliDecompressSync(raw);
      } catch (e) { /* 解压失败按原样用 */ }
      const ct = String(res.headers['content-type'] || '');
      let body;
      if (o.binary) body = raw;
      else if (ct.includes('json') || /^[[{]/.test(raw.toString('utf8').trim().slice(0, 1))) {
        const s = raw.toString('utf8');
        try { body = JSON.parse(s); } catch (e) { body = s; }
      } else body = raw.toString('utf8');
      cb(null, {
        statusCode: res.statusCode, statusMessage: res.statusMessage,
        headers: res.headers, bytes: raw.length, raw, body,
      });
    });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', err => cb(err));
  if (bodyData) req.write(bodyData);
  req.end();
}

function makeUtils() {
  return {
    buffer: {
      from(...a) { return Buffer.from(...a); },
      bufToString(buf, format) {
        if (typeof buf === 'string') return buf;
        return Buffer.from(buf).toString(format || 'utf8');
      },
    },
    crypto: {
      aesEncrypt(buffer, mode, key, iv) {
        const c = ncrypto.createCipheriv('aes-128-' + (mode || 'cbc'), toBuf(key), toBuf(iv));
        return Buffer.concat([c.update(toBuf(buffer)), c.final()]);
      },
      aesDecrypt(buffer, mode, key, iv) {
        const d = ncrypto.createDecipheriv('aes-128-' + (mode || 'cbc'), toBuf(key), toBuf(iv));
        return Buffer.concat([d.update(toBuf(buffer)), d.final()]);
      },
      rsaEncrypt(buffer, key) {
        const b = toBuf(buffer);
        const out = [];
        for (let i = 0; i < b.length; i += 128) {
          const chunk = b.subarray(i, i + 128);
          const pad = Buffer.alloc(128 - chunk.length);
          out.push(ncrypto.publicEncrypt({ key, padding: ncrypto.constants.RSA_NO_PADDING }, Buffer.concat([chunk, pad])));
        }
        return Buffer.concat(out);
      },
      randomBytes(n) { return ncrypto.randomBytes(n); },
      md5(s) { return ncrypto.createHash('md5').update(s).digest('hex'); },
    },
    zlib: {
      inflate(b) { return zlib.inflateSync(toBuf(b)); },
      deflate(b) { return zlib.deflateSync(toBuf(b)); },
    },
  };
}

// ---------------- 状态 ----------------
let ctx = null;
let handlers = {};
let inited = null;
let currentFile = '';

function sandboxDo(file) {
  handlers = {};
  inited = null;
  const lx = {
    EVENT_NAMES: { request: 'request', inited: 'inited', updateAlert: 'updateAlert' },
    request: lxRequest,
    on(ev, fn) { if (typeof fn === 'function') handlers[ev] = fn; },
    send(ev, data) {
      if (ev === 'inited') inited = data;
      // updateAlert 之类静默丢弃：我们是服务端，没人看弹窗
    },
    utils: makeUtils(),
    env: 'desktop',
    version: '2.0.0',
    currentScriptInfo: { name: '', description: '', version: '', author: '', homepage: '' },
  };
  const sandbox = {
    lx,
    console: safeConsole,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate,
    Promise, JSON, Math, Date, Number, String, Boolean, Array, Object, RegExp, Error,
    Map, Set, WeakMap, WeakSet, Symbol, Proxy, Reflect,
    parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent, encodeURI, decodeURI, escape, unescape,
    Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array,
    Float32Array, Float64Array, ArrayBuffer, DataView, TextDecoder, TextEncoder,
    Buffer, URL, URLSearchParams,
    atob: s => Buffer.from(String(s), 'base64').toString('binary'),
    btoa: s => Buffer.from(String(s), 'binary').toString('base64'),
    process: undefined,     // 明确不给
    require: undefined,     // 明确不给
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.document = { createElement: () => ({}), addEventListener: () => {} };
  sandbox.localStorage = {
    _d: {}, getItem(k) { return this._d[k] ?? null; },
    setItem(k, v) { this._d[k] = String(v); }, removeItem(k) { delete this._d[k]; },
  };
  ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false }, name: 'lx-source' });
  const src = fs.readFileSync(file, 'utf8');
  vm.runInContext(src, ctx, { filename: file, timeout: 25000, displayErrors: true });
  currentFile = file;
}

// ---------------- 协议 ----------------
function out(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

let seq = 0;
const pendingWait = new Map();

function waitInited(ms) {
  if (inited) return Promise.resolve(inited);
  return new Promise(resolve => {
    const t0 = Date.now();
    const tick = setInterval(() => {
      if (inited || Date.now() - t0 > ms) { clearInterval(tick); resolve(inited); }
    }, 50);
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch (e) { out({ id: null, ev: 'error', message: 'bad json' }); return; }
  const id = msg.id ?? ++seq;

  try {
    switch (msg.cmd) {
      case 'load': {
        try {
          sandboxDo(msg.file);
        } catch (e) {
          out({ id, ev: 'inited', ok: false, error: '加载抛错: ' + e.message });
          return;
        }
        const st = await waitInited(msg.waitMs || 12000);
        if (!st || !st.status) {
          out({ id, ev: 'inited', ok: false, error: st ? 'inited.status=false' : '超时未初始化', timeout: !st });
          return;
        }
        out({ id, ev: 'inited', ok: true, sources: st.sources || {}, file: currentFile });
        return;
      }
      case 'getUrl': {
        if (!handlers.request) { out({ id, ev: 'url', ok: false, error: '脚本没有注册 request handler' }); return; }
        const t0 = Date.now();
        let url = null;
        try {
          url = await Promise.race([
            Promise.resolve(handlers.request({
              source: msg.source,
              action: 'musicUrl',
              info: { type: msg.quality || '320k', musicInfo: msg.musicInfo },
            })),
            new Promise((_, rj) => setTimeout(() => rj(new Error('取链超时(25s)')), 25000)),
          ]);
        } catch (e) {
          out({ id, ev: 'url', ok: false, error: (e && e.message) || String(e), ms: Date.now() - t0 });
          return;
        }
        if (typeof url !== 'string' || !/^https?:/i.test(url)) {
          out({ id, ev: 'url', ok: false, error: '返回的不是 http 地址: ' + String(url).slice(0, 80), ms: Date.now() - t0 });
          return;
        }
        out({ id, ev: 'url', ok: true, url, ms: Date.now() - t0 });
        return;
      }
      case 'ping':
        out({ id, ev: 'pong', file: currentFile });
        return;
      case 'exit':
        out({ id, ev: 'bye' });
        setTimeout(() => process.exit(0), 30);
        return;
      default:
        out({ id, ev: 'error', message: 'unknown cmd: ' + msg.cmd });
    }
  } catch (e) {
    out({ id, ev: 'error', message: (e && e.message) || String(e) });
  }
});

rl.on('close', () => process.exit(0));

// 兜住异步炸出来的异常，别让一个脚本的野 Promise 把进程带走
process.on('uncaughtException', e => process.stderr.write('[src] uncaught: ' + (e && e.message) + '\n'));
process.on('unhandledRejection', e => process.stderr.write('[src] unhandledRejection: ' + (e && (e.message || e)) + '\n'));

out({ ev: 'ready', pid: process.pid });
