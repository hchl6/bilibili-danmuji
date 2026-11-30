/**
 * B 站音源单元测试
 *
 * 覆盖两类：
 *   · 纯函数（时长解析、标签剥离）—— 不联网
 *   · 真实接口（搜索、取流）—— 联网，但只取流地址不下音频，不打带宽也不容易触发风控
 *
 * 用法：node tools/test-bili-music.js
 */
'use strict';
const path = require('path');
const { BiliMusic, durToSec, stripTag, titleMatches, isBadPick, matchRank,
  bracketNames, cleanSinger, singerCandidates, pickSinger, songFit, nameSimilar,
  parsePreferUps, upMatch, isPreferUp } = require('../lib/bili-music.js');

const PASS = [];
const FAIL = [];

// Node 的 console.log 不支持 %-46s 这类填充，只能自己 padEnd
function ok(name, detail = '') {
  PASS.push(name);
  console.log('  PASS  ' + name.padEnd(46) + ' ' + detail);
}
function ng(name, detail = '') {
  FAIL.push(name);
  console.log('  FAIL  ' + name.padEnd(46) + ' ' + detail);
}
function check(cond, name, detail = '') {
  cond ? ok(name, detail) : ng(name, detail);
}

(async () => {
  console.log('='.repeat(78));
  console.log('B 站音源单元测试');
  console.log('='.repeat(78));

  // ============ A 时长解析 ============
  console.log('\n[A] duration 解析（B 站给的是 mm:ss 字符串）');
  const cases = [
    ['4:30', 270], ['5:17', 317], ['0:15', 15], ['1:02:03', 3723],
    ['', 0], ['abc', 0], ['3:4', 184], ['10:00', 600],
  ];
  let aFail = 0;
  for (const [inp, want] of cases) {
    const got = durToSec(inp);
    if (got !== want) { aFail++; ng('A.' + inp, `期望 ${want} 实际 ${got}`); }
  }
  check(aFail === 0, 'A1 时长解析全部正确', cases.length + ' 个用例');
  check(durToSec(300) === 300, 'A2 数字原样返回');
  check(durToSec(null) === 0, 'A3 null → 0');

  // ============ B 标题标签剥离 ============
  console.log('\n[B] 搜索结果标题剥标签（B 站会用 <em> 高亮关键词）');
  check(stripTag('<em class="keyword">晴天</em> - 周杰伦') === '晴天 - 周杰伦',
    'B1 剥 <em> 标签');
  check(stripTag('Tom &amp; Jerry') === 'Tom & Jerry', 'B2 还原 &amp;');
  check(stripTag('他说&quot;你好&quot;') === '他说"你好"', 'B3 还原 &quot;');
  check(stripTag('') === '', 'B4 空串');
  check(stripTag(null) === '', 'B5 null');

  // ============ B2 歌名匹配 ============
  // 2026-11-20 复盘：D5 曾因「睛天」错别字假失败。B 站标题由 UP 主手写，
  // 错别字/加前后缀极常见，匹配刻意宽松（沾歌名或歌手任一即算），下面锁死口径。
  console.log('\n[B2] 标题匹配（宽松判定，测试直接复用模块函数）');
  const mt = [
    ['晴天 - 周杰伦', '晴天 周杰伦', true, '整串对上'],
    ['周杰伦《晴天》MV', '晴天 周杰伦', true, '带前后缀'],
    ['【翻唱】晴天', '晴天', true, '标签包着'],
    ['睛天—周杰伦', '晴天 周杰伦', true, '★错别字靠歌手名兜住（D5 复盘用例）'],
    ['青花瓷 - 周杰伦', '晴天 周杰伦', true, '沾歌手算'],
    ['周杰倫 晴天', '晴天', true, '标题含关键词（位置随意）'],
    ['稻香 - 周杰伦', '晴天 陈奕迅', false, '一点不沾'],
    ['Untitled Video', '晴天', false, '完全无关'],
  ];
  let mtFail = 0;
  for (const [title, kw, want, why] of mt) {
    const got = titleMatches(title, kw);
    if (got !== want) { mtFail++; ng('B2.' + why, `「${title}」vs「${kw}」期望 ${want} 实际 ${got}`); }
  }
  check(mtFail === 0, 'B2.1 匹配矩阵全部符合预期', mt.length + ' 个用例');
  check(titleMatches('晴天', '') === false, 'B2.2 空关键词 → false');
  check(titleMatches('', '晴天') === false, 'B2.3 空标题 → false');
  check(titleMatches('', '') === false, 'B2.4 双空 → false');

  // ============ C 空输入 / 异常 ============
  console.log('\n[C] 边界与异常');
  const b = new BiliMusic({ log: () => {} });
  const empty = await b.search('');
  check(empty.ok === false && empty.list.length === 0, 'C1 空关键词返回 ok=false 不抛异常');

  const noBvid = await b.getUrl({});
  check(noBvid.ok === false, 'C2 没有 bvid 时 getUrl 返回 ok=false');

  const badBvid = await b.getUrl({ bvid: 'BV1xxxxxxxxx' });
  check(badBvid.ok === false && !!badBvid.reason, 'C3 无效 bvid 优雅失败',
    (badBvid.reason || '').slice(0, 40));

  const h = b.downloadHeaders();
  check(h.Referer === 'https://www.bilibili.com/', 'C4 下载头带 Referer（不带 CDN 会 403）');
  check(!!h['User-Agent'], 'C5 下载头带 User-Agent');

  // ============ D 真实搜索 ============
  console.log('\n[D] 真实搜索（联网）');
  const t0 = Date.now();
  const s = await b.search('晴天 周杰伦');
  const searchMs = Date.now() - t0;
  check(s.ok === true && s.list.length > 0, 'D1 搜到结果',
    `${s.list.length} 条 ${searchMs}ms`);
  if (s.list.length) {
    console.log('       前 3 条：');
    s.list.slice(0, 3).forEach((v, i) => {
      console.log(`         ${i + 1}. [${v.durationText}] ${v.name.slice(0, 38)} — ${v.singer}`);
    });
    check(s.list.every(v => v.bvid && v.name), 'D2 每条都有 bvid 和 name');

    // ★时长筛选是刚需★ B 站结果从 15 秒切片到整场录像都有
    const outOfRange = s.list.filter(v => v.duration < b.minSec || v.duration > b.maxSec);
    check(outOfRange.length === 0, 'D3 所有结果都在时长范围内',
      outOfRange.length ? '越界 ' + outOfRange.length + ' 条' : `${b.minSec}~${b.maxSec}s`);

    // 不该出现合集/录像类
    const BAD = /(直播回放|录播|合集|串烧|一小时|半小时|教程|reaction|盘点|排行榜|歌单)/i;
    const badTitles = s.list.filter(v => BAD.test(v.name));
    check(badTitles.length === 0, 'D4 没混进合集/直播回放',
      badTitles.length ? badTitles[0].name.slice(0, 30) : '已剔除');

    // 歌名匹配：复用模块自己的判定函数，别在测试里硬编码一个字面量
    // （硬编码 /晴天/ 会被 UP 主的错别字「睛天」打成假失败）
    const NO_MATCH = s.list.filter(v => !titleMatches(v.name, '晴天 周杰伦'));
    check(NO_MATCH.length === 0, 'D5 标题都跟关键词沾边',
      NO_MATCH.length ? '有 ' + NO_MATCH.length + ' 条不沾边：' + NO_MATCH[0].name.slice(0, 24) : '全部沾边');
  }

  // ============ E 时长筛选参数生效 ============
  console.log('\n[E] 时长筛选参数（窄窗口应该筛掉一批）');
  const narrow = await b.search('晴天 周杰伦', { minSec: 400, maxSec: 480 });
  const wideCount = s.list.length;
  const narrowCount = narrow.list.length;
  check(narrow.list.every(v => v.duration >= 400 && v.duration <= 480),
    'E1 窄窗口结果全部落在 400~480s', `窄 ${narrowCount} 条 / 宽 ${wideCount} 条`);
  check(narrowCount <= wideCount, 'E2 窄窗口结果数不超过宽窗口');

  // ============ F 真实取流 ============
  console.log('\n[F] 真实取流（只拿地址，不下音频）');
  if (s.list.length) {
    const g = await b.getUrl(s.list[0]);
    check(g.ok === true && !!g.url, 'F1 取到音频流地址', g.ok ? `${g.quality} ${g.ms}ms` : g.reason);
    if (g.ok) {
      check(/^https?:\/\//.test(g.url), 'F2 地址是 http(s)');
      check(['64K', '132K', '192K', 'Dolby', 'Hi-Res', 'durl'].includes(g.quality),
        'F3 音质档位可识别', g.quality);
      check(!!g.codecs || g.quality === 'durl', 'F4 有编码信息', g.codecs || 'durl');
      // 地址带时效，确认确实是带参数的 CDN 链接
      check(g.url.includes('?'), 'F5 地址带签名参数（说明有时效，取到就得立刻下）');
    }
  }

  // ============ G 排序：非原曲沉底 + 播放量优先（v5.3）============
  // 少爷 2026-11-27：「B 站搜出来有时候是翻唱，B 站搜索优先播放量最高为准吧」
  // ★但纯按播放量不成立★ 实测「孤勇者」：正曲 323.9万/186.8万，可「架子鼓动态鼓谱」
  // 18.5万、「伴奏」4.5万、「DJ版」2.0万 —— 鼓谱播放量压过大半正曲，纯按播放量会点出个鼓点谱。
  // 所以分三层：非原曲沉底 → 匹配更全的靠前 → **同样好的里面播放量最高的排第一**。
  // 三层各钉一条，缺哪层都能当场红。
  console.log('\n[G] 排序：非原曲沉底 + 播放量优先');

  const BAD_CASES = [
    ['【伴奏】孤勇者（和声版）', '孤勇者', true],
    ['【伴奏】孤勇者（和声版）', '孤勇者 伴奏', false],   // ★关键词要这一类 → 整组豁免
    ['【鼓行家】孤勇者 - 陈奕迅 架子鼓 动态鼓谱', '孤勇者', true],
    ['【吉他独奏】孤勇者', '孤勇者', true],
    ['【吉他独奏】孤勇者', '孤勇者 吉他', false],
    ['陈奕迅《孤勇者》DJ版来了', '孤勇者', true],
    ['儿歌《孤勇者》', '孤勇者', true],
    ['【sky光遇】稻香 周杰伦 高度还原完整版 买断谱', '稻香', true],
    ['【4K60FPS】陈奕迅《孤勇者》燃到深情', '孤勇者', false],
    ['【4K Hi-Res】晴天-周杰伦', '晴天 周杰伦', false],
    ['Made in China', 'made', false],   // 防「裸 mad 当音MAD」误伤
  ];
  const badPass = BAD_CASES.filter(([t, kw, want]) => isBadPick(t, kw) === want).length;
  check(badPass === BAD_CASES.length, 'G1 非原曲识别（含整组豁免、不误伤）',
    `${badPass}/${BAD_CASES.length}`);

  check(matchRank('【4K修复】周杰伦 - 晴天MV 2160P修复版', '晴天 周杰伦') === 2
    && matchRank('周杰伦演唱会片段', '晴天 周杰伦') === 1
    && matchRank('完全无关的视频', '晴天 周杰伦') === 0,
    'G2 匹配强度 2/1/0 三档');

  if (s.list.length) {
    check(s.list.every(v => typeof v.matchRank === 'number' && typeof v.badPick === 'boolean'
      && typeof v.songIn === 'number' && typeof v.songOut === 'number' && typeof v.sink === 'number'),
      'G3 每条结果都带 matchRank / badPick / songIn / songOut / sink');

    // 不变式①：所有"沉底项"（非原曲 / 明显不是这首歌）必须排在所有干净候选之后
    // ★v5.4 升级★ 原来只查 badPick，现在 sink = songOut?2:0 + badPick?1:0，两样都算沉底。
    // 沉底 ≠ 剔除，它们仍在列表里，前面几条取流失败时还能兜底用到。
    const firstSink = s.list.findIndex(v => v.sink > 0);
    const lastClean = s.list.map(v => v.sink === 0).lastIndexOf(true);
    check(firstSink === -1 || lastClean === -1 || firstSink > lastClean,
      'G4 沉底项（非原曲 / 不是这首歌）全部沉底（仍保留在列表里）',
      `干净 ${s.list.filter(v => v.sink === 0).length} 条 / 沉底 ${s.list.filter(v => v.sink > 0).length} 条`);

    // 不变式②：同一档次（沉底等级 + 是否确定是这首歌 + 匹配强度 都相同）内，播放量必须降序
    // —— 这就是少爷要的"播放量最高为准"，只是前面多了两道过滤。
    const goods = s.list.slice();
    let monoOk = true;
    let monoBad = '';
    for (let i = 1; i < goods.length; i++) {
      const p = goods[i - 1];
      const c = goods[i];
      if (p.sink === c.sink && p.songIn === c.songIn && p.matchRank === c.matchRank
        && c.play > p.play) {
        monoOk = false;
        monoBad = `${p.play} → ${c.play}`;
        break;
      }
    }
    check(monoOk, 'G5 同档次内按播放量降序', monoOk ? `首条 ${goods[0] ? goods[0].play : 0} 播放` : monoBad);

    check(!s.list[0].badPick, 'G6 首条是正曲音频', s.list[0].name.slice(0, 34));
    check(!s.list[0].songOut, 'G6b 首条不是"另一首歌"',
      `songIn=${s.list[0].songIn} songOut=${s.list[0].songOut}`);
  }

  // ============ H 「是不是这首歌」判定 + 歌手投票（v5.4）============
  // 少爷 2026-11-30：「你再优化下」。病根：`isBadPick` 只认明写「翻唱/伴奏」的，
  // 认不出**压根不是这首歌**的 —— 实测「勇气」混进原神任务攻略、《勇气大爆发》（另一首歌）、
  // 七美德之勇气；「大鱼」混进抓鱼 vlog；「演员」混进王者荣耀和女演员排行。
  // 判据用书名号（B 站音乐标题的强惯例）+ 歌手投票（零额外请求）。
  console.log('\n[H] 「是不是这首歌」判定 + 歌手投票');

  // H1 书名号提取
  check(JSON.stringify(bracketNames('梁静茹《勇气》百万豪装')) === '["勇气"]'
    && JSON.stringify(bracketNames('《孤勇者》（《英雄联盟：双城之战》主题曲）')) === '["孤勇者","英雄联盟：双城之战"]'
    && JSON.stringify(bracketNames('没有书名号的标题')) === '[]',
    'H1 书名号提取（单/多/无）');

  // H2 songFit 判定矩阵 —— 每一条都是实测踩到的真数据
  // ★songIn 是三档★ 2=确实对上歌名 / 1=只对上歌手（可能是别的歌）/ 0=判不出
  const FIT_CASES = [
    // [标题, 关键词, 歌手, 期望 songIn, 期望 songOut, 说明]
    ['梁静茹《勇气》百万豪装录音棚大声听【Hi-res】', '勇气', '梁静茹', 2, 0, '正主'],
    ['《勇气大爆发》完整版', '勇气', '梁静茹', 0, 1, '另一首歌（书名号里不是勇气）'],
    ['【原神】勇气戴于心上/隐藏成就《如狮子寻找勇气…》/须弥世界任务', '勇气', '梁静茹', 0, 1, '游戏攻略，压根不是歌'],
    ['【合唱】四川师范大学《勇气》完整座位视角版', '勇气', '梁静茹', 2, 0, '是这首歌（合唱，后面靠 badPick 沉）'],
    ['《孤勇者》（《英雄联盟：双城之战》动画剧集中文主题曲）', '孤勇者', '陈奕迅', 2, 0, '★官方原版标题里没有陈奕迅，靠书名号救回来'],
    ['前方高能！《孤勇者》女声版 超A燃炸！！', '孤勇者', '陈奕迅', 2, 0, '翻唱（靠 badPick 女声版沉）'],
    ['【腾格尔】注入灵魂！《孤勇者》来了', '孤勇者', '陈奕迅', 2, 0, '翻唱但歌对了'],
    ['【4K修复】周杰伦 - 晴天MV 2160P修复版', '晴天', '周杰伦', 2, 0, '无书名号，靠"歌名贴分隔符"命中'],
    ['小男孩在田野抓鱼，抓到肥美大鱼，开心到口水直流', '大鱼', '周深', 0, 0, '★抓鱼 vlog：正文里有「大鱼」但这是句大白话，不算'],
    ['周深 郭沁《大鱼》优化声画珍藏版', '大鱼', '周深', 2, 0, '正主'],
    ['《后来》你都如何回忆我', '后来', '', 2, 0, '书名号对得上（歌手投票失败也不影响判定）'],
    // ★错别字容错★ 观众打「我好像在**哪里**见过你」，标题是「我好像在哪见过你」
    ['在百万豪装录音棚大声听 薛之谦《我好像在哪见过你》【Hi-res】', '我好像在哪里见过你 薛之谦', '薛之谦', 2, 0, '909万正主，差一个「里」字不能判成另一首歌'],
    ['【4K Hi-Res】我好像在哪见过你-薛之谦', '我好像在哪里见过你 薛之谦', '薛之谦', 2, 0, '无书名号，靠模糊含歌名'],
    ['【4K60FPS无损】彩券-薛之谦', '我好像在哪里见过你 薛之谦', '薛之谦', 1, 0, '★另一首歌（《彩券》），只能算"对上歌手"，必须低一档'],
  ];
  const fitBad = FIT_CASES.filter(([t, kw, sg, wantIn, wantOut]) => {
    const f = songFit(t, kw, sg);
    return f.songIn !== wantIn || f.songOut !== wantOut;
  });
  check(!fitBad.length, 'H2 songFit 判定矩阵', fitBad.length
    ? fitBad.map(([t, kw, sg, wi, wo]) => {
      const f = songFit(t, kw, sg);
      return `「${t.slice(0, 22)}」要 ${wi}/${wo} 得 ${f.songIn}/${f.songOut}`;
    }).join(' ; ')
    : `${FIT_CASES.length}/${FIT_CASES.length}`);

  // H3 歌手名清洗：这些都是实测提取出来的脏数据
  const CLEAN_CASES = [
    ['在 刘若英', '刘若英'],          // 「在百万豪装…听刘若英」
    ['在 五月天', '五月天'],
    ['杜比音效 周杰伦', '周杰伦'],     // 【杜比音效】周杰伦《晴天》
    ['Res 梁静茹', '梁静茹'],          // 【Hi-Res无损】梁静茹-勇气（Hi- 被分隔符切掉）
    ['前方高能！', ''],                // 纯噪声 → 必须丢弃，否则污染投票
    ['', ''],
  ];
  const cleanBad = CLEAN_CASES.filter(([i, want]) => cleanSinger(i) !== want);
  check(!cleanBad.length, 'H3 歌手名清洗（去修饰语/残片/纯噪声丢弃）',
    cleanBad.map(([i]) => `「${i}」→「${cleanSinger(i)}」`).join(' ; ') || `${CLEAN_CASES.length} 例`);

  // H4 歌手候选提取矩阵 —— 每种标题形状一条，全部是实测标题
  // 只要求**第一位是真歌手**（后面允许带噪声候选，投票会按票数筛掉）
  const SINGER_CASES = [
    // [标题, 歌名 token, 期望第一位, 说明]
    ['梁静茹《勇气》百万豪装录音棚大声听【Hi-res】', '勇气', '梁静茹', 'X《歌名》'],
    ['在百万豪装录音棚大声听 薛之谦《我好像在哪见过你》【Hi-res】', '我好像在哪里见过你', '薛之谦', 'X《歌名》带前缀噪声'],
    ['《我好像在哪见过你》薛之谦｜蒸汽波 Citypop 改编', '我好像在哪里见过你', '薛之谦', '《歌名》歌手｜描述'],
    ['《我好像在哪见过你》— 薛之谦‖所以到哪里都像快乐被燃起', '我好像在哪里见过你', '薛之谦', '★‖ 是分隔符，不能把整句歌词当歌手'],
    ['【4K Hi-Res】我好像在哪见过你-薛之谦', '我好像在哪里见过你', '薛之谦', '★歌名-歌手，且歌名少了一个「里」'],
    ['【无损音质】陈奕迅-孤勇者「爱你孤身走暗巷」', '孤勇者', '陈奕迅', 'X-歌名（中间没空格）'],
    ['周杰伦 - 晴天MV 2160P修复版', '晴天', '周杰伦', 'X - 歌名（歌名后面还有描述）'],
    ['梁静茹 - 勇气（动态歌词版）', '勇气', '梁静茹', 'X - 歌名'],
    ['《孤勇者》（《英雄联盟：双城之战》动画剧集中文主题曲）', '孤勇者', '', '★标题里根本没有歌手 → 不能硬猜'],
    ['【4K60FPS无损】彩券-薛之谦', '我好像在哪里见过你', '', '★另一首歌 → 提不到歌手就别瞎猜'],
  ];
  const sBad = SINGER_CASES.filter(([t, k, want]) => {
    const got = singerCandidates(t, k);
    return want ? got[0] !== want : got.length !== 0;
  });
  check(!sBad.length, 'H4 歌手提取（书名号两头 / 歌名-歌手 / 歌手-歌名）', sBad.length
    ? sBad.map(([t, k, w]) => `「${t.slice(0, 20)}」要 「${w}」得 ${JSON.stringify(singerCandidates(t, k))}`).join(' ; ')
    : `${SINGER_CASES.length}/${SINGER_CASES.length}`);

  // H8 nameSimilar 错别字容错矩阵
  // ★长度差太大一律不算★ 否则《彩券》(2字) 会被判成《我好像在哪见过你》(9字)
  const SIM_CASES = [
    ['我好像在哪见过你', '我好像在哪里见过你', true, '观众多打一个「里」'],
    ['我好像在哪见过你', '我好像在哪见过你', true, '完全一致'],
    ['孤勇者', '孤勇者', true, '短歌名完全一致'],
    ['彩券', '我好像在哪里见过你', false, '★另一首歌，绝不能算同一首'],
    ['勇气大爆发', '勇气', false, '★长度差 60% → 不是同一首'],
    ['', '勇气', false, '空串'],
  ];
  const simBad = SIM_CASES.filter(([a, b, want]) => nameSimilar(a, b) !== want);
  check(!simBad.length, 'H8 nameSimilar 错别字容错（含"另一首歌不能算"）', simBad.length
    ? simBad.map(([a, b, w]) => `「${a}」vs「${b}」要 ${w}`).join(' ; ')
    : `${SIM_CASES.length} 例`);

  // H9 ★三档 songIn 决定排序：同一歌手的另一首歌，播放量高也得排在正主后面★
  // 这是观众实测踩到的：搜「我好像在哪里见过你 薛之谦」，《彩券》(9.0万) 压过正主 (1.9万)。
  // 两条都没书名号，只靠"含歌手"判就同档 → 播放量说了算 → 错的那个赢。
  {
    const typoRows = [
      { name: '【4K60FPS无损】彩券-薛之谦', play: 90000, bvid: 'BV1' },                 // 另一首歌，in=1，播放量最高
      { name: '【4K Hi-Res】我好像在哪见过你-薛之谦', play: 19000, bvid: 'BV2' },        // ★正主，in=2，播放量最低
      { name: '《我好像在哪见过你》薛之谦｜蒸汽波 Citypop 改编', play: 2813, bvid: 'BV3' }, // 提供书名号票
      { name: '在百万豪装录音棚大声听 薛之谦《我好像在哪见过你》【Hi-res】', play: 50, bvid: 'BV4' }, // 同上
    ];
    const sp = pickSinger(typoRows, '我好像在哪里见过你 薛之谦', 15);
    const scored = typoRows.map(v => {
      const f = songFit(v.name, '我好像在哪里见过你 薛之谦', sp.singer);
      return { v, sink: (f.songOut ? 2 : 0) + (isBadPick(v.name, '我好像在哪里见过你 薛之谦') ? 1 : 0), songIn: f.songIn };
    }).sort((a, b) => a.sink - b.sink || b.songIn - a.songIn || (b.v.play - a.v.play));
    check(sp.singer === '薛之谦' && scored[0].v.bvid === 'BV2',
      'H9 播放量 9万 的《彩券》被 1.9万 的正主压下去（三档 songIn 生效）',
      `singer=${sp.singer} 排序=${scored.map(x => `${x.v.name.slice(0, 12)}(in${x.songIn}/${(x.v.play / 10000).toFixed(1)}万)`).join(' > ')}`);
  }

  // H10 ★歌名本身也是关键词 token 时，不能把真歌手一起滤掉★
  // 搜「我好像在哪里见过你 薛之谦」两个 token 都会被当成"歌名"试一遍，其中「薛之谦」这个
  // 真歌手与另一个 token 完全不相似、必须保住。若改成"跟所有 token 比"，投票永远不足，
  // songFit 退化成只认歌手 → 《彩券》又被抬上来。
  {
    const typoList = [
      { name: '在百万豪装录音棚大声听 薛之谦《我好像在哪见过你》【Hi-res】' },
      { name: '【𝐇𝐢-𝐑𝐞𝐬无损音质】｜《我好像在哪见过你》- 薛之谦 -‘我听过你的歌’' },
      { name: '【4K Hi-Res】我好像在哪见过你-薛之谦' },
      { name: '《我好像在哪见过你》薛之谦｜蒸汽波 Citypop 改编' },
      { name: '【4K60FPS无损】彩券-薛之谦' },
    ];
    const tp = pickSinger(typoList, '我好像在哪里见过你 薛之谦', 15);
    const bad = tp.top.filter(([n]) => /蒸汽波|Citypop|无损|Hi-Res/i.test(n));
    check(tp.singer === '薛之谦' && !bad.length, 'H10 歌名当 token 时真歌手不被滤掉，且不采信 genre 噪声',
      `singer=${JSON.stringify(tp.singer)} 噪声=${JSON.stringify(bad)} top=${JSON.stringify(tp.top)}`);
  }

  // H5 投票：同一批结果里真歌手票数最高
  const voteList = [
    { name: '梁静茹《勇气》百万豪装录音棚大声听【Hi-res】', play: 5000000 },
    { name: '梁静茹《勇气》“爱真的需要勇气”【Hi-Res无损】', play: 230000 },
    { name: '【Hi-Res无损】梁静茹-勇气「爱真的需要勇气」动态歌词', play: 170000 },
    { name: '【原神】勇气戴于心上/隐藏成就《如狮子寻找勇气…》', play: 2600000 },
    { name: '《勇气大爆发》完整版', play: 1100000 },
  ];
  const vp = pickSinger(voteList, '勇气', 15);
  check(vp.singer === '梁静茹', 'H5 歌手投票选中真歌手', `singer=${vp.singer} top=${JSON.stringify(vp.top)}`);

  // H6 ★票数不足就不采信★ 「起风了」这种翻唱比原唱火的，每条标题歌手都不同 → 全是 1 票
  // 必须返回空串退回纯播放量排序，绝不能瞎猜一个上去（猜错比不猜更糟）
  const weakList = [
    { name: '【林俊杰】-《起风了》-最燃高音版' },
    { name: '原版《起风了》买辣椒也用券【纯享收藏级】' },
    { name: '【纯享收藏级】周深《起风了》' },
  ];
  const wp = pickSinger(weakList, '起风了', 15);
  check(wp.singer === '', 'H6 票数不足 2 不采信歌手（自动降级，不瞎猜）',
    `singer=${JSON.stringify(wp.singer)} top=${JSON.stringify(wp.top)}`);

  // H7 组合排序：**播放量高但根本不是这首歌的，必须被正曲压下去**
  // ★关键★ 特意把原神攻略的播放量设成 2600 万（远高于正曲 500 万）—— 如果只靠播放量排，
  // 它必然第一。只有 songOut 生效了才会被沉到后面。用低于正曲的播放量测这条等于没测。
  const comboList = [
    { name: '【原神】勇气戴于心上/隐藏成就《如狮子寻找勇气…》', play: 26000000, duration: 159, bvid: 'BV1' },
    { name: '《勇气大爆发》完整版', play: 1120000, duration: 180, bvid: 'BV2' },
    { name: '梁静茹《勇气》百万豪装录音棚大声听【Hi-res】', play: 5000000, duration: 239, bvid: 'BV3' },
  ];
  {
    const sp = pickSinger(comboList, '勇气', 15);
    const scored = comboList.map(v => {
      const f = songFit(v.name, '勇气', sp.singer);
      return { v, sink: (f.songOut ? 2 : 0) + (isBadPick(v.name, '勇气') ? 1 : 0), songIn: f.songIn };
    }).sort((a, b) => a.sink - b.sink || b.songIn - a.songIn || (b.v.play - a.v.play));
    check(scored[0].v.name.includes('梁静茹') && scored[0].sink === 0
      && scored.slice(1).every(x => x.sink === 2),
      'H7 播放量 2600万的原神攻略被 500万的正曲压下去（songOut 真的生效）',
      scored.map(x => `${x.v.name.slice(0, 10)}(${(x.v.play / 10000).toFixed(0)}万/sink${x.sink})`).join(' > '));
  }

  // I. 优先 UP 主（v5.4.x，少爷 2026-11-30 要求）
  console.log('\n[I] 优先 UP 主');

  // I1 名单解析：各种分隔符都认，去重，上限 5 个
  {
    const a = parsePreferUps('JLRS-LeoFM');
    const b = parsePreferUps('JLRS-LeoFM, 某某音乐、第三个;第四个 第五个，第六个');
    const c = parsePreferUps('');
    const d = parsePreferUps(null);
    check(JSON.stringify(a) === '["JLRS-LeoFM"]' && b.length === 5 && b[0] === 'JLRS-LeoFM'
      && c.length === 0 && d.length === 0 && parsePreferUps(['JLRS-LeoFM', 'JLRS-LeoFM']).length === 1,
      'I1 名单解析（分隔符/去重/上限5个/空=关闭）',
      `单个=${JSON.stringify(a)} 多个=${JSON.stringify(b)} 空=${c.length} null=${d.length}`);
  }

  // I2 ★优先 UP 主只在"确实是这首歌"之后才生效★
  // 反例（实测）：点《孤勇者》，JLRS-LeoFM 搜出来的是《孤独患者》—— 同一歌手另一首歌。
  // 它是"优先 UP 主发的"，但 songIn 只到 1 → 绝不能被顶到 songIn=2 的正曲前面。
  {
    const rows = [
      { name: '陈奕迅《孤独患者》百万豪装录音棚大声听【Hi-res】', singer: 'JLRS-LeoFM', play: 9690000, bvid: 'BV1' },
      { name: '【4K60FPS】陈奕迅《孤勇者》燃到深情!', singer: '范同学Anuoian', play: 3240000, bvid: 'BV2' },
    ];
    const ups = ['JLRS-LeoFM'];
    const kw = '孤勇者 陈奕迅';
    const sp = pickSinger(rows, kw, 15);
    const scored = rows.map(v => {
      const f = songFit(v.name, kw, sp.singer);
      return {
        v,
        sink: (f.songOut ? 2 : 0) + (isBadPick(v.name, kw) ? 1 : 0),
        songIn: f.songIn,
        upRank: ups.includes(v.singer) ? 1 : 0,
      };
    }).sort((a, b) => a.sink - b.sink || b.songIn - a.songIn || b.upRank - a.upRank || (b.v.play - a.v.play));
    check(scored[0].v.bvid === 'BV2' && scored[0].upRank === 0 && scored[1].sink > 0,
      'I2 优先UP主的"另一首歌"（孤独患者 969万）不能顶掉正曲（孤勇者 324万）',
      scored.map(x => `${x.v.name.slice(0, 14)}(up${x.upRank}/sink${x.sink}/in${x.songIn}/${(x.v.play / 10000).toFixed(0)}万)`).join(' > '));
  }

  // I3 同档时优先 UP 主上浮（点《演员》：他的版本 999万 vs 别人 145万，同 songIn=2）
  {
    const rows = [
      { name: '【4K珍藏】薛之谦《演员 》！多少人的入坑神曲啊！', singer: '4K音乐馆', play: 1458000, bvid: 'BV1' },
      { name: '在百万豪装录音棚大声听 薛之谦《演员》【Hi-res】', singer: 'JLRS-LeoFM', play: 9990000, bvid: 'BV2' },
    ];
    const ups = ['JLRS-LeoFM'];
    const kw = '演员 薛之谦';
    const sp = pickSinger(rows, kw, 15);
    const scored = rows.map(v => {
      const f = songFit(v.name, kw, sp.singer);
      return {
        v,
        sink: (f.songOut ? 2 : 0) + (isBadPick(v.name, kw) ? 1 : 0),
        songIn: f.songIn,
        upRank: ups.includes(v.singer) ? 1 : 0,
      };
    }).sort((a, b) => a.sink - b.sink || b.songIn - a.songIn || b.upRank - a.upRank || (b.v.play - a.v.play));
    check(scored[0].v.bvid === 'BV2' && scored[0].upRank === 1 && scored[0].songIn === 2,
      'I3 同档（都是这首歌）时优先UP主上浮', 
      scored.map(x => `${x.v.singer}(up${x.upRank}/in${x.songIn})`).join(' > '));
  }

  // I4 名字匹配：精确填法 / 星号通配 两种都要对
  // 他有一堆同系列号（JLRS-LeoFM / JLRS-jayfm / JLRS日落fm），实测《孤勇者》就是 jayfm 发的。
  {
    const exact = parsePreferUps('JLRS-LeoFM');
    const glob = parsePreferUps('JLRS*');
    const blank = '';
    const ok4 =
      // 精确填法：只认他一个，别的同前缀号不算
      upMatch('JLRS-LeoFM', exact[0]) && !upMatch('JLRS-jayfm', exact[0]) && !upMatch('JLRS日落fm', exact[0])
      // 星号通配：整个矩阵号都算自家
      && upMatch('JLRS-LeoFM', glob[0]) && upMatch('JLRS-jayfm', glob[0]) && upMatch('JLRS日落fm', glob[0])
      // 不该误伤：前缀不同 / 空串
      && !upMatch('某某音乐', glob[0]) && !upMatch('', glob[0]) && !upMatch('JLRS-LeoFM', blank)
      // 面板手输小写也认
      && upMatch('JLRS-LeoFM', 'jlrs*')
      // 中间通配
      && upMatch('百万豪装录音棚', '*录音棚*') && !upMatch('百万豪装录音棚', '*录影棚*');
    check(ok4, 'I4 精确填法只认一个 / JLRS* 通配整个矩阵号 / 不误伤');
  }

  // I5 通配后《孤勇者》应该轮到 jayfm 那条上浮（因为他自己没有这歌）
  // ★注意★ 副路关键词必须去掉星号（`孤勇者 陈奕迅 JLRS*` 这种 B 站搜不到东西）
  {
    const rows = [
      { name: '【4K60FPS】陈奕迅《孤勇者》燃到深情!', singer: '范同学Anuoian', play: 3244000, bvid: 'BV1' },
      { name: '【英雄联盟】百万级录音棚听陈奕迅《孤勇者》动画剧集', singer: 'JLRS-jayfm', play: 1518000, bvid: 'BV2' },
    ];
    const ups = parsePreferUps('JLRS*');
    const kw = '孤勇者 陈奕迅';
    const sp = pickSinger(rows, kw, 15);
    const scored = rows.map(v => {
      const f = songFit(v.name, kw, sp.singer);
      return {
        v,
        sink: (f.songOut ? 2 : 0) + (isBadPick(v.name, kw) ? 1 : 0),
        songIn: f.songIn,
        upRank: isPreferUp(v.singer, ups) ? 1 : 0,
      };
    }).sort((a, b) => a.sink - b.sink || b.songIn - a.songIn || b.upRank - a.upRank || (b.v.play - a.v.play));
    check(scored[0].v.bvid === 'BV2' && scored[0].upRank === 1 && scored[0].songIn === 2,
      'I5 通配后《孤勇者》轮到 JLRS-jayfm 那条上浮（他自己没这歌）',
      scored.map(x => `${x.v.singer}(up${x.upRank}/in${x.songIn}/${(x.v.play / 10000).toFixed(0)}万)`).join(' > '));
  }

  console.log('\n' + '='.repeat(78));
  console.log('结果：%d 通过 / %d 失败 / 共 %d', PASS.length, FAIL.length, PASS.length + FAIL.length);
  console.log('='.repeat(78));
  if (FAIL.length) {
    console.log('失败项：');
    FAIL.forEach(f => console.log('  ✗ ' + f));
    process.exit(1);
  }
  console.log('全部通过');
})().catch(e => {
  console.error('测试异常:', e);
  process.exit(1);
});
