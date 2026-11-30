/**
 * 观众弹幕点歌 → 在线回落测试（v5.2+）
 * =================================================
 * 测的是 lib/music-command.js 的 add 分支在「本地歌库没命中」时的行为。
 *
 * ★这个功能最大的风险不是"找不找得到"，而是"会不会把弹幕链堵死"★
 * handleMusicCommand 里所有指令共用一条 musicCmdChain 串行链：
 *   musicCmdChain = musicCmdChain.then(() => musicCommand.run(...))
 * 如果 add 分支 await 一次几秒的联网下载，后面所有观众的点歌/切歌指令都会排队等它
 * —— 这跟当初"整条异步把普通弹幕全吞掉"是同一个坑。所以 C 组专门验"立刻返回"。
 *
 * 用法：node tools/test-dm-fallback.js
 */
'use strict';
const { createMusicCommand } = require('../lib/music-command');

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(50)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(50)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const LOCAL_TRACK = { id: 't1', path: '/x/测试歌 - 歌手.mp3', title: '测试歌 - 歌手', artist: '歌手' };

/**
 * 造一套运行环境
 * @param hasLocal   本地歌库能不能搜到
 * @param allow      点歌权限
 * @param withFallback 是否注入在线回落（注入 null 表示功能关闭时的原行为）
 * @param delay      回落耗时（毫秒，模拟联网下载）
 * @param result     回落返回什么
 * @param boom       回落是否抛异常
 */
function mk(o = {}) {
  const said = [], logs = [], enq = [], fbCalls = [];
  let fbDone = false;
  let searchCalls = 0;
  const svc = {
    search: () => { searchCalls++; return (o.hasLocal ? [LOCAL_TRACK] : []); },
    enqueueByTrack: (t, opt) => { enq.push({ t, opt }); return { ok: true, position: 2 }; },
    status: () => ({ current: null, size: 0, paused: false }),
  };
  const cmd = createMusicCommand({
    getService: () => svc,
    isAdmin: () => false,
    canOperate: async () => o.allow !== false,
    say: (t, k) => said.push({ t, k }),
    log: (...a) => logs.push(a.join(' ')),
    onOnlineFallback: o.withFallback === false ? undefined : async (kw, ev, admin) => {
      fbCalls.push({ kw, ev, admin });
      if (o.delay) await sleep(o.delay);
      fbDone = true;
      if (o.boom) throw new Error('boom');
      return o.result;
    },
    // 同步可用性：默认可用；canFallback:false 模拟"在线音源没开"
    canOnlineFallback: () => o.canFallback !== false,
    // 点歌来源：默认本地开；localOn:false 模拟"面板关掉本地歌库"
    isLocalEnabled: () => o.localOn !== false,
  });
  return { cmd, said, logs, enq, fbCalls, isFbDone: () => fbDone, searchCalls: () => searchCalls };
}

const runKw = async (env, kw, ev) => {
  const evt = ev || { text: '点歌 ' + kw, uid: 1001, uname: '观众A' };
  const m = env.cmd.match(evt);
  if (!m) throw new Error('match 没识别出点歌指令: ' + evt.text);
  return env.cmd.run(m, evt, () => {});
};
const saidHas = (env, sub) => env.said.some(s => String(s.t).includes(sub));

