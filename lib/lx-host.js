/**
 * 音源脚本宿主（点歌机 · 在线音源第三层）
 * =================================================
 * 职责：管理 save/music-sources/ 下的洛雪音源脚本，按优先级去要播放地址。
 *
 * ★为什么每个脚本一个子进程★
 * 见 lx-worker.js 头部。这里补一句：**一个源挂了不影响别的源**，
 * 而且能同时挂多个脚本做冗余 —— 实测这些公益源寿命以天计（Huibq 当天就停了），
 * 单源方案必然"某天突然点不了歌"，多脚本轮换是唯一活得久的设计。
 *
 * ★插件式：不写死任何音源★
 * 目录里放什么脚本就用什么脚本，加/删文件即可换源，不用改代码。
 * 脚本元信息（@name/@version/@author）从文件头的注释块里读，面板直接显示。
 *
 * ★健康度★
 * 连续失败的脚本会被冷却（默认 10 分钟）跳过，避免每次点歌都先去撞一遍死源。
 * 冷却结束后自动重新参与竞争。
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const WORKER = path.join(__dirname, 'lx-worker.js');
const READY_TIMEOUT = 15000;
const SCRIPT_INIT_TIMEOUT = 20000;
const URL_TIMEOUT = 40000;
const COOLDOWN_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 3;          // 连续失败几次开始冷却

/** 从脚本头注释读元信息：@name / @version / @description / @author */
function parseMeta(src) {
  const head = src.slice(0, 4000);
  const pick = re => {
    const m = head.match(re);
    return m ? m[1].trim() : '';
  };
  return {
    name: pick(/@name\s+(.+)/) || '',
    version: pick(/@version\s+(.+)/) || '',
    description: pick(/@description\s+(.+)/) || '',
    author: pick(/@author\s+(.+)/) || '',
  };
}

class SourceRunner {
  constructor(host, file) {
    this.host = host;
    this.file = file;
    this.id = path.basename(file, '.js');
    this.meta = { name: this.id, version: '', description: '', author: '' };
    this.sources = null;       // 支持的平台 → 音质
    this.status = 'idle';      // idle|starting|ready|error|disabled
    this.lastError = '';
    this.okCount = 0;
    this.failCount = 0;
    this.consecFail = 0;
    this.cooldownUntil = 0;
    this.proc = null;
    this.buf = '';
    this.seq = 0;
    this.pending = new Map();
  }

  log(msg) { this.host.log('[lx:' + this.id + '] ' + msg); }

  async ensureReady() {
    if (this.proc && this.status === 'ready') return true;
    if (this.status === 'starting') {
      // 并发点歌时不要重复起进程，等它起完
      const t0 = Date.now();
      while (this.status === 'starting' && Date.now() - t0 < SCRIPT_INIT_TIMEOUT) {
        await new Promise(r => setTimeout(r, 100));
      }
      return this.status === 'ready';
    }
    return this.start();
  }

  async start() {
    const ok1 = await this._startOnce();
    // 带权限模型起不来（老 Node / 被安全策略限制）→ 退回普通进程隔离再试一次。
    // 不能因为这一层失败就整个音源不可用，宁可少一层保护也要能点歌。
    if (!ok1 && this.host.permArgs.length) {
      this.host.disablePermissionModel('带权限模型启动失败: ' + (this.lastError || '未知'));
      return await this._startOnce();
    }
    return ok1;
  }

  async _startOnce() {
    if (this.proc) this.kill();
    this.status = 'starting';
    this.lastError = '';

    const args = this.host.permArgs.concat([WORKER]);
    this.proc = spawn(process.execPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.host.workerEnv,
      windowsHide: true,
    });

