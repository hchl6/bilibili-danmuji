/**
 * 在线搜索层测试（点歌机 · 在线音源）
 * 覆盖：酷我/酷狗单源、双源回退、打分排序、伪 JSON 解析、异常输入
 * 注意：会真实请求酷我/酷狗公开接口，条目数有限，别刷太快。
 */
const { search, searchKuwo, searchKugou, scoreResult, pseudoToJson, decodeEntities } = require('../lib/music-search.js');

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log(`  PASS  ${n.padEnd(46)} ${d || ''}`); };
const ng = (n, d) => { FAIL++; fails.push(n); console.log(`  FAIL  ${n.padEnd(46)} ${d || ''}`); };
const check = (c, n, d) => c ? ok(n, d) : ng(n, d);

(async () => {
  console.log('='.repeat(78));
  console.log('在线搜索层测试');
  console.log('='.repeat(78));

  // ============ A 伪 JSON 解析（纯逻辑，不联网）============
  console.log('\n[A] 酷我伪 JSON 解析');
  const sample = "{'SHOW':'3','abslist':[{'NAME':'晴天&nbsp;Live','ARTIST':'周杰伦','DC_TARGETID':'51685512','DURATION':'269','FORMATS':'AAC48|MP3128|MP3H','ALBUM':'叶惠美'},{'NAME':'说\\'好的','ARTIST':'A','DC_TARGETID':'9'}]}";
  let parsed = null;
  try { parsed = JSON.parse(pseudoToJson(sample)); } catch (e) { parsed = null; }
  check(parsed && Array.isArray(parsed.abslist) && parsed.abslist.length === 2, 'A1 单引号伪 JSON 能转成标准 JSON',
    parsed ? `abslist=${parsed.abslist.length}` : '解析失败');
  check(parsed && parsed.abslist[0].DC_TARGETID === '51685512', 'A2 字段值未串位');
  check(parsed && parsed.abslist[1].NAME === "说'好的", 'A3 转义单引号不破坏结构', parsed ? parsed.abslist[1].NAME : '');
  check(pseudoToJson('{"a":"x\\"y"}').includes('\\"'), 'A4 双引号在字符串内被正确转义');
  check(decodeEntities('晴天&nbsp;Live&amp;Remix') === '晴天 Live&Remix', 'A5 HTML 实体解码',
    decodeEntities('晴天&nbsp;Live&amp;Remix'));

  // ============ B 打分逻辑（纯逻辑）============
  console.log('\n[B] 匹配度打分');
  const rExact = { name: '晴天', singer: '周杰伦', qualities: ['128k', '320k'] };
  const rCover = { name: '晴天 (治愈版)', singer: '街道办GDC', qualities: ['320k'] };
  const rOther = { name: '江南', singer: '林俊杰', qualities: ['320k'] };
  const sExact = scoreResult(rExact, '晴天 周杰伦');
  const sCover = scoreResult(rCover, '晴天 周杰伦');
  const sOther = scoreResult(rOther, '晴天 周杰伦');
  check(sExact > sCover, 'B1 原唱得分高于翻唱', `原唱${sExact} > 翻唱${sCover}`);
  check(sExact > sOther, 'B2 原唱得分高于无关歌', `原唱${sExact} > 无关${sOther}`);
  check(scoreResult(rExact, '周杰伦 晴天') === sExact, 'B3 关键词顺序不影响得分（歌手写前面也一样）',
    `两种顺序都是 ${sExact}`);
  const rNo320 = { name: '晴天', singer: '周杰伦', qualities: ['128k'] };
  check(scoreResult(rExact, '晴天') > scoreResult(rNo320, '晴天'), 'B4 有 320k 的优先于只有 128k');

  // ============ C 单源搜索（真实接口）============
  console.log('\n[C] 单源搜索');
  let kwRes = [];
  try { kwRes = await searchKuwo('晴天 周杰伦', 10); } catch (e) { kwRes = []; }
  check(kwRes.length > 0, 'C1 酷我搜索有结果', `${kwRes.length} 条`);
  if (kwRes.length) {
    const f = kwRes[0];
    check(!!(f.source === 'kw' && f.songmid && f.name), 'C2 酷我结果字段完整(source/songmid/name)',
      `${f.name} / ${f.singer} / id=${f.songmid}`);
    check(f.singer.includes('周杰伦') || f.name.includes('晴天'), 'C3 酷我首条沾关键词', `${f.name} / ${f.singer}`);
    check((f.qualities || []).length > 0, 'C4 酷我给出了可用音质', (f.qualities || []).join(','));
  }
  let kgRes = [];
  try { kgRes = await searchKugou('晴天 周杰伦', 10); } catch (e) { kgRes = []; }
  check(kgRes.length > 0, 'C5 酷狗搜索有结果', `${kgRes.length} 条`);
  if (kgRes.length) {
    const f = kgRes[0];
    check(!!(f.source === 'kg' && f.hash && f.name), 'C6 酷狗结果字段完整(source/hash/name)',
      `${f.name} / ${f.singer} / hash=${f.hash.slice(0, 10)}…`);
    check(f.singer.includes('周杰伦'), 'C7 酷狗首条就是原版（歌手对得上）', `${f.name} / ${f.singer}`);
  }

  // ============ D 双源回退（对外接口）============
  console.log('\n[D] 双源回退搜索');
  const logs = [];
  const r1 = await search('晴天 周杰伦', { limit: 10, log: m => logs.push(m) });
  check(r1.ok && r1.results.length > 0, 'D1 搜「晴天 周杰伦」有结果', r1.ok ? `${r1.results.length} 条` : r1.reason);
  check(r1.results.length > 0 && r1.results[0].singer.includes('周杰伦'),
    'D2 排第一的是周杰伦版本（不是翻唱）',
    r1.results.length ? `${r1.results[0].name} / ${r1.results[0].singer} / score=${r1.results[0].score}` : '');
  // ★这条是补的★：之前只断言歌手对，结果《淘汰》也能过——歌名完全不对但歌手是陈奕迅。
  // 现在必须同时满足「歌名对 + 歌手对」。
  check(r1.results.length > 0 && r1.results[0].name.includes('晴天'),
    'D2b 首条歌名必须真的是「晴天」（不能只靠歌手混进来）',
    r1.results.length ? r1.results[0].name : '');
  check(r1.results.length > 0 && r1.results[0].score >= 100, 'D3 首条匹配度够高（≥100）',
    r1.results.length ? String(r1.results[0].score) : '');
  check(Array.isArray(r1.tried) && r1.tried.includes('kw'), 'D4 试过的源里有酷我', JSON.stringify(r1.tried));
  check(r1.results.every(x => x.score > 0), 'D4b 歌名完全不沾边的结果已被过滤（分数全 >0）',
    '最低分 ' + Math.min.apply(null, r1.results.map(x => x.score)));

  const r2 = await search('孤勇者 陈奕迅', { limit: 8 });
  check(r2.ok && r2.results[0] && r2.results[0].singer.includes('陈奕迅'),
    'D5 换一首（孤勇者）也命中原唱',
    r2.ok ? `${r2.results[0].name} / ${r2.results[0].singer}` : r2.reason);
  // ★反向断言★ 陈奕迅的《淘汰》也在结果池里，但它绝不能排第一
  check(r2.ok && !/淘汰/.test(r2.results[0].name),
    'D5b 首条不是同歌手的其它歌（《淘汰》必须被排下去）',
    r2.ok ? r2.results[0].name : '');

  const r3 = await search('晴天　周杰伦', { limit: 6 });   // 全角空格
  check(r3.ok && r3.results.length > 0, 'D6 全角空格的关键词也能搜', r3.ok ? r3.results[0].name : r3.reason);

  const r4 = await search('', {});
  check(!r4.ok && r4.results.length === 0, 'D7 空关键词直接拒绝', r4.reason);

  // ★别指望「搜不到」能判出来★：酷我/酷狗都是模糊搜索，给个乱码串它照样返回
  // 一堆不相关的歌。所以这里只能断言「不崩、结构合法、分数很低」，
  // 断言「必须 ok:false」是假的（第一版就是这么写错的）。
  const r5 = await search('zzzqzxqzx不存在的歌1234567890', { limit: 4 });
  const r5ShapeOk = typeof r5.ok === 'boolean' && Array.isArray(r5.results);
  const r5LowScore = !r5.results.length || r5.results.every(x => x.score < 100);
  check(r5ShapeOk, 'D8 乱码关键词不崩、返回结构合法', `ok=${r5.ok} 条数=${r5.results.length}`);
  check(r5LowScore, 'D9 乱码关键词即便有结果，匹配度也很低（不会被误点歌）',
    r5.results.length ? '最高分 ' + Math.max.apply(null, r5.results.map(x => x.score)) : '无结果');

  // ============ E 去重与排序 ============
  console.log('\n[E] 去重与排序');
  const names = r1.results.map(x => x.name + '/' + x.singer);
  const dupN = names.length - new Set(names).size;
  check(dupN === 0, 'E1 同名同歌手不重复', `重复 ${dupN} 条`);
  const scores = r1.results.map(x => x.score);
  const sorted = scores.every((v, i) => i === 0 || scores[i - 1] >= v);
  check(sorted, 'E2 结果按匹配度从高到低', scores.join('>'));
  // ★超短音频过滤★ 酷我里混着 duration=15 秒的「新歌前奏 + Julia + 晴天」这类片段，
  // 歌名含关键词就能拿高分。不剔掉的话观众点《晴天》只能听 15 秒。
  const shortOnes = r1.results.filter(x => x.duration > 0 && x.duration < 45);
  check(shortOnes.length === 0, 'E3 短于 45 秒的试听片段被过滤', shortOnes.length
    ? '漏了: ' + shortOnes.map(x => `${x.name}(${x.duration}s)`).join(',')
    : `共 ${r1.results.length} 条，最短 ${Math.min.apply(null, r1.results.map(x => x.duration || 9999))}s`);

  console.log('\n' + '='.repeat(78));
  console.log(`结果：${PASS} 通过 / ${FAIL} 失败 / 共 ${PASS + FAIL}`);
  if (FAIL) console.log('失败项：' + fails.join('、'));
  else console.log('全部通过');
  console.log('='.repeat(78));
  process.exit(FAIL ? 1 : 0);
})();