(async () => {
  console.log('='.repeat(76));
  console.log('观众弹幕点歌 → 在线回落测试（v5.2+）');
  console.log('='.repeat(76));

  // ============ A 回落关闭时保持原行为 ============
  console.log('\n[A] 没注入回落（功能关闭）→ 原行为不变');
  {
    const env = mk({ hasLocal: false, withFallback: false });
    await runKw(env, '冷门歌');
    check(saidHas(env, '没找到'), 'A1 说「没找到 xx 这歌」', env.said.map(s => s.t).join(' | '));
    check(env.fbCalls.length === 0, 'A2 没有触发任何回落');
    check(env.enq.length === 0, 'A3 没有入队');
  }

  // ============ B 回落开启时的反馈 ============
  console.log('\n[B] 注入回落 → 反馈与调用');
  {
    // 数据照真实歌库来：文件名是「歌手 - 歌名」，title 与 artist 能对上
    const env = mk({ hasLocal: false, result: { ok: true, position: 2, title: '某歌手 - 冷门歌', artist: '某歌手', from: 'lx-source' } });
    await runKw(env, '冷门歌');
    check(saidHas(env, '本地没有') && saidHas(env, '搜索歌曲中'),
      'B1 立刻说「本地没有，搜索歌曲中，xx」', env.said.map(s => s.t).join(' | '));
    check(env.fbCalls.length === 1, 'B2 回落被调用一次');
    check(env.fbCalls[0] && env.fbCalls[0].kw === '冷门歌', 'B3 回落收到正确关键词', env.fbCalls[0] && env.fbCalls[0].kw);
    check(env.fbCalls[0] && env.fbCalls[0].ev && env.fbCalls[0].ev.uname === '观众A', 'B4 回落拿到观众信息');
    await sleep(60);   // 等 fire-and-forget 链跑完
    // ★查最后一条★ 必须播"点歌成功 + 歌名"，而且不能带出歌手名。
    // 旧写法一律剥前半段，会把「歌名 - 歌手」格式剥成歌手名；而"干脆不剥"会让
    // 歌手名占满 12 字预算把歌名挤掉。正确做法是按 artist 字段判断哪半是歌手。
    const last = env.said[env.said.length - 1];
    check(last && String(last.t).includes('点歌成功') && String(last.t).includes('冷门歌')
      && !String(last.t).includes('某歌手') && String(last.t).includes('第2位'),
      'B5 成功补说「点歌成功，歌名，第2位」', last ? String(last.t) : '(没有播报)');
  }
  {
    const env = mk({ hasLocal: false, result: { ok: false, reason: '网上也没找到' } });
    await runKw(env, '根本不存在的歌');
    await sleep(60);
    check(saidHas(env, '网上也没找到'), 'B6 失败时说出原因', env.said.map(s => s.t).join(' | '));
  }
  {
    const env = mk({ hasLocal: false, result: null });
    await runKw(env, 'x');
    await sleep(60);
    check(saidHas(env, '没找到这歌'), 'B7 回落返回 null 时有兜底话术', env.said.map(s => s.t).join(' | '));
  }
  {
    const env = mk({ hasLocal: false, boom: true });
    await runKw(env, '会炸的歌');
    await sleep(80);
    check(env.logs.some(l => l.includes('在线回落异常')), 'B8 回落抛异常被捕获不崩', 
      env.logs.filter(l => l.includes('异常')).join(' | ').slice(0, 60));
  }

  {
    // ★B 站兜底时标题是视频标题，必须清洗成歌名才播★
    // 不清洗的话播报会是"点歌成功，【Hi-Res无损音质】｜《稻"，观众听不出是啥
    const env = mk({
      hasLocal: false,
      result: { ok: true, position: 3, title: "【𝐇𝐢-𝐑𝐞𝐬无损音质】｜《稻香》- 周杰伦 -'还记得你说家是唯一的城堡'", artist: '周杰伦' },
    });
    await runKw(env, '稻香 周杰伦');
    await sleep(60);
    const last = env.said[env.said.length - 1];
    check(last && String(last.t).includes('稻香') && !String(last.t).includes('无损')
      && !String(last.t).includes('《'),
      'B5b B 站标题靠《》提取歌名', last ? String(last.t) : '(没有播报)');
  }
  {
    const env = mk({
      hasLocal: false,
      result: { ok: true, position: 4, title: '【4K修复】周杰伦 - 晴天MV 2160P修复版', artist: '周杰伦' },
    });
    await runKw(env, '晴天 周杰伦');
    await sleep(60);
    const last = env.said[env.said.length - 1];
    check(last && String(last.t).includes('晴天') && !String(last.t).includes('4K'),
      'B5c 没书名号时先剥【】再按歌手剥离', last ? String(last.t) : '(没有播报)');
  }

  // ============ C ★核心★ 不许阻塞指令链 ============
  console.log('\n[C] ★核心★ 回落期间 run() 必须立刻返回（否则堵死整条弹幕链）');
  {
    const env = mk({ hasLocal: false, delay: 300, result: { ok: true, position: 1, title: '慢歌' } });
    const t0 = Date.now();
    await runKw(env, '慢歌');
    const el = Date.now() - t0;
    check(el < 100, 'C1 run() 立刻返回（回落要 300ms）', el + 'ms');
    check(env.isFbDone() === false, 'C2 回调当时还没跑完（确实是 fire-and-forget）');
    await sleep(400);
    check(env.isFbDone() === true, 'C3 之后回调正常完成');
    check(saidHas(env, '点歌成功'), 'C4 完成后仍会补播报');
  }
  {
    // 连续三条点歌：如果阻塞，总耗时会叠成 900ms
    const env = mk({ hasLocal: false, delay: 300, result: { ok: true, position: 1, title: 'x' } });
    const t0 = Date.now();
    await Promise.all([runKw(env, 'a'), runKw(env, 'b'), runKw(env, 'c')]);
    const el = Date.now() - t0;
    check(el < 120, 'C5 三条点歌并发不互相等待', el + 'ms（阻塞写法会是 900ms+）');
    await sleep(450);
    check(env.fbCalls.length === 3, 'C6 三条都各自触发了回落', env.fbCalls.map(c => c.kw).join(','));
  }

  // ============ D 不该触发回落的情况 ============
  console.log('\n[D] 这些情况不许触发联网搜索');
  {
    const env = mk({ hasLocal: true, result: { ok: true, position: 1, title: 'x' } });
    await runKw(env, '测试歌');
    check(env.fbCalls.length === 0, 'D1 本地命中 → 不联网', '');
    check(env.enq.length === 1, 'D2 本地命中 → 直接入队');
  }
  {
    const env = mk({ hasLocal: false, allow: false, result: { ok: true, position: 1, title: 'x' } });
    await runKw(env, '冷门歌');
    await sleep(60);
    check(env.fbCalls.length === 0, 'D3 没有点歌权限 → 不联网（否则谁都能触发下载）');
    check(saidHas(env, '没有点歌权限'), 'D4 明确告知没权限', env.said.map(s => s.t).join(' | '));
  }
  {
    const env = mk({ hasLocal: false, result: { ok: true, position: 1, title: 'x' } });
    await runKw(env, '');
    await sleep(60);
    check(env.fbCalls.length === 0, 'D5 空歌名 → 不联网');
  }
  {
    const env = mk({ hasLocal: false, result: { ok: true, position: 1, title: 'x' } });
    await runKw(env, '这是一个特别特别特别特别长的歌名肯定超限了');
    await sleep(60);
    check(env.fbCalls.length === 0, 'D6 歌名超长 → 不联网', '');
  }
  {
    // ★关键★ 在线音源没开时：行为必须完全退回改动前
    // 否则观众会先听到"本地没有，搜索歌曲中，xx"，紧跟着"在线音源没开" —— 多一条无意义朗读
    const env = mk({ hasLocal: false, canFallback: false, result: { ok: true, position: 1, title: 'x' } });
    await runKw(env, '冷门歌');
    await sleep(60);
    check(env.fbCalls.length === 0, 'D7 回落不可用 → 不联网');
    check(saidHas(env, '没找到'), 'D8 退回原话术「没找到xx这歌」', env.said.map(s => s.t).join(' | '));
    check(!saidHas(env, '搜索歌曲中'), 'D9 不说「搜索歌曲中」（避免多一条空播报）');
    check(env.said.length === 1, 'D10 全程只说一句', `${env.said.length} 句`);
  }

  // ============ E 本地 / 在线分开（v5.3，少爷 2026-11-27 要求）============
  // 「本地歌库」开关只决定**先不先搜本地**：
  //   开（默认）→ 先搜本地，没命中再走在线
  //   关        → 跳过本地，直接走在线
  // ★最容易写错的两处★
  //   ① 本地关的时候绝不能再调 svc.search（否则等于开关没生效），用 searchCalls 计数验
  //   ② 本地关的时候不能说"本地没有"——观众压根没指望本地，说了像系统在乱搜
  console.log('\n[E] 本地 / 在线分开（本地歌库开关）');

  // E1 本地开 + 命中 → 压根不联网
  {
    const env = mk({ hasLocal: true, localOn: true });
    await runKw(env, '测试歌');
    check(env.searchCalls() === 1, 'E1a 本地开 → 搜了一次本地', `${env.searchCalls()} 次`);
    check(env.enq.length === 1 && env.fbCalls.length === 0, 'E1b 本地命中 → 直接入队，不联网');
  }

  // E2 本地开 + 未命中 + 在线可用 → 老行为不变
  {
    const env = mk({ hasLocal: false, localOn: true, result: { ok: true, title: '冷门歌', artist: '某人', position: 1 } });
    await runKw(env, '冷门歌');
    check(env.searchCalls() === 1, 'E2a 本地开 → 搜了一次本地');
    check(saidHas(env, '本地没有，搜索歌曲中'), 'E2b 说「本地没有，搜索歌曲中」（老行为不变）',
      env.said.map(s => s.t).join(' | '));
    await sleep(20);
    check(env.fbCalls.length === 1, 'E2c 走了在线回落');
  }

  // E3 ★本地关 + 这首歌本地其实有★ → 必须跳过本地走在线（这条最能证明开关真生效）
  {
    const env = mk({ hasLocal: true, localOn: false, result: { ok: true, title: '测试歌', artist: '歌手', position: 3 } });
    await runKw(env, '测试歌');
    check(env.searchCalls() === 0, 'E3a 本地关 → 一次都没搜本地（哪怕歌本地有）', `search ${env.searchCalls()} 次`);
    await sleep(20);
    check(env.fbCalls.length === 1, 'E3b 直接走了在线回落');
    check(env.enq.length === 0, 'E3c 没有走本地入队那条路');
    check(!saidHas(env, '本地没有'), 'E3d 不说「本地没有」（本地是关的，说了像乱搜）',
      env.said.map(s => s.t).join(' | '));
    check(saidHas(env, '搜索歌曲中'), 'E3e 直接说「搜索歌曲中」', env.said.map(s => s.t).join(' | '));
    check(env.logs.some(l => l.includes('本地点歌已关闭')), 'E3f 日志标明"本地已关闭，直接在线搜索"');
  }

  // E4 本地关 + 本地也没有 → 同样直接在线
  {
    const env = mk({ hasLocal: false, localOn: false, result: { ok: true, title: '冷门歌', artist: '某人', position: 2 } });
    await runKw(env, '冷门歌');
    check(env.searchCalls() === 0, 'E4a 本地关 → 不搜本地');
    await sleep(20);
    check(env.fbCalls.length === 1, 'E4b 直接在线');
  }

  // E5 ★本地关 + 在线不可用 = 观众根本没地方点★ 不能说"没找到"
  {
    const env = mk({ hasLocal: false, localOn: false, canFallback: false });
    await runKw(env, '冷门歌');
    check(saidHas(env, '点歌暂时用不了'), 'E5a 说「点歌暂时用不了」而不是「没找到」',
      env.said.map(s => s.t).join(' | '));
    check(!saidHas(env, '没找到'), 'E5b 不说「没找到xx这歌」（压根没搜，说没找到是假话）');
    check(env.fbCalls.length === 0 && env.searchCalls() === 0, 'E5c 没搜本地也没联网');
    check(env.said.length === 1, 'E5d 只说一句', `${env.said.length} 句`);
    check(env.logs.some(l => l.includes('无处可去')), 'E5e 日志点明"本地已关闭且在线回落不可用"');
  }

  // E6 本地开 + 未命中 + 在线不可用 → 老行为「没找到xx这歌」
  {
    const env = mk({ hasLocal: false, localOn: true, canFallback: false });
    await runKw(env, '冷门歌');
    check(saidHas(env, '没找到'), 'E6a 本地开但在线不可用 → 仍是「没找到xx这歌」（老行为）',
      env.said.map(s => s.t).join(' | '));
    check(!saidHas(env, '点歌暂时用不了'), 'E6b 不说「点歌暂时用不了」（本地是开的，说法不能串）');
  }

  // E7 本地关 + 回落压根没注入（功能整体关掉）
  {
    const env = mk({ hasLocal: false, localOn: false, withFallback: false });
    await runKw(env, '冷门歌');
    check(saidHas(env, '点歌暂时用不了'), 'E7 回落没注入 + 本地关 → 「点歌暂时用不了」',
      env.said.map(s => s.t).join(' | '));
    check(env.enq.length === 0, 'E7b 没有误入队');
  }

  // ============ 汇总 ============
  console.log('\n' + '='.repeat(76));
  console.log(`结果：${PASS} 通过 / ${FAIL} 失败 / 共 ${PASS + FAIL}`);
  if (FAIL) console.log('失败用例：' + fails.join(' | '));
  else console.log('全部通过');
  console.log('='.repeat(76));
  process.exit(FAIL ? 1 : 0);
})().catch(e => {
  console.error('测试本身崩了:', (e && e.stack) || e);
  process.exit(2);
});
