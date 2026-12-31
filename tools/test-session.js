'use strict';

/**
 * 测试：P1-1 Session 对象（lib/session.js）
 *
 * 纯单元 —— 不启 server.js、不碰端口。这里只验 Session 自己许下的承诺：
 *   ① 字段初值表（defaults）是唯一的声明处，dispose 里不写任何字段名
 *   ② ★验收演练★ 往 defaults 里加一个 probeBuf 而不碰 dispose → 断开（dispose）后必为空
 *   ③ 登记过的定时器 dispose 全清（一次性 + 周期），且不留僵尸 handle
 *   ④ 代次号只增不减：sessionId dispose 后 +1；connectSeq 跨 dispose 保留
 *   ⑤ 误用当场炸（保留名 / 函数当"初值" / defaults 不是对象）—— 不要静默坏
 */

const path = require('path');
const { Session } = require(path.join(__dirname, '..', 'lib', 'session.js'));

const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  \u2713 ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + n + '  [' + (d || '断言失败') + ']'); }
};
const throws = fn => { try { fn(); return null; } catch (e) { return e; } };

async function main() {
  // ==================== A 段：字段还原 ====================
  console.log('\n[A] 字段初值表 → dispose 逐键还原');

  {
    const defaults = { buf: [], seen: new Map(), n: 0, s: '', nested: { a: 1, list: [] } };
    const s = new Session(defaults);

    // S1 隔离：session 字段和传入的 defaults 不是同一份引用
    defaults.buf.push('外部塞的');          // 改调用方的 defaults
    s.seen.set('k', 1);
    s.nested.list.push('会话1');
    ok('S1a 改传入的 defaults 不污染 session 字段', s.buf.length === 0, 'len=' + s.buf.length);
    ok('S1b 改 session 字段不污染 defaults',
      defaults.nested.list.length === 0 && defaults.seen.size === 0, 'list=' + defaults.nested.list.length);

    // S2 被改乱的字段 dispose 后回初值
    s.buf.push('a', 'b');
    s.seen.set('x', 2);
    s.n = 7;
    s.s = 'dirty';
    s.nested.a = 99;
    const r = s.dispose();
    ok('S2 数组/Map/数字/字符串/嵌套对象 全部还原',
      s.buf.length === 0 && s.seen.size === 0 && s.n === 0 && s.s === '' && s.nested.a === 1
      && s.nested.list.length === 0,
      JSON.stringify({ buf: s.buf.length, seen: s.seen.size, n: s.n, a: s.nested.a }));

    // S4 还原出的是全新实例（旧引用不能顺藤摸瓜改回来）
    //     ★引用必须在 dispose **之前**取 —— 事后取到的是新数组本身，断言就成空话了
    const oldRef = s.buf;
    const oldNested = s.nested;
    s.dispose();
    oldRef.push('通过旧引用污染');
    oldNested.list.push('通过旧嵌套引用污染');
    ok('S4a 还原后是全新数组实例（dispose 前的旧引用被切断）',
      s.buf !== oldRef && s.buf.length === 0, 'len=' + s.buf.length);
    ok('S4b 嵌套对象同样是全新实例', s.nested !== oldNested && s.nested.list.length === 0);
    const r2 = s.dispose();
    ok('S4c dispose 报告字段数量正确', r2.fieldsReset === 5, 'fieldsReset=' + r2.fieldsReset);
  }

  // S3 ★★验收演练★★：只往 defaults 加一个新缓冲字段，dispose 一行不改
  //    —— 这条就是《架构优化方案》P1 验收点的缩小版：不写任何清理代码，新缓冲必然被清空。
  console.log('\n[B] 验收演练：加新字段只写 defaults，不碰 dispose');
  {
    const defaultsWithProbe = {
      buf: [],
      probeBuf: [],   // ★ 只加这一行 —— Session 的 dispose() 代码一个字没动 ★
    };
    const s = new Session(defaultsWithProbe);
    s.buf.push('上一场弹幕');
    s.probeBuf.push('上一场残留1', '上一场残留2');
    s.dispose();
    ok('S3a 新增 probeBuf 未写任何清理代码 → dispose 后已清空', s.probeBuf.length === 0, 'len=' + s.probeBuf.length);
    // 连两轮：确认不是"第一轮碰巧"
    s.probeBuf.push('第二轮残留');
    s.dispose();
    ok('S3b 第二轮同样清空（不是碰巧）', s.probeBuf.length === 0);
    // 对照：不在 defaults 里声明的字段，dispose 管不到 —— 说明"声明"这一步是必须的
    s.undeclaredProbe = ['没声明'];
    s.dispose();
    ok('S3c 对照：不写进 defaults 的字段 dispose 管不到（所以声明是必须的）',
      Array.isArray(s.undeclaredProbe) && s.undeclaredProbe.length === 1);
  }

  // ==================== C 段：定时器登记 ====================
  console.log('\n[C] 会话级定时器：dispose 全清、不留僵尸');

  {
    const s = new Session({ n: 0 });
    let fired = 0;

    // S6 一次性定时器被 dispose 提前清掉
    s.setTimeout(() => { fired++; }, 80);
    ok('S6a 登记后 pendingTimerCount=1', s.pendingTimerCount === 1, 'n=' + s.pendingTimerCount);
    const rep = s.dispose();
    await sleep(150);
    ok('S6b 一次性定时器 dispose 后不再触发', fired === 0, 'fired=' + fired);
    ok('S6c dispose 报告清掉的定时器数', rep.timersCleared === 1, 'cleared=' + rep.timersCleared);
    ok('S6d 残留登记表已空', s.pendingTimerCount === 0);

    // S7 周期定时器被 dispose 清掉
    let ticks = 0;
    s.setInterval(() => { ticks++; }, 25);
    await sleep(80);
    ok('S7a dispose 前周期定时器在工作', ticks >= 1, 'ticks=' + ticks);
    s.dispose();
    const snap = ticks;
    await sleep(110);
    ok('S7b dispose 后周期定时器停止', ticks === snap, snap + ' → ' + ticks);
    ok('S7c 周期定时器也摘了登记', s.pendingTimerCount === 0);

    // S8 主动 clear 的要从登记表摘掉（否则 dispose 报告虚高）
    const h = s.setTimeout(() => { fired = 1; }, 5000);
    const hi = s.setInterval(() => { }, 5000);
    s.clearTimeout(h);
    s.clearInterval(hi);
    ok('S8a 主动 clear 后登记表为空', s.pendingTimerCount === 0);
    const rep2 = s.dispose();
    ok('S8b 已被主动 clear 的不算进 dispose 报告', rep2.timersCleared === 0, 'cleared=' + rep2.timersCleared);
    ok('S8c clear 传入 null/undefined 安全', (() => { try { s.clearTimeout(null); s.clearInterval(undefined); return true; } catch (e) { return false; } })());

    // S9 一次性定时器正常触发后自己摘掉（长跑会话不泄漏）
    s.setTimeout(() => { fired = 42; }, 15);
    await sleep(60);
    ok('S9a 一次性定时器正常触发', fired === 42, 'fired=' + fired);
    ok('S9b 触发后自动摘登记（不攒 handle）', s.pendingTimerCount === 0, 'n=' + s.pendingTimerCount);
    s.dispose();
  }

  // ==================== D 段：代次号 ====================
  console.log('\n[D] 代次号：只增不减');
  {
    const s = new Session({ buf: [] });
    const sid0 = s.sessionId;
    s.dispose();
    ok('S10a dispose 后 sessionId +1', s.sessionId === sid0 + 1, sid0 + ' → ' + s.sessionId);
    s.dispose();
    ok('S10b 再 dispose 继续 +1（不回落）', s.sessionId === sid0 + 2, 'sid=' + s.sessionId);

    s.connectSeq = 3;
    s.dispose();
    ok('S10c connectSeq 跨 dispose 保留（不重置成 0）', s.connectSeq === 3, 'connectSeq=' + s.connectSeq);

    const s2 = new Session({}, { sessionId: 5, connectSeq: 9 });
    ok('S10d 支持从指定起点开始（重启后衔接）', s2.sessionId === 5 && s2.connectSeq === 9);
  }

  // ==================== K 段：opts.keep（声明了但故意不还原） ====================
  console.log('\n[K] opts.keep：跨 dispose 保留的字段（synthesizing 那类）');
  {
    const s = new Session({ buf: [], synthesizing: false, n: 0 }, { keep: ['synthesizing'] });
    s.buf.push('要清的');
    s.n = 9;
    s.synthesizing = true;
    const r = s.dispose();
    ok('K1 keep 字段跨 dispose 保留', s.synthesizing === true, 'synthesizing=' + s.synthesizing);
    ok('K1b 其它字段照常还原', s.buf.length === 0 && s.n === 0);
    ok('K2 fieldsReset 不计 keep 的字段', r.fieldsReset === 2, 'fieldsReset=' + r.fieldsReset);
    s.dispose();
    ok('K3 连续 dispose keep 仍保留', s.synthesizing === true);

    const err = throws(() => new Session({ a: 1 }, { keep: ['synthsizing'] }));   // 故意拼错
    ok('K4 keep 名字不在 defaults 里 → 抛错（防"以为保住了"）', !!err && /opts\.keep/.test(err.message));
  }

  // ==================== E 段：误用快速失败 ====================
  console.log('\n[E] 误用当场抛错（不静默坏）');
  {
    ok('S11a defaults 含保留名 sessionId → 抛', !!throws(() => new Session({ sessionId: 0 })));
    ok('S11b defaults 含保留名 dispose → 抛', !!throws(() => new Session({ dispose: null })));
    ok('S11c defaults 含保留名 stats → 抛', !!throws(() => new Session({ stats: {} })));
    ok('S12 defaults 含函数初值 → 抛', !!throws(() => new Session({ hook: () => { } })));
    ok('S13 defaults 非对象 → 抛', !!throws(() => new Session(null)) && !!throws(() => new Session([])));
    const s = new Session({ buf: [] });
    let twiceOk = true;
    try { s.dispose(); s.dispose(); s.dispose(); } catch (e) { twiceOk = false; }
    ok('S14 连续重复 dispose 不抛、字段仍是初值', twiceOk && s.buf.length === 0);
  }

  console.log('\n' + '='.repeat(86));
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
  console.log('='.repeat(86));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('测试自身异常:', e); process.exit(1); });