    // ★v5.6 防崩溃 B1★ stdin 挂 error 监听，吞掉 EPIPE。
    // 197 行的 request() 与 232 行的 kill() 都会 write stdin，只 try/catch 了同步异常；
    // worker 崩了之后管道破裂，EPIPE 以异步 'error' 事件抛出 → 无 listener 就崩主进程。
    // 洛雪虽已暂存（LX_PAUSED），但这个 Host 是通用进程封装，留着坑早晚被踩到。
    // 只吞错记日志，状态切换交给已有的 exit 处理器（它会把 pending 全部 reject 并标 error）。
    this.proc.stdin.on('error', e => {
      this.host.debugLog('[lx:' + this.id + '] stdin 出错（管道已断）: ' + e.message);
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', d => this.onData(d));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', d => {
      // 脚本的 console 输出，只在她自己失败时才值得看
      const s = String(d).trim();
      if (s) this.host.debugLog('[lx:' + this.id + '][src] ' + s.slice(0, 300));
    });
    this.proc.on('exit', code => {
      const wasReady = this.status === 'ready';
      this.proc = null;
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('worker 退出 code=' + code)); }
      this.pending.clear();
      if (this.status !== 'disabled') {
        this.status = 'error';
        this.lastError = 'worker 退出 code=' + code;
        if (wasReady) this.log('进程意外退出 code=' + code);
      }
    });
    this.proc.on('error', e => {
      this.status = 'error';
      this.lastError = '进程启动失败: ' + e.message;
    });

    // 等 ready（协议握手），超时就换无权限模型模式重试一次
    try {
      await this.waitFor('ready', READY_TIMEOUT);
    } catch (e) {
      this.lastError = '启动握手失败: ' + e.message;
      this.status = 'error';
      this.kill();
      return false;
    }

    // 载入脚本
    try {
      const r = await this.request({ cmd: 'load', file: this.file, waitMs: SCRIPT_INIT_TIMEOUT - 3000 }, SCRIPT_INIT_TIMEOUT);
      if (!r.ok) {
        this.status = 'error';
        this.lastError = r.error || '初始化失败';
        this.log('初始化失败: ' + this.lastError);
        return false;
      }
      this.sources = r.sources || {};
      this.status = 'ready';
      const plats = Object.keys(this.sources);
      this.log('就绪，支持平台: ' + (plats.join(',') || '无'));
      return true;
    } catch (e) {
      this.status = 'error';
      this.lastError = e.message;
      this.log('载入异常: ' + e.message);
      return false;
    }
  }

  waitFor(evName, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(evName + ' 超时')), timeoutMs);
      const onLine = msg => {
        if (msg.ev === evName) { clearTimeout(timer); this.readyHook = null; resolve(msg); }
      };
      this.readyHook = onLine;
    });
  }

  onData(chunk) {
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      if (msg.ev === 'ready' && this.readyHook) { this.readyHook(msg); continue; }
      const p = this.pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        p.resolve(msg);
      }
    }
  }

  request(msg, timeoutMs) {
    if (!this.proc) return Promise.reject(new Error('进程未运行'));
    const id = ++this.seq;
    const payload = Object.assign({ id }, msg);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('请求超时(' + (timeoutMs || URL_TIMEOUT) + 'ms)'));
      }, timeoutMs || URL_TIMEOUT);
      this.pending.set(id, { resolve, reject, timer });
      try { this.proc.stdin.write(JSON.stringify(payload) + '\n'); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  async getUrl(source, musicInfo, quality) {
    const t0 = Date.now();
    const r = await this.request({
      cmd: 'getUrl', source, musicInfo, quality,
    }, URL_TIMEOUT);
    const ms = Date.now() - t0;
    if (r.ok && r.url) {
      this.okCount++;
      this.consecFail = 0;
      return { ok: true, url: r.url, ms, from: this.id };
    }
    throw new Error(r.error || '返回空地址');
  }

  markFail(err) {
    this.failCount++;
    this.consecFail++;
    this.lastError = (err && err.message) || String(err);
    if (this.consecFail >= FAIL_LIMIT) {
      this.cooldownUntil = Date.now() + COOLDOWN_MS;
      this.log('连续失败 ' + this.consecFail + ' 次，冷却 ' + Math.round(COOLDOWN_MS / 60000) + ' 分钟');
    }
  }

  isCooling() { return Date.now() < this.cooldownUntil; }

  kill() {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    try { p.stdin.write(JSON.stringify({ id: ++this.seq, cmd: 'exit' }) + '\n'); } catch (e) { /* 忽略 */ }
    try { p.kill(); } catch (e) { /* 忽略 */ }
  }

  info() {
    return {
      id: this.id,
      name: this.meta.name || this.id,
      version: this.meta.version,
      author: this.meta.author,
      status: this.status,
      sources: this.sources ? Object.keys(this.sources) : [],
      okCount: this.okCount,
      failCount: this.failCount,
      lastError: this.lastError,
      cooling: this.isCooling(),
    };
  }
}

