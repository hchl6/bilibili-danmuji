/**
 * 音乐服务（点歌机 P1）
 * =================================================
 * 把「歌库 + 队列 + 播放进程」三件事封装成一个服务，server.js 只做接线。
 *
 * 为什么不直接写进 server.js：
 *   server.js 已经 1800+ 行，且弹幕朗读是核心功能 —— 音乐是新增的旁路能力，
 *   一旦搅在一起，出问题分不清是谁的锅。这个类对外只暴露方法，不碰 WebSocket、
 *   不碰 B站协议，便于单独测试（tools/test-music-service.js 就是直接 new 它来测的）。
 *
 * 播放流程（关键，别改乱）：
 *   enqueue() 成功且当前没有在播 → playNext()
 *   playNext() = queue.next() 取一首 → 给播放进程发 PLAY
 *   播放进程播完发 DONE → onDone: queue.finished() → 再 playNext()
 *   被打断发 STOPPED → onStopped: 只记录，★不自动播下一首★
 *     （否则手动切歌会触发两路 playNext，把队列跑飞）
 *   skip() = 队列里有待播 → queue.finished() → playNext()（PLAY 自带打断，不需要先发 STOP）
 *           队列里没有待播 → 直接 return null，★不切也不停★，当前曲目继续放
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { MusicLibrary } = require('./music-library');
const { MusicQueue } = require('./music-queue');

// v5.0：闪避等级固定 4%（"微微能听见"），不再读 cfg.musicDuckLevel。
// 为什么直接硬编码而不是改默认值：面板本来就没有这个控件，老 config.json 里存着旧默认 15，
// 改默认值对老用户不生效，还得写迁移逻辑。既然少爷定了"固定减小、不做选项"，就让它只认这一个常量 ——
// 旧存档里的 15 自然失效，零迁移代码。真想再调，改这一行 + music_player.py 的同名常量即可。
const DEFAULT_DUCK = 4;       // 闪避时音乐降到原音量的 4%（微微能听见）
const UNDUCK_DELAY = 220;     // 语音播完后延迟恢复音量（防连续朗读时音量忽大忽小）
const RESTART_DELAY = 5000;   // 播放进程异常退出后重启间隔

class MusicService {
  /**
   * @param {object} opts
   *   root      项目根目录
   *   log       日志函数 (…args)
   *   pyEnv     返回带 UTF-8 环境的对象（复用 server.js 的 pyEnv，中文路径必需）
   *   findPython 返回 python 可执行路径
   *   getCfg    返回当前 state.cfg（队列规则从这里读）
   *   onStatus  状态变化回调（server.js 用它广播 musicStatus 给前端）
   */
  constructor(opts) {
    this.root = opts.root;
    this.log = opts.log || (() => {});
    this.pyEnv = opts.pyEnv || (() => process.env);
    this.findPython = opts.findPython || (() => 'python');
    this.getCfg = opts.getCfg || (() => ({}));
    this.onStatus = opts.onStatus || (() => {});

    // storePath 可单独指定（v4.5）：root 同时决定 music_player.py 所在目录，
    // 测试想隔离歌库又不想改 root 时，用 opts.storePath 单独指过去
    this.storePath = opts.storePath || path.join(this.root, 'save', 'music-library.json');
    this.lib = new MusicLibrary(this.storePath);
    this.queue = new MusicQueue(this.getCfg);

    this.proc = null;
    this.alive = false;
    this.playing = false;      // 播放器当前是否在处理一首歌
    this.paused = false;       // 是否处于暂停（播放位置冻结中）
    this.restartTimer = null;
    this.unduckTimer = null;
    this.ducked = false;       // ★是否已经把音乐压下去了★（见 unduck 的注释，不能靠 playing 判断）
    this.disposed = false;
  }

  // ---------------- 进程管理 ----------------
  start() {
    if (this.disposed) return;
    // ★防重入（v5.4.x）★ 已经在跑就别再 spawn。
    // 原来直接 spawn 覆盖 this.proc → 旧播放器引用丢失变成**孤儿进程**，
    // 两个播放器同时抢音频设备，声音打架还关不掉（正对少爷"退出不许偷跑后台"那条铁律）。
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      this.log('[music] 播放进程已在运行，忽略重复启动');
      return;
    }
    const py = this.findPython();
    const script = path.join(this.root, 'music_player.py');
    if (!fs.existsSync(script)) {
      this.log('[music] 找不到 music_player.py，音乐功能关闭');
      return;
    }
    try {
      this.proc = spawn(py, ['-u', script], {
        cwd: this.root,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.pyEnv(),
      });
    } catch (e) {
      this.log('[music] 启动失败:', e.message);
      this.proc = null;
      this.alive = false;
      return;
    }
    // ★★v5.6 防崩溃 B1：stdin 必须挂 error 监听，把 EPIPE 吞掉★★
    // _send() 只 try/catch 了 write() 的**同步**异常，这是不够的：
    // 子进程挂了之后管道破裂，Node 把 EPIPE 以**异步** 'error' 事件抛给 stdin，
    // 没有 listener → uncaughtException → 整个服务进程直接没（连念弹幕都断了）。
    // 触发场景很日常：播放器崩了 / 被任务管理器结束 / 正处在 5 秒重启空窗期，
    // 这时恰好来一条 PURGE 或下一首 PLAY → 崩。
    // 这里**只吞错记日志**，不抛也不再 write；恢复逻辑交给下面的 exit/error 处理器
    // （它们会清 queue.current、重启进程，比在这里瞎补要靠谱）。
    this.proc.stdin.on('error', e => {
      this.log('[music] 播放进程 stdin 出错（管道已断，等自动重启）:', e.message);
    });
    // ★中文兼容★ 必须 setEncoding('utf8')，不能用 chunk.toString('utf8')：
    // 汉字 UTF-8 占 3 字节，管道 chunk 边界可能切在字中间 → 各吐一个 U+FFFD → 文件名校验失败
    this.proc.stdout.setEncoding('utf8');
    this.proc.stderr.setEncoding('utf8');

    this.proc.stdout.on('data', chunk => {
      String(chunk).split(/\r?\n/).forEach(line => {
        const s = line.trim();
        if (!s) return;
        if (s.startsWith('DONE ')) this._onDone(s.slice(5));
        else if (s.startsWith('STOPPED ')) this._onStopped(s.slice(8));
        else if (s.startsWith('ERR ')) this._onErr(s.slice(4));
        else if (s === 'FATAL miniaudio') {
          this.log('[music] 播放进程报告 miniaudio 不可用，音乐功能不可用');
          this.alive = false;
        }
      });
    });
    this.proc.stderr.on('data', chunk => {
      String(chunk).split(/\r?\n/).forEach(line => {
        const s = line.trim();
        if (s) this.log('[music-player]', s.slice(0, 400));
      });
    });
    this.proc.on('exit', code => {
      this.alive = false;
      this.playing = false;
      // ★★v5.1 修的真 bug：进程崩了，queue.current 却留在原地★★
      // 旧代码只清 playing/proc，current 不清 → 而 enqueue 的起播条件是
      //   `if (!this.playing && !this.queue.current) this.playNext();`
      // current 非空 → 后半句永远为假 → 崩溃之后新点的歌**只入队、永不起播**。
      // 症状极具迷惑性：面板显示「正在播放：xxx」（那是残留的 current）、实际一点声没有，
      // 观众那边还会收到「点歌成功，第 N 位」→ 两边都觉得是对方的问题。
      // 实测复现：模拟 exit 后点第 2 首，current 仍是歌A、playing=false、歌B 躺在队列里没人播。
      // 进程都没了，这首当然已经断了 —— 清掉才是真实状态，队列里剩下的歌才能按顺序继续。
      this.queue.finished();
      this.paused = false;
      this.proc = null;
      this._emitStatus();          // 立刻让面板回到"没在播"，别继续骗人
      if (this.disposed) return;
      this.log('[music] 播放进程退出 code=' + code + '，' + (RESTART_DELAY / 1000) + ' 秒后重启');
      this.restartTimer = setTimeout(() => this.start(), RESTART_DELAY);
    });
    this.proc.on('error', e => {
      this.log('[music] 播放进程错误:', e.message);
      this.alive = false;
      this.proc = null;
    });
    this.alive = true;
    this.log('[music] 音乐播放进程已就绪');
    // ★★v5.6 C1：进程（重新）就绪后主动驱动一次队列★★
    // 崩溃路径：exit 处理器清 current + 5 秒后重启 start()，但**没有人再调 playNext**，
    // 队列里剩下的歌就永远躺在那儿 —— 只有观众再点一首才会连带触发，表现成"点歌时好时坏"。
    // 稍等 800ms 再发：刚 spawn 完播放器可能还没进 stdin 读循环，抢着写容易白写一次。
    if (!this.playing && !this.queue.current && this.queue.items.length) {
      const n = this.queue.items.length;
      this.log('[music] 进程就绪，继续播放队列里剩余的 ' + n + ' 首');
      setTimeout(() => {
        if (this.disposed || !this.alive) return;
        if (this.playing || this.queue.current || !this.queue.items.length) return;
        this.playNext();
      }, 800);
    }
  }

  dispose() {
    this.disposed = true;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    if (this.unduckTimer) { clearTimeout(this.unduckTimer); this.unduckTimer = null; }
    this.queue.reset();
    if (this.proc && this.proc.stdin && this.proc.stdin.writable) {
      try { this.proc.stdin.write('__QUIT__\n'); } catch (e) {}
    }
    const p = this.proc;
    this.proc = null;
    this.alive = false;
    if (p) {
      setTimeout(() => { try { if (p.exitCode === null) p.kill(); } catch (e) {} }, 1500);
    }
  }

  _send(cmd) {
    if (!this.proc || !this.proc.stdin || !this.proc.stdin.writable) return false;
    try {
      this.proc.stdin.write(cmd + '\n');
      return true;
    } catch (e) {
      this.log('[music] 写入播放进程失败:', e.message);
      return false;
    }
  }

  // ---------------- 播放器回调 ----------------
  // ★迟到事件防护（v4.4）★
  // 播放进程的 DONE / STOPPED / ERR 是异步行回来的，可能晚于下一条 PLAY。
  // 典型场景：关掉点歌（stop → STOP）后立刻又点歌（playNext → PLAY），
  // 那条 STOPPED 会晚到，把**新曲目**的 playing 清掉 ——
  // 结果就是"面板显示正在放、但其实认为没在播"，暂停/继续直接失效（实测踩过）。
  // 所以：事件里带的文件名对不上当前曲目，一律当迟到丢弃。
  _staleEvent(name) {
    const cur = this.queue.current;
    const curName = (cur && cur.track && cur.track.path) ? path.basename(cur.track.path) : '';
    if (!curName) return false;
    return curName !== name;
  }

  _onDone(name) {
    if (this._staleEvent(name)) {
      this.log('[music] 忽略迟到的 DONE:', name, '（当前是', path.basename(this.queue.current.track.path), '）');
      return;
    }
    this.log('[music] 播完:', name);
    this.playing = false;
    this.paused = false;
    this.queue.finished();
    this._emitStatus();
    // 队列还有就继续
    if (this.queue.items.length) this.playNext();
    else this.unduck(true);
  }

  _onStopped(name) {
    // ★不自动播下一首★：切歌场景下 skip() 已经调了 playNext，
    // 这里再播一次会导致队列跳歌（两路 playNext 抢同一队列）
    if (this._staleEvent(name)) {
      this.log('[music] 忽略迟到的 STOPPED:', name);
      return;
    }
    this.log('[music] 被打断:', name);
    this.playing = false;
    this.paused = false;
    this._emitStatus();
  }

  _onErr(name) {
    if (this._staleEvent(name)) {
      this.log('[music] 忽略迟到的 ERR:', name);
      return;
    }
    this.log('[music] 播放失败，跳过:', name);
    this.playing = false;
    this.paused = false;
    this.queue.finished();
    this._emitStatus();
    if (this.queue.items.length) this.playNext();
  }

  // ---------------- 播放控制 ----------------
  playNext() {
    const item = this.queue.next();
    if (!item) {
      this.playing = false;
      this.paused = false;
      this._emitStatus();
      return null;
    }
    this.playing = true;
    this.paused = false;   // 新曲目从"播放中"开始
    // ★★v5.6 C1：_send 返回值必须检查★★
    // 旧代码 `this._send('PLAY ...')` 丢掉返回值，于是播放进程不可用时（python 没起来 /
    // 进程崩了 / stdin 管道已断）会出现最难查的状态：歌已被 queue.next() 取出、playing 被置 true，
    // 于是 enqueue 里的起播条件 `if (!this.playing && !this.queue.current)` 永远不成立 ——
    // **之后再点任何歌都只入队、永不起播**，面板还显示「正在播放：xxx」，一点声没有。
    // 观众那边收到「点歌成功，第 N 位」，主播以为观众没点，两边都觉得是对方的问题。
    const ok = this._send('PLAY ' + item.track.path);
    if (!ok) {
      this.log('[music] PLAY 写入失败，播放进程不可用，放弃本次起播：' + item.track.title);
      // 这首没播出去，全部状态回滚
      this.queue.finished();          // current = null
      this.queue.items.unshift(item); // 放回队首，等进程恢复后还能接着播
      // 撤掉 next() 里刚写的单曲冷却时间戳：歌压根没播，不撤的话观众马上重点
      // 会被「这首刚放过，N 分钟后再点」误拦（实测语义陷阱）
      this.queue.lastPlay.delete(item.track.id);
      this.playing = false;
      this.paused = false;
      this._emitStatus();
      return null;
    }
    this._emitStatus();
    return item;
  }

  /**
   * 切歌 = 放弃当前这首，改播队列里下一首。
   *
   * ★队列里没有待播歌曲时「不切」★（v5.0 修的实测 bug）
   * 老实现是 finished() → playNext()：队列空时 playNext 里的 queue.next() 返回 null
   * 并把 current 清空，于是「切歌」变成了「把正在放的歌停掉」——
   * 面板歌曲卡空白、之后再点暂停就报「没有在放的歌」（实测 01:20 复现）。
   * 现在先看队列长度：没有待播就原样返回 null，当前曲目继续放，
   * 由调用方负责念「队列暂时没有歌曲」。
   */
  skip() {
    if (!this.queue.items.length) {
      this.log('[music] 切歌忽略：队列暂无待播歌曲，当前曲目继续');
      return null;
    }
    // PLAY 自带打断（会先 set stop_evt），不需要先发 STOP
    this.queue.finished();
    return this.playNext();
  }

  /**
   * 暂停 / 继续（面板与弹幕「暂停」共用）。
   * 播放器侧的实现是「往设备送静音、冻结解码位置」，所以恢复是从原位接着放，
   * 不会重头再来，也不需要 seek。
   * 暂停期间点歌照常入队但不会自动起播（playing/current 都还在，enqueue 里那个
   * "空队列立刻起播"的条件不成立）—— 这是刻意的：观众不能在主播暂停时把音乐顶起来。
   */
  pause() {
    if (!this.playing || this.paused) return false;
    const ok = this._send('PAUSE');
    if (ok) { this.paused = true; this.log('[music] 暂停'); this._emitStatus(); }
    return ok;
  }

  resume() {
    if (!this.playing || !this.paused) return false;
    const ok = this._send('RESUME');
    if (ok) { this.paused = false; this.log('[music] 继续播放'); this._emitStatus(); }
    return ok;
  }

  stop() {
    this.queue.finished();
    const n = this.queue.clear();
    this._send('STOP');
    this.playing = false;
    // ★v5.4.x★ 停止必须清暂停态：原来 exited 后 paused 残留 true，
    // status() 会一直报 `paused:true` → 面板显示"已暂停"，实际早就停了，点继续也没反应。
    this.paused = false;
    // STOP 会让播放器顺手清掉闪避态（见 music_player.py 的 STOP 分支），这里同步清标志，
    // 免得下次 unduck() 对着一个已经不闷的播放器白发一条 UNDUCK。
    if (this.unduckTimer) { clearTimeout(this.unduckTimer); this.unduckTimer = null; }
    this.ducked = false;
    this._emitStatus();
    return n;
  }

  // ---------------- 音量闪避 ----------------
  duck() {
    if (!this.playing) return false;   // 没在放音乐就不用压
    if (this.unduckTimer) { clearTimeout(this.unduckTimer); this.unduckTimer = null; }
    // v5.0：固定 DEFAULT_DUCK，不再读 getCfg().musicDuckLevel（面板无此控件，旧存档的 15 一律忽略）
    this.ducked = true;                // 记住"压下去了"，恢复时才不依赖 playing
    return this._send('DUCK ' + DEFAULT_DUCK);
  }

  unduck(immediate) {
    // ★★v5.0 修的真 bug：这里原来第一行是 `if (!this.playing) return false`★★
    // 复现路径（很常见，不是极端场景）：
    //   放着歌 → 观众发弹幕触发闪避（DUCK，播放器 ducking=true）
    //   → 这首歌正好播完、队列空了 → playing=false
    //   → 语音念完，server 调 musicUnduck() → 因为 !playing 直接 return，UNDUCK 永远发不出去
    //   → 播放器 ducking 卡死在 true → 下一次点歌一响起来就是闪避音量。
    // 15% 时代还能听见，降到 4% 之后就是"点了歌几乎没声音"，严重性完全不是一个量级。
    // 现在改用 ducked 标志：只要压过就必须恢复，跟此刻有没有歌在放无关。
    if (!this.ducked) return false;
    const fire = () => {
      this.unduckTimer = null;
      this.ducked = false;
      return this._send('UNDUCK');
    };
    if (immediate) return fire();
    if (this.unduckTimer) clearTimeout(this.unduckTimer);
    this.unduckTimer = setTimeout(fire, UNDUCK_DELAY);
    return true;
  }

  // ---------------- 歌库 ----------------
  importFolder(dir) {
    const r = this.lib.importFolder(dir);
    if (r.ok && r.added > 0) this.lib.save();
    this._emitStatus();
    return r;
  }

  removeTrack(id) {
    const ok = this.lib.remove(id);
    if (ok) this.lib.save();
    this._emitStatus();
    return ok;
  }

  clearLibrary() {
    const n = this.lib.clear();
    this.lib.save();
    this._emitStatus();
    return n;
  }

  list() {
    return this.lib.list();
  }

  search(kw, limit) {
    return this.lib.search(kw, limit);
  }

  // ---------------- 点歌 ----------------
  enqueue(trackId, opts = {}) {
    const track = this.lib.get(trackId);
    if (!track) return { ok: false, reason: '歌库里没有这首' };
    const r = this.queue.enqueue(track, opts);
    if (r.ok) {
      this._emitStatus();
      // 当前没有在播 → 立刻起播。
      // ★v5.1：条件从 `!playing && !current` 放宽成 `!playing`★
      //   旧写法在"进程崩溃后 current 残留"的状态下永远不成立 → 新歌只入队不起播（见 exit 处的注释）。
      //   现在只认 playing：playing=false 就是真的没在放，该起播；
      //   万一 current 还残留，playNext 里的 queue.next() 会把它顶掉（队列空时 next 也会顺手清 current）。
      if (!this.playing) this.playNext();
    }
    return r;
  }

  enqueueByTrack(track, opts = {}) {
    const r = this.queue.enqueue(track, opts);
    if (r.ok) {
      this._emitStatus();
      if (!this.playing) this.playNext();
    }
    return r;
  }

  /**
   * 下载前预检（v5.2 优化）：在线回落已经在联网下载前先问一次，
   * 免得观众冷却中还白下整首歌。只查与歌曲无关的规则，见 MusicQueue.precheck。
   */
  precheck(uid, uname, bypass = false) {
    return this.queue.precheck(uid, uname, bypass);
  }

  removeAt(pos) {
    const it = this.queue.removeAt(pos);
    if (it) this._emitStatus();
    return it;
  }

  /**
   * 取消"自己"排的最后一首（观众指令「取消点歌」用）。
   * 只动等待队列，不动正在播放的那首（参考点歌姬：已开始播放的不能取消）。
   * 从队尾往前找，保证取消的是自己最近点的那首。
   */
  cancelMine(uid, uname) {
    const key = this.queue.userKey(uid, uname);
    for (let i = this.queue.items.length - 1; i >= 0; i--) {
      const it = this.queue.items[i];
      if (this.queue.userKey(it.uid, it.uname) === key) {
        this.queue.items.splice(i, 1);
        this._emitStatus();
        return it;
      }
    }
    return null;
  }

  /** 找"自己"排在队列里的歌（用于「我的歌」这类查询） */
  listMine(uid, uname) {
    const key = this.queue.userKey(uid, uname);
    return this.queue.items
      .map((it, i) => ({ it, pos: i + 1 }))
      .filter(x => this.queue.userKey(x.it.uid, x.it.uname) === key);
  }

  clearQueue() {
    const n = this.queue.clear();
    if (n) this._emitStatus();
    return n;
  }

  setVolume(percent) {
    const v = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    this._send('VOLUME ' + v);
    return v;
  }

  // ---------------- 状态 ----------------
  status() {
    const st = this.queue.status();
    return {
      libraryCount: this.lib.list().length,
      playing: this.playing && !!this.proc,
      paused: this.paused,
      procAlive: !!this.proc,
      current: st.current,
      queue: st.queue,
      size: st.size,
    };
  }

  _emitStatus() {
    try { this.onStatus(this.status()); } catch (e) { this.log('[music] 状态回调异常:', e.message); }
  }
}

module.exports = { MusicService, DEFAULT_DUCK, UNDUCK_DELAY };
