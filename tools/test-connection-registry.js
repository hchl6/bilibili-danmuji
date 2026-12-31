'use strict';

/**
 * 测试：P1-2 ConnectionRegistry（lib/connection-registry.js）
 *
 * 纯单元 —— 假 ws（只需要 readyState）。要守住的几条：
 *   ① 只有 `panel` 算"还有人盯着"；`display`（OBS 浏览器源 / 透明窗）不算
 *   ② 认不出身份的 role 必须当 panel（保守兜底 —— 宁可多算一个，也别误判"没人"去关服务）
 *   ③ 活着的判据是 readyState===OPEN：僵尸连接（浏览器崩了还没收到 close）不算活
 *   ④ otherPanel(ws) 按**对象身份**排除自己，不是按 role 排除
 *   ⑤ 空值/垃圾输入不抛、不登记（日志里有心跳会疯狂 terminate，登记处不能自己先崩）
 */

const path = require('path');
const { ConnectionRegistry, WS_OPEN } = require(path.join(__dirname, '..', 'lib', 'connection-registry.js'));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  \u2713 ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + n + '  [' + (d || '断言失败') + ']'); }
};

// 假 ws：只需要 readyState。1=OPEN 3=CLOSED（与 ws 库一致）
const fakeWs = (state = 1) => ({ readyState: state });