class LxHost {
  constructor(opts) {
    const o = opts || {};
    this.dir = o.dir;
    this.log = typeof o.log === 'function' ? o.log : () => {};
    this.debugLog = typeof o.debugLog === 'function' ? o.debugLog : () => {};
    this.runners = new Map();   // id → SourceRunner
    this.disabled = new Set(o.disabled || []);
    this.permArgs = [];
    this.permMode = 'unknown';
    this.started = false;
    // ★只给干净环境★ 不传 HTTPS_PROXY 之类（重名键会让 spawn 直接崩）、
    // 也不传任何 DM_* 敏感变量。脚本要联网自己写死域名，不需要代理。
    this.workerEnv = {
      PATH: process.env.PATH || '',
      SystemRoot: process.env.SystemRoot || '',
      TEMP: process.env.TEMP || '',
      TMP: process.env.TMP || '',
    };
  }

  /** 扫描脚本目录；不存在就建一个（空目录也能用，只是没有在线音源） */
  scan() {
    try {
      if (!fs.existsSync(this.dir)) {
        fs.mkdirSync(this.dir, { recursive: true });
        this.log('[lx] 音源脚本目录不存在，已创建: ' + this.dir);
      }
    } catch (e) {
      this.log('[lx] 创建音源脚本目录失败: ' + e.message);
      return [];
    }
    const files = [];
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch (e) { return []; }
    for (const n of names) {
      if (!/\.js$/i.test(n)) continue;
      const f = path.join(this.dir, n);
      let st;
      try { st = fs.statSync(f); } catch (e) { continue; }
      if (!st.isFile() || st.size < 200) continue;
      files.push(f);
    }
    // 重建 runner 列表（保留已有 runner 的健康度和进程）
    const seenIds = new Set();
    for (const f of files) {
      let src = '';
      try { src = fs.readFileSync(f, 'utf8').slice(0, 4000); } catch (e) { continue; }
      const meta = parseMeta(src);
      const id = path.basename(f, '.js');
      seenIds.add(id);
      if (!this.runners.has(id)) {
        const r = new SourceRunner(this, f);
        r.meta = Object.assign({ name: id, version: '', description: '', author: '' }, meta);
        if (this.disabled.has(id)) r.status = 'disabled';
        this.runners.set(id, r);
      } else {
        this.runners.get(id).meta = Object.assign(this.runners.get(id).meta, meta);
      }
    }
    for (const id of Array.from(this.runners.keys())) {
      if (!seenIds.has(id)) { this.runners.get(id).kill(); this.runners.delete(id); }
    }
    this.started = true;
    return this.list();
  }

  list() {
    return Array.from(this.runners.values()).map(r => r.info());
  }

  /** 探测当前 Node 是否支持权限模型；支持就给 worker 加 --experimental-permission */
  detectPermissionModel() {
    if (this.permMode !== 'unknown') return this.permMode;
    // ★不能用 `node --experimental-permission -e 0` 探测★
    // 踩过：-e 模式下权限模型自己就要读点什么，必然失败 → 误判成"不支持"，
    // 白白丢掉了最关键的一层保护。改成看 --help 里有没有这个选项，只读不执行。
    let supported = false;
    try {
      const h = spawnSync(process.execPath, ['--help'], {
        timeout: 15000, windowsHide: true, encoding: 'utf8',
      });
      supported = !!((h.stdout || '') + (h.stderr || '')).includes('--experimental-permission');
    } catch (e) { supported = false; }

    if (supported) {
      this.permMode = 'on';
      this.permArgs = [
        '--experimental-permission',
        '--allow-fs-read=' + WORKER,
        '--allow-fs-read=' + this.dir,
      ];
    } else {
      this.permMode = 'off';
      this.permArgs = [];
    }
    return this.permMode;
  }

  /** 权限模型实际起不来时（老版本/被策略限制）退回普通进程隔离 */
  disablePermissionModel(reason) {
    if (this.permMode === 'off') return;
    this.permMode = 'off';
    this.permArgs = [];
    this.log('[lx] 权限模型不可用（' + reason + '），退回普通进程隔离');
  }

