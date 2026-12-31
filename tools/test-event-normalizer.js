'use strict';

/**
 * 测试：P2-2 EventNormalizer（lib/event-normalizer.js）单元
 * 重点：
 *   ① 弹幕三来源（ws / history / debug）同一出口；dedupeKey / antispamKey 在这里算好（与旧 shouldSpeak 口径一致）
 *   ② ★验收点②★ 同一进场（INTERACT_WORD·V2 vs ENTRY_EFFECT）从两条通道到达 → 第 2 条返回 null 被丢弃
 *   ③ 同名不同 uid 的两个人不误杀；窗口过期后允许再次进场；关注/分享不参与判重
 *   ④ seen 是会话级 Map（session.enterSeen）→ dispose 换新 Map 就自动"失忆"
 */

const path = require('path');
const { EventNormalizer, timelineToSec, keyName, DEFAULT_ENTER_WINDOW_MS } = require(path.join(__dirname, '..', 'lib', 'event-normalizer.js'));

let pass = 0, fail = 0;
const ok = (n, c, d) => {
  if (c) { pass++; console.log('  \u2713 ' + n + (d ? '  [' + d + ']' : '')); }
  else { fail++; console.log('  \u2717 ' + n + '  [' + (d || '断言失败') + ']'); }
};

function main() {
  let clock = 100000;
  const mk = (win) => new EventNormalizer({ now: () => clock, enterWindowMs: win });
  const n = mk(3000);
  let seen = new Map();

  // ==================== A 非法 & 基本 ====================
  console.log('\n[A] 非法输入 / 基本归一化');
  {
    const bad = [null, undefined, 'str', 42, {}, { type: '' }, { type: 123 }];
    const codes = bad.map(b => n.normalize(b, seen));
    ok('N1 非法输入全部返回 null（rejected）', codes.every(c => c === null) && n.stats.rejected === bad.length, 'rejected=' + n.stats.rejected);

    const u = n.normalize({ type: 'weirdNewType', foo: 1 }, seen);
    ok('N2 未知 type 透传（不吞），kind=type、source 默认 ws',
      u && u.kind === 'weirdNewType' && u.source === 'ws' && u.foo === 1 && u.dedupeKey === '');

    const t1 = n.normalize({ type: 'online', count: 5, ts: 12345 }, seen);
    ok('N3 保留原始 ts；缺 ts 用 now()', t1.ts === 12345 && n.normalize({ type: 'online', count: 5 }, seen).ts === clock);
    const d1 = n.normalize({ type: 'online', count: 5, source: 'debug' }, seen);
    ok('N3b 已带 source 的保留（debug）', d1.source === 'debug' && d1.kind === 'online');
  }

  // ==================== B 弹幕三来源 ====================
  console.log('\n[B] 弹幕：ws / history / debug 同一出口');
  {
    const ev = n.normalize({ type: 'danmaku', uid: 77, uname: '观众A', text: '你好', time: 1700000123, isAdmin: true, hasMedal: false }, seen);
    ok('N4 ws 弹幕 → kind=danmaku、source=ws、原字段保留',
      ev.kind === 'danmaku' && ev.source === 'ws' && ev.uid === 77 && ev.text === '你好' && ev.isAdmin === true && ev.hasMedal === false);
    ok('N4b dedupeKey = text|sendtime（双通道口径）、antispamKey = text|uid',
      ev.dedupeKey === '你好|1700000123' && ev.antispamKey === '你好|77', ev.dedupeKey + ' / ' + ev.antispamKey);

    const e2 = n.normalize({ type: 'danmaku', uid: 77, uname: 'A', text: '没时间戳' }, seen);
    ok('N5 无 time → dedupeKey 为空（不做双通道去重），antispamKey 照算',
      e2.dedupeKey === '' && e2.antispamKey === '没时间戳|77', JSON.stringify({ d: e2.dedupeKey, a: e2.antispamKey }));
    const e3 = n.normalize({ type: 'danmaku', uname: 'A', text: '无uid无time' }, seen);
    ok('N5b 无 uid 无 time → 两个 key 都为空', e3.dedupeKey === '' && e3.antispamKey === '');

    const wantSec = Math.floor(new Date('2026/08/28 16:43:06').getTime() / 1000);
    const h = n.normalize({ source: 'history', item: { uid: 5, nickname: '历史君', text: '补漏弹幕', timeline: '2026-08-28 16:43:06' } }, seen);
    ok('N6 history 原始条目 → 统一 danmaku 事件（timeline→秒 在归一化层做）',
      h.type === 'danmaku' && h.kind === 'danmaku' && h.source === 'history' && h.uname === '历史君'
      && h.text === '补漏弹幕' && h.time === wantSec && h.ts === clock, 'time=' + h.time);
    ok('N6b history 的 dedupeKey 与 ws 同一条弹幕能对上（同 text+sendtime）',
      h.dedupeKey === ('补漏弹幕|' + wantSec) && h.antispamKey === '补漏弹幕|5', h.dedupeKey);

    const h2 = n.normalize({ source: 'history', item: { uid: 6, text: '无昵称', timeline: '' } }, seen);
    ok('N7 history 缺昵称 → 观众；无 timeline → time=0、dedupeKey 为空',
      h2.uname === '观众' && h2.time === 0 && h2.dedupeKey === '' && h2.antispamKey === '无昵称|6');

    ok('N8 timelineToSec 处理坏值不抛', timelineToSec('') === 0 && timelineToSec(null) === 0 && timelineToSec('not-a-date') === 0);
    ok('N8b keyName 与 cleanName 同口径（剥 <% %> 与标签）', keyName('<%花花%>') === '花花' && keyName('<font>ab</font>') === 'ab');
  }

  // ==================== C 进场双通道（验收点②） ====================
  console.log('\n[C] ★进场双通道判重（验收点②）★');
  {
    const a = mk(3000); seen = new Map();
    const e1 = a.normalize({ type: 'enter', uid: 501, uname: '小明', msgType: 1 }, seen);
    ok('N9 普通进场 → kind=enter、dedupeKey=enter:uid:501', e1.kind === 'enter' && e1.dedupeKey === 'enter:uid:501');
    ok('N9b 同时记下 uid 与 name 两把 key（另一通道拿任意一把都能撞上）',
      seen.has('enter:uid:501') && seen.has('enter:name:小明') && seen.size === 2);

    const dup1 = a.normalize({ type: 'enter', uid: 501, uname: '小明', msgType: 1 }, seen);
    ok('N10 同一 uid 同窗口内第二次 → null（丢弃）且计入 droppedDuplicate',
      dup1 === null && a.stats.droppedDuplicate === 1);

    // 两通道：INTERACT_WORD_V2 先 → ENTRY_EFFECT 后（effect 只有昵称、没 uid）
    const a2 = mk(3000);
    // 对照：换一张**新** seen（等于上一场会话的残留不会影响）→ 不判重
    const freshSeenEff = a2.normalize({ type: 'effect_enter', uname: '双通道对照', text: 'x 来了' }, new Map());
    ok('（对照）换一张新 seen 不判重 → effect_enter 照常产出', freshSeenEff && freshSeenEff.kind === 'enter');
    const effInSameSeen = (() => {
      const s = new Map();
      const x = a2.normalize({ type: 'enter', uid: 502, uname: '双通道甲', msgType: 1 }, s);
      const y = a2.normalize({ type: 'effect_enter', uname: '双通道甲', text: '双通道甲 来了' }, s);
      return { x, y };
    })();
    ok('N11 ★enter 先到 → 同 seen 的 effect_enter 被丢弃（双通道只留一条）★',
      effInSameSeen.x && effInSameSeen.y === null, 'y=' + effInSameSeen.y);

    // 反向：ENTRY_EFFECT 先到（无 uid）→ INTERACT_WORD_V2 后到
    const rev = (() => {
      const nn = mk(3000), s = new Map();
      const y1 = nn.normalize({ type: 'effect_enter', uname: '双通道乙', text: '双通道乙 来了' }, s);
      const y2 = nn.normalize({ type: 'enter', uid: 503, uname: '双通道乙', msgType: 1 }, s);
      return { y1, y2 };
    })();
    ok('N11b ★effect_enter 先到 → 后到的 enter 被丢弃（反向也挡住）★',
      rev.y1 && rev.y1.type === 'effect_enter' && rev.y1.kind === 'enter' && rev.y2 === null);
    ok('N11c effect_enter 保留旧 type（面板/弹幕窗显示文案不用改）而 kind 已归一为 enter',
      rev.y1.type === 'effect_enter' && rev.y1.kind === 'enter');

    // 同名不同 uid 的两个人不误杀
    const same = (() => {
      const nn = mk(3000), s = new Map();
      const p1 = nn.normalize({ type: 'enter', uid: 601, uname: '同名观众', msgType: 1 }, s);
      const p2 = nn.normalize({ type: 'enter', uid: 602, uname: '同名观众', msgType: 1 }, s);
      const p3 = nn.normalize({ type: 'enter', uid: 603, uname: '同名观众', msgType: 1 }, s);
      return { p1, p2, p3 };
    })();
    ok('N12 ★同名但 uid 不同 → 不算重复（两个人），第三个也放行★',
      !!same.p1 && !!same.p2 && !!same.p3, [same.p1, same.p2, same.p3].map(x => x ? 'ok' : 'null').join(','));

    // 无 uid 的 effect_enter 撞上已知 uid 的同名 enter → 仍判重
    const bridge = (() => {
      const nn = mk(3000), s = new Map();
      nn.normalize({ type: 'enter', uid: 601, uname: '桥接甲', msgType: 1 }, s);
      return nn.normalize({ type: 'effect_enter', uname: '桥接甲' }, s);
    })();
    ok('N12b effect_enter（无 uid）撞同名 enter → 判重丢弃', bridge === null);

    // 昵称带包装符也能桥接
    const wrap = (() => {
      const nn = mk(3000), s = new Map();
      nn.normalize({ type: 'enter', uid: 604, uname: '<%花花%>', msgType: 1 }, s);
      return nn.normalize({ type: 'effect_enter', uname: '花花' }, s);
    })();
    ok('N12c 昵称 <%花花%> vs 花花 也能桥接判重', wrap === null);

    // 窗口过期
    const exp = (() => {
      const nn = mk(3000), s = new Map();
      const x1 = nn.normalize({ type: 'enter', uid: 701, uname: '过期测试', msgType: 1 }, s);
      clock += 2999;
      const x2 = nn.normalize({ type: 'effect_enter', uname: '过期测试' }, s);
      clock += 2;   // 共 3001 > 窗口
      const x3 = nn.normalize({ type: 'effect_enter', uname: '过期测试' }, s);
      return { x1, x2, x3 };
    })();
    ok('N13 2999ms 内判重；超过 3000ms 窗口放行', !!exp.x1 && exp.x2 === null && !!exp.x3, 'x2=' + exp.x2 + ' x3=' + (exp.x3 ? 'ok' : 'null'));

    // 关注 / 分享不判重、不进 enter 判重表
    const fol = (() => {
      const nn = mk(3000), s = new Map();
      const f1 = nn.normalize({ type: 'enter', uid: 801, uname: '关注者', msgType: 2 }, s);
      const f2 = nn.normalize({ type: 'enter', uid: 801, uname: '关注者', msgType: 2 }, s);
      return { f1, f2, seenSize: s.size };
    })();
    ok('N14 关注（msgType=2）→ kind=follow，不判重、不碰进场 seen 表',
      fol.f1.kind === 'follow' && fol.f1.dedupeKey === 'follow:801' && !!fol.f2 && fol.seenSize === 0);
    const sh = mk(3000).normalize({ type: 'enter', uid: 802, uname: '分享者', msgType: 3 }, new Map());
    ok('N15 分享（msgType=3）→ kind=share', sh.kind === 'share' && sh.dedupeKey === 'share:802');

    const noid = (() => {
      const nn = mk(3000), s = new Map();
      const x1 = nn.normalize({ type: 'enter' }, s);
      const x2 = nn.normalize({ type: 'enter' }, s);
      return { x1, x2, seenSize: s.size };
    })();
    ok('N16 无 uid 无昵称的进场无法判重 → 照常放行两条（不吞正常进场）',
      !!noid.x1 && !!noid.x2 && noid.x1.dedupeKey === '' && noid.seenSize === 0);

    ok('N17 不传 seen → 不判重（照常放行）',
      (() => { const nn = mk(3000); return !!nn.normalize({ type: 'enter', uid: 901, uname: '无表' }, undefined) && !!nn.normalize({ type: 'enter', uid: 901, uname: '无表' }, undefined); })());

    ok('N18 默认窗口常量 = 3000ms', DEFAULT_ENTER_WINDOW_MS === 3000);
  }

  // ==================== D 礼物 / 其他 ====================
  console.log('\n[D] 礼物与其它事件 kind / key');
  {
    const g1 = n.normalize({ type: 'gift', uid: 11, uname: '老板', giftName: '小心心', num: 3, total: 0.1 }, seen);
    ok('N19 礼物 → kind=gift，dedupeKey=uid|giftName（bufferGift 直接拿来当连击 key）',
      g1.kind === 'gift' && g1.dedupeKey === '11|小心心' && g1.num === 3);
    const g2 = n.normalize({ type: 'gift', uname: '没uid老板', giftName: '辣条' }, seen);
    ok('N19b 礼物无 uid → 用 uname 拼 key', g2.dedupeKey === '没uid老板|辣条');

    const kinds = [
      ['superchat', 'superchat'], ['welcome', 'guard'], ['guard', 'guard'],
      ['like_click', 'like'], ['like_update', 'like'], ['watched', 'watched'], ['online', 'online'],
    ].map(([type, want]) => {
      const e = n.normalize({ type, xx: 1 }, seen);
      return { type, want, got: e.kind, key: e.dedupeKey };
    });
    const badKind = kinds.filter(k => k.got !== k.want);
    ok('N20 其它事件 kind 映射正确且 dedupeKey 为空', badKind.length === 0, badKind.map(b => b.type).join(',') || kinds.map(k => k.type + '→' + k.got).join(' '));
  }

  // ==================== E seen 清理 & 统计 ====================
  console.log('\n[E] seen 清理与统计');
  {
    const nn = mk(3000), s = new Map();
    clock = 500000;
    for (let i = 0; i < 40; i++) nn.normalize({ type: 'enter', uid: 5000 + i, uname: '批' + i, msgType: 1 }, s);
    ok('N21 40 个不同观众 → 80 把 key（fresh 时 pruning 不删有效项）', s.size === 80, 'size=' + s.size);
    clock += 3001;
    nn.normalize({ type: 'enter', uid: 9999, uname: '新来的', msgType: 1 }, s);
    ok('N22 窗口过期后新进场触发清理 → 旧 key 被清掉', s.size <= 4 && !s.has('enter:uid:5000'), 'size=' + s.size);

    const before = nn.stats.normalized;
    nn.normalize({ type: 'danmaku', uid: 1, uname: 'a', text: 'x' }, s);
    ok('N23 stats.normalized 计数递增', nn.stats.normalized === before + 1);
    ok('N24 stats 字段齐全', ['normalized', 'droppedDuplicate', 'rejected', 'fromHistory'].every(k => typeof nn.stats[k] === 'number'));
  }

  console.log('\n' + '='.repeat(86));
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
  console.log('='.repeat(86));
  process.exit(fail === 0 ? 0 : 1);
}

main();