function main() {
  console.log('\n[A] 空表与基本登记');

  {
    const reg = new ConnectionRegistry();
    ok('R1 空注册表 anyPanel=false', reg.anyPanel() === false);
    ok('R1b 空注册表 size=0、panels 空', reg.size === 0 && reg.panels.length === 0 && reg.displays.length === 0);
    ok('R1c WS_OPEN 常量 = 1（与 ws 的 WebSocket.OPEN 一致）', WS_OPEN === 1);

    const a = fakeWs();
    const e = reg.add(a, 'panel', 'query');
    ok('R2 panel 登记成功 → anyPanel=true', reg.anyPanel() === true && reg.size === 1);
    ok('R2b 返回 entry 带 role/via', e && e.role === 'panel' && e.via === 'query' && e.ws === a);
    ok('R2c panels=1、displays=0', reg.panels.length === 1 && reg.displays.length === 0);

    // 同一 ws 重复 add = 覆盖，不重复计数
    reg.add(a, 'panel', 'query');
    reg.add(a, 'panel', 'query');
    ok('R3 同一 ws 重复 add 不重复计数', reg.size === 1 && reg.panels.length === 1);
  }

  console.log('\n[B] display 不算"还有人盯着"（OBS 小窗/透明窗）');

  {
    const reg = new ConnectionRegistry();
    const d = fakeWs();
    reg.add(d, 'display', 'ua');
    ok('R4 只有 display 连着 → anyPanel=false', reg.anyPanel() === false);
    ok('R4b displays 能查到它', reg.displays.length === 1 && reg.panels.length === 0);

    const p = fakeWs();
    reg.add(p, 'panel', 'query');
    ok('R5 panel + display 并存 → anyPanel=true、panels 只数 panel',
      reg.anyPanel() === true && reg.panels.length === 1 && reg.displays.length === 1);
    ok('R5b otherPanel(display) = true（别的 panel 还连着）', reg.otherPanel(d) === true);
  }

  console.log('\n[C] otherPanel 按对象身份排除自己');

  {
    const reg = new ConnectionRegistry();
    const a = fakeWs();
    reg.add(a, 'panel');
    ok('R6 只有一个 panel → otherPanel(自己)=false', reg.otherPanel(a) === false);
    ok('R6b 但 anyPanel=true', reg.anyPanel() === true);

    const b = fakeWs();
    reg.add(b, 'panel');
    ok('R7 两个 panel → otherPanel(a)=true、otherPanel(b)=true',
      reg.otherPanel(a) === true && reg.otherPanel(b) === true);

    reg.remove(a);
    ok('R8 移除 a 后 otherPanel(b)=false、anyPanel=true（b 还在）',
      reg.otherPanel(b) === false && reg.anyPanel() === true);
    reg.remove(b);
    ok('R8b 移除最后一个 panel → anyPanel=false', reg.anyPanel() === false && reg.size === 0);
  }

  console.log('\n[D] 活着的判据是 readyState===OPEN');

  {
    const reg = new ConnectionRegistry();
    const dead = fakeWs(3);   // CLOSED，还没被 remove（close 回调还没跑完/心跳 terminate 后）
    reg.add(dead, 'panel');
    ok('R9 登记着但 readyState=CLOSED → anyPanel=false（不算活）', reg.anyPanel() === false && reg.panels.length === 0);
    ok('R9b 但 size 仍=1（没摘除就是没摘除，靠 close 回调摘）', reg.size === 1);

    const connecting = fakeWs(0);   // CONNECTING
    reg.add(connecting, 'panel');
    ok('R9c readyState=CONNECTING 也不算活', reg.anyPanel() === false);

    const alive = fakeWs(1);
    reg.add(alive, 'panel');
    ok('R9d 来了一个 OPEN 的 panel → anyPanel=true', reg.anyPanel() === true);

    // 僵尸清理模拟：心跳 terminate 后 readyState 变 CLOSED，即便 close 尚未摘除也不该阻塞退出判定
    alive.readyState = 3;
    ok('R9e 最后一个 panel 掉线（readyState→CLOSED）→ anyPanel=false', reg.anyPanel() === false);

    ok('R9f otherPanel 同样只认 OPEN',
      (() => {
        const r2 = new ConnectionRegistry();
        const x = fakeWs(1), y = fakeWs(3);
        r2.add(x, 'panel'); r2.add(y, 'panel');
        return r2.otherPanel(x) === false;   // y 是 CLOSED，不算
      })());
  }

  console.log('\n[E] 身份兜底与垃圾输入');

  {
    const reg = new ConnectionRegistry();
    const unknown = fakeWs();
    const e = reg.add(unknown, undefined);
    ok('R10 缺省 role → 当 panel（保守）', e.role === 'panel' && reg.anyPanel() === true);

    const weird = fakeWs();
    reg.add(weird, 'viewer');
    ok('R10b 未知 role → 当 panel（保守）', reg.panels.length === 2);

    const before = reg.size;
    const r1 = reg.add(null, 'panel');
    const r2 = reg.add(undefined, 'panel');
    const r3 = reg.add('not-a-ws', 'panel');
    ok('R11 空值/非对象 → 不抛、不登记、返回 null',
      r1 === null && r2 === null && r3 === null && reg.size === before, 'size=' + reg.size);
    ok('R11b rejected 统计有记', reg.stats.rejected === 3, 'rejected=' + reg.stats.rejected);
    ok('R11c remove 不存在的 ws → false 不抛', reg.remove(fakeWs()) === false && reg.remove(null) === false);
  }

  console.log('\n[F] 场景仿真：2 panel + 2 display 陆续断开（少爷的现场）');

  {
    const reg = new ConnectionRegistry();
    const p1 = fakeWs(), p2 = fakeWs(), d1 = fakeWs(), d2 = fakeWs();
    reg.add(p1, 'panel'); reg.add(p2, 'panel'); reg.add(d1, 'display'); reg.add(d2, 'display');

    // 断 p1 → 还有 p2
    reg.remove(p1);
    ok('R12a 断一个 panel 还有另一个 → 判定"仍有面板"（保持运行）', reg.anyPanel() === true);
    // 断 p2 → 只剩 display
    reg.remove(p2);
    ok('R12b 所有 panel 都没了、只剩 display → 判定"没人了"（该全停）', reg.anyPanel() === false);
    ok('R12c 此时 display 仍活着（没被误摘）', reg.displays.length === 2 && reg.size === 2);
    // 断 d1、d2 清场
    reg.remove(d1); reg.remove(d2);
    ok('R12d 清场后 size=0', reg.size === 0);
    ok('R12e stats 计数正确', reg.stats.added === 4 && reg.stats.removed === 4,
      'added=' + reg.stats.added + ' removed=' + reg.stats.removed);
  }

  console.log('\n' + '='.repeat(86));
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
  console.log('='.repeat(86));
  process.exit(fail === 0 ? 0 : 1);
}

main();