  /** 启动所有脚本（串行，避免同时开一堆进程把内存顶爆） */
  async startAll() {
    // ★没扫过就自动扫★ 少调一次 scan() 就等于"0 个音源"，而且报错只在取链时才暴露，
    // 极易被当成"音源全挂了"排查半天（测试里就栽过）。
    if (!this.started) this.scan();
    this.detectPermissionModel();
    this.log('[lx] 权限隔离: ' + (this.permMode === 'on' ? '已启用（脚本读不到歌库/配置）' : '不可用（当前 Node 不支持，仅进程隔离）'));
    const rs = Array.from(this.runners.values()).filter(r => r.status !== 'disabled');
    for (const r of rs) {
      await r.ensureReady();
    }
    const okN = rs.filter(r => r.status === 'ready').length;
    this.log('[lx] 音源脚本就绪 ' + okN + '/' + rs.length);
    return { total: rs.length, ready: okN };
  }

  /**
   * 要播放地址：按「健康度 + 是否冷却」排序。
   * ★并发对冲（hedge）★ 实测单个脚本取链可能 11 秒（它内部会串行试多个后端），
   * 观众点歌等 11 秒才有声根本不能接受。所以：
   *   先发最优的那个；2.5 秒还没回，就同时问其余所有源，**谁先给用谁**。
   * 代价是多发几份请求，换来总耗时≈最快那个源的速度。
   * @returns {Promise<{ok:boolean, url?:string, from?:string, ms?:number, errors:Array, tried:Array}>}
   */
  async getUrl(source, musicInfo, quality) {
    const q = quality || '320k';
    const HEDGE_MS = 2500;
    const TOTAL_MS = 45000;

    const cands = Array.from(this.runners.values())
      .filter(r => r.status !== 'disabled' && (!r.sources || r.sources[source]))
      .sort((a, b) => {
        const ac = a.isCooling() ? 1 : 0;
        const bc = b.isCooling() ? 1 : 0;
        if (ac !== bc) return ac - bc;                              // 没冷却的优先
        if (b.okCount !== a.okCount) return b.okCount - a.okCount;   // 成功率高的优先
        return a.consecFail - b.consecFail;
      });

    const errors = [];
    const tried = [];
    const readyList = [];
    for (const r of cands) {
      if (await r.ensureReady()) readyList.push(r);
      else errors.push({ from: r.id, error: r.lastError || '未就绪' });
    }
    if (!readyList.length) {
      return {
        ok: false, errors, tried,
        reason: errors.length ? '所有音源都失败' : '没有支持 ' + source + ' 的音源脚本',
      };
    }

    const t0 = Date.now();
    return await new Promise(resolve => {
      let done = false;
      let finished = 0;
      const timers = [];
      const finish = res => {
        if (done) return;
        done = true;
        timers.forEach(t => clearTimeout(t));
        resolve(Object.assign({ errors, tried }, res));
      };
      const launch = r => {
        if (done) return;
        tried.push(r.id);
        r.getUrl(source, musicInfo, q).then(res => {
          finish({ ok: true, url: res.url, from: r.id, ms: Date.now() - t0 });
        }).catch(e => {
          finished++;
          r.markFail(e);
          errors.push({ from: r.id, error: e.message });
          this.debugLog('[lx:' + r.id + '] 取链失败: ' + e.message);
          if (finished >= readyList.length) finish({ ok: false, reason: '所有音源都失败' });
        });
      };

      launch(readyList[0]);
      if (readyList.length > 1) {
        timers.push(setTimeout(() => { readyList.slice(1).forEach(launch); }, HEDGE_MS));
      }
      timers.push(setTimeout(() => finish({ ok: false, reason: '取链总超时(' + TOTAL_MS / 1000 + 's)' }), TOTAL_MS));
    });
  }

  /** 换源后重扫：加/删脚本不用重启服务 */
  async reload() {
    const before = new Set(this.runners.keys());
    this.disabled = new Set(Array.from(this.runners.values()).filter(r => r.status === 'disabled').map(r => r.id));
    this.scan();
    const added = Array.from(this.runners.keys()).filter(id => !before.has(id));
    for (const id of added) {
      const r = this.runners.get(id);
      await r.ensureReady();
    }
    return { added, list: this.list() };
  }

  dispose() {
    for (const r of this.runners.values()) { r.status = 'disabled'; r.kill(); }
    this.runners.clear();
  }
}

module.exports = { LxHost, parseMeta };
