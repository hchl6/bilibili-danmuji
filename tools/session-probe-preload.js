'use strict';

/**
 * P1-3 验收演练用预加载（只给 tools/test-session-wiring.js 用，不参与正常运行）
 * 用法：node -r tools/session-probe-preload.js server.js
 *
 * 目的：在不改 lib/session.js、不改 server.js 的前提下，模拟
 *   「往 Session 的 defaults 表里加一个新的会话级缓冲字段，而 dispose 一行都不写」
 * 然后真起服务、真断开（stopAll → session.dispose()），看这个新缓冲有没有被清空。
 *
 * 怎么做到的：server.js 是 `require('./lib/session')` 后解构 Session。
 * 这个预加载先于 server.js 执行，把 module.exports.Session 换成子类：
 *   - 构造时把 `_probeBuf: []` 合并进 defaults（等价于在 server.js 的 defaults 表里加一行）
 *   - 构造后立刻 push 一条"上一场残留"（模拟会话期间被写入的缓冲）
 *   - dispose() 原样调 super.dispose()，**没有一行字段名**，只打印观察结果
 * ★所以如果断开后 _probeBuf 为空，靠的完全是 Session.dispose 的"逐键还原初值"机制★
 */

const path = require('path');

const mod = require(path.join(__dirname, '..', 'lib', 'session.js'));
const OrigSession = mod.Session;

class ProbeSession extends OrigSession {
  constructor(defaults, opts) {
    // ★只往 defaults 加一个字段 —— 这就是"新增会话级缓冲唯一的声明"★
    super(Object.assign({}, defaults, { _probeBuf: [] }), opts);
    this._probeBuf.push('上一场残留');   // 模拟会话期间写入的缓冲内容
  }

  dispose() {
    const beforeRef = this._probeBuf;          // dispose 前的数组引用（验证是换新实例）
    const r = super.dispose();                 // ★原样调用，不写任何清理代码★
    const after = this._probeBuf;
    console.log('[PROBE] session dispose -> _probeBuf.len=' + (Array.isArray(after) ? after.length : 'n/a')
      + ' fresh=' + (after !== beforeRef)
      + ' fieldsReset=' + r.fieldsReset);
    return r;
  }
}

mod.Session = ProbeSession;
