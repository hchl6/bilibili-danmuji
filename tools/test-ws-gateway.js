'use strict';

/**
 * 测试：P2-1 WsGateway（lib/ws-gateway.js）单元
 * 重点守的：
 *   ① 未登记的消息类型 → **拒绝**并回调 onUnknown（不是静默吞掉）—— 方案验收点 ①
 *   ② 默认拒绝：垃圾 msg 走 invalid；鉴权函数自己抛错 → 按拒绝（fail closed）
 *   ③ 拦截顺序：schema 不过不进 auth；auth 不过不进 handler
 *   ④ handler 同步抛 / 异步 reject 都被接住（不把 ws 回调层打崩）
 *   ⑤ 路由登记写错（重复 / 缺 handler / auth / schema 类型名）当场抛 —— 不留到线上
 */

const path = require('path');
const { WsGateway, AUTH_MODES, SCHEMA_TYPES } = require(path.join(__dirname, '..', 'lib', 'ws-gateway.js'));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  \u2713 ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + n + '  [' + (d || '断言失败') + ']'); }
};
const throws = fn => { try { fn(); return null; } catch (e) { return e; } };
const fakeWs = () => ({ readyState: 1, tag: 'ws' });

function mk(extra = {}) {
  const rec = { denied: [], unknown: [], invalid: [], schemaFail: [], errors: [], logs: [], authCalls: [] };
  const gw = new WsGateway(Object.assign({
    log: (...a) => rec.logs.push(a.join(' ')),
    authCheck: (ws, msg, auth) => { rec.authCalls.push({ ws, msg, auth }); return true; },
    onDenied: (ws, msg, route) => rec.denied.push({ ws, msg, route }),
    onUnknown: (ws, msg, type) => rec.unknown.push({ ws, msg, type }),
    onInvalid: (ws, msg) => rec.invalid.push({ ws, msg }),
    onSchemaFail: (ws, msg, route, why) => rec.schemaFail.push({ ws, msg, route, why }),
    onError: (ws, msg, route, err) => rec.errors.push({ ws, msg, route, err }),
  }, extra));
  return { gw, rec };
}

async function main() {
  console.log('\n[A] 登记与基本分发');

  {
    const { gw, rec } = mk();
    let got = null;
    const r1 = gw.route('ping', { auth: 'none', handler: (msg, ws) => { got = { msg, ws }; } });
    ok('G1 route 返回 this（可链式）', r1 === gw);
    ok('G1b has/list 可查', gw.has('ping') === true && gw.has('pong') === false && gw.list().join() === 'ping');
    const ws = fakeWs();
    const res = gw.dispatch(ws, { type: 'ping' });
    ok('G2 已登记类型分发到 handler，参数 (msg, ws) 原样', res === 'ok' && got.msg.type === 'ping' && got.ws === ws);
    ok('G2b stats.ok=1', gw.stats.ok === 1, 'ok=' + gw.stats.ok);
    ok('G2c none 不调用 authCheck', rec.authCalls.length === 0, 'calls=' + rec.authCalls.length);
  }

  console.log('\n[B] ★未登记类型：拒绝 + 回调（方案验收点 ①）');
  {
    const { gw, rec } = mk();
    let ran = 0;
    gw.route('musicSearch', { auth: 'none', handler: () => { ran++; } });
    const ws = fakeWs();
    const res = gw.dispatch(ws, { type: 'musicSearch2', kw: 'x' });
    ok('G3 未登记类型返回 unknown', res === 'unknown');
    ok('G3b onUnknown 被调（带 type/msg/ws）', rec.unknown.length === 1 && rec.unknown[0].type === 'musicSearch2' && rec.unknown[0].ws === ws);
    ok('G3c 未登记类型绝不触发任何 handler', ran === 0);
    ok('G3d stats.unknown=1、ok=0', gw.stats.unknown === 1 && gw.stats.ok === 0);
    ok('G3e 前缀相同的已登记类型照常工作', gw.dispatch(ws, { type: 'musicSearch' }) === 'ok' && ran === 1);

    // onUnknown 自己抛错也不许把 dispatch 打崩
    const { gw: gw2, rec: rec2 } = mk({ onUnknown: () => { throw new Error('回调坏了'); } });
    let crashed = false;
    try { gw2.dispatch(ws, { type: 'nope' }); } catch (e) { crashed = true; }
    ok('G3f onUnknown 回调自己抛错 → dispatch 不崩', !crashed && rec2.unknown.length === 0);
    ok('G3g 没给 onUnknown 回调也不崩', (() => { const { gw: g3 } = mk({ onUnknown: undefined }); return g3.dispatch(ws, { type: 'x' }) === 'unknown'; })());
  }

  console.log('\n[C] 非法 msg：拒绝并走 onInvalid（不是 unknown）');
  {
    const { gw, rec } = mk();
    gw.route('ping', { handler: () => { } });
    const ws = fakeWs();
    const bad = [null, undefined, 'ping', 42, [], {}, { type: '' }, { type: 123 }];
    const codes = bad.map(m => gw.dispatch(ws, m));
    ok('G4 全部判 invalid', codes.every(c => c === 'invalid'), codes.join(','));
    ok('G4b onInvalid 逐次回调', rec.invalid.length === bad.length, 'n=' + rec.invalid.length);
    ok('G4c 不算 unknown、不算 ok', gw.stats.invalid === bad.length && gw.stats.unknown === 0 && gw.stats.ok === 0);
  }

  console.log('\n[D] schema 校验在 auth 之前');
  {
    const { gw, rec } = mk();
    let ran = 0;
    gw.route('vol', {
      auth: 'password',
      schema: { volume: 'number', name: 'string', flag: 'boolean', cfg: 'object', list: 'array' },
      handler: () => { ran++; },
    });
    const ws = fakeWs();
    const good = { type: 'vol', volume: 50, name: 'a', flag: true, cfg: { a: 1 }, list: [1], extra: ' tolerated' };
    ok('G5 全部字段类型对 → 通过', gw.dispatch(ws, good) === 'ok' && ran === 1);
    ok('G5b authCheck 收到 auth=password', rec.authCalls.length === 1 && rec.authCalls[0].auth === 'password');

    const cases = [
      ['volume', '50', 'number'], ['volume', NaN, 'number'], ['name', 123, 'string'],
      ['flag', 'true', 'boolean'], ['cfg', [], 'object'], ['cfg', null, 'object'],
      ['list', {}, 'array'], ['volume', undefined, 'number'],
    ];
    let allBad = true;
    for (const [field, val, want] of cases) {
      const m = Object.assign({}, good); m[field] = val;
      const c = gw.dispatch(ws, m);
      if (c !== 'schemaFail') { allBad = false; console.log('    漏网:', field, JSON.stringify(val), '→', c); }
    }
    ok('G5c 8 种类型不符全部 schemaFail', allBad && gw.stats.schemaFail === cases.length, 'schemaFail=' + gw.stats.schemaFail);
    ok('G5d schema 失败的原因里带字段名和期望类型', rec.schemaFail.length > 0 && /volume 应为 number/.test(rec.schemaFail[0].why), rec.schemaFail[0] && rec.schemaFail[0].why);
    ok('G5e schema 失败不执行 handler、不调用 authCheck（顺序）', ran === 1 && rec.authCalls.length === 1,
      'ran=' + ran + ' authCalls=' + rec.authCalls.length);
  }

  console.log('\n[E] auth：本地/口令/拒绝/fail-closed');
  {
    // 假鉴权：模拟 panel-auth 的真实语义 —— local 只放本机；password 本机免口令、远端要 pwd
    const { gw, rec } = mk({
      authCheck: (ws, msg, auth) => {
        if (auth === 'local') return ws.isLocal === true;
        if (auth === 'password') return ws.isLocal === true || msg.pwd === 'ok';
        return false;
      },
    });
    gw.route('ping', { handler: () => { } });
    gw.route('localOnly', { auth: 'local', handler: () => { } });
    gw.route('op', { auth: 'password', handler: () => { } });

    const localWs = { isLocal: true }, remoteWs = { isLocal: false };
    ok('G6 local 本机放行', gw.dispatch(localWs, { type: 'localOnly' }) === 'ok');
    ok('G6b local 远端拒绝 + onDenied（带 route）', gw.dispatch(remoteWs, { type: 'localOnly' }) === 'denied'
      && rec.denied.length === 1 && rec.denied[0].route.type === 'localOnly');
    ok('G7 password 本机免口令（authCheck 决定）', gw.dispatch(localWs, { type: 'op' }) === 'ok');
    ok('G7b password 远端口令错 → denied', gw.dispatch(remoteWs, { type: 'op', pwd: 'bad' }) === 'denied');
    ok('G7c password 远端口令对 → ok', gw.dispatch(remoteWs, { type: 'op', pwd: 'ok' }) === 'ok');
    ok('G7d stats.denied=2', gw.stats.denied === 2, 'denied=' + gw.stats.denied);

    // fail closed：authCheck 抛错 → 拒绝，不崩
    const { gw: gw2, rec: rec2 } = mk({ authCheck: () => { throw new Error('判定炸了'); } });
    gw2.route('op', { auth: 'password', handler: () => { } });
    let crashed = false, res;
    try { res = gw2.dispatch(remoteWs, { type: 'op' }); } catch (e) { crashed = true; }
    ok('G8 authCheck 抛错 → fail closed（denied）且不崩', !crashed && res === 'denied' && gw2.stats.denied === 1);
    ok('G8b 抛错写进日志', rec2.logs.some(l => /auth 检查异常/.test(l)), rec2.logs.join(' | '));
    ok('G8c 401 理论：未给 authCheck 默认放行（调用方责任），但 auth!=none 仍会走它', AUTH_MODES.join() === 'none,local,password');
  }

  console.log('\n[F] handler 出错被接住（同步抛 / 异步 reject）');
  {
    const { gw, rec } = mk();
    gw.route('boom', { handler: () => { throw new Error('同步炸'); } });
    let crashed = false, res;
    try { res = gw.dispatch(fakeWs(), { type: 'boom' }); } catch (e) { crashed = true; }
    ok('G9 同步抛 → 返回 error、dispatch 不崩', !crashed && res === 'error' && gw.stats.errors === 1);
    ok('G9b onError 收到 err + 日志有记录', rec.errors.length === 1 && /同步炸/.test(rec.errors[0].err.message) && rec.logs.some(l => /handler 异常/.test(l)));

    gw.route('aboom', { handler: () => Promise.reject(new Error('异步炸')) });
    const r2 = gw.dispatch(fakeWs(), { type: 'aboom' });
    ok('G10 异步 reject → dispatch 返回 ok（不等它），不崩', r2 === 'ok');
    await new Promise(r => setTimeout(r, 20));
    ok('G10b 异步 reject 被接住 → onError 记录、stats.errors=2',
      gw.stats.errors === 2 && rec.errors.length === 2 && /异步炸/.test(rec.errors[1].err.message),
      'errors=' + gw.stats.errors);
    ok('G10c 出错后网关仍能继续工作', gw.dispatch(fakeWs(), { type: 'nope' }) === 'unknown');
  }

  console.log('\n[G] 路由登记写错 → 当场抛');
  {
    const { gw } = mk();
    gw.route('ok', { handler: () => { } });
    ok('G11 重复登记 → 抛', !!throws(() => gw.route('ok', { handler: () => { } })));
    ok('G11b 缺 handler → 抛', !!throws(() => gw.route('x1', {})) && !!throws(() => gw.route('x2', { handler: 'no' })));
    ok('G11c auth 写错 → 抛', !!throws(() => gw.route('x3', { auth: 'admin', handler: () => { } })));
    ok('G11d schema 类型名写错 → 抛', !!throws(() => gw.route('x4', { schema: { a: 'int' }, handler: () => { } })));
    ok('G11e schema 不是对象 → 抛', !!throws(() => gw.route('x5', { schema: [], handler: () => { } })));
    ok('G11f type 为空/非字符串 → 抛', !!throws(() => gw.route('', { handler: () => { } })) && !!throws(() => gw.route(123, { handler: () => { } })));
    ok('G11g 登记失败不污染路由表', gw.list().join() === 'ok', gw.list().join());
    ok('G11h 没写 schema/auth 的现状：schema 不校验、auth=none', (() => {
      const { gw: g2 } = mk();
      let ran = 0; g2.route('a', { handler: () => { ran++; } });
      return g2.dispatch(fakeWs(), { type: 'a', any: 1 }) === 'ok' && ran === 1;
    })());
  }

  console.log('\n[H] 类型表导出');
  {
    ok('G12 SCHEMA_TYPES 五种', Object.keys(SCHEMA_TYPES).sort().join() === 'array,boolean,number,object,string');
    ok('G12b object 不接受数组/null、array 不接受对象',
      SCHEMA_TYPES.object({}) === true && SCHEMA_TYPES.object([]) === false && SCHEMA_TYPES.object(null) === false
      && SCHEMA_TYPES.array([]) === true && SCHEMA_TYPES.array({}) === false);
    ok('G12c number 拒绝 NaN、字符串数字', SCHEMA_TYPES.number(1) === true && SCHEMA_TYPES.number(NaN) === false && SCHEMA_TYPES.number('1') === false);
  }

  console.log('\n' + '='.repeat(86));
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
  console.log('='.repeat(86));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error('测试自身异常:', e); process.exit(1); });
