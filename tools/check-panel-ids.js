/**
 * 面板元素引用一致性检查
 * 抓出「JS 里 $('xxx') 引用了 HTML 不存在的 id」这类错误 —— 它会让绑定直接抛 TypeError，
 * 表现为"面板某些控件点不动 / 整块 JS 不执行"，而且浏览器不报得明显。
 */
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

// 1) 收集 HTML 里所有 id
const htmlIds = new Set();
const idRe = /\bid="([^"]+)"/g;
let m;
while ((m = idRe.exec(html))) htmlIds.add(m[1]);

// 2) 收集 JS 里 $('xxx') / getElementById('xxx') 的引用
const jsStart = html.indexOf('<script>');
const jsEnd = html.lastIndexOf('</script>');
const js = html.slice(jsStart, jsEnd);

const refs = new Map();   // id -> 首次出现的行号（相对 html）
const refRe = /\$\('([A-Za-z0-9_\-]+)'\)|getElementById\('([A-Za-z0-9_\-]+)'\)/g;
while ((m = refRe.exec(js))) {
  const id = m[1] || m[2];
  if (!refs.has(id)) {
    const upTo = js.slice(0, m.index);
    refs.set(id, upTo.split('\n').length);
  }
}

// 3) 对比
const missing = [];
for (const [id, line] of refs) {
  if (!htmlIds.has(id)) missing.push({ id, line });
}

// 4) 反向：HTML 有 id 但 JS 从没引用（仅提示，不算错）
const unused = [...htmlIds].filter(id => !refs.has(id));

console.log('='.repeat(70));
console.log('面板元素引用检查');
console.log('='.repeat(70));
console.log(`HTML id 总数: ${htmlIds.size}`);
console.log(`JS 引用 id 数: ${refs.size}`);

if (missing.length) {
  console.log(`\n✗ 引用了不存在的 id（${missing.length} 个）—— 会导致 JS 抛错：`);
  missing.forEach(x => console.log(`    $('${x.id}')   脚本第 ${x.line} 行`));
} else {
  console.log('\n✓ 所有 JS 引用的 id 都存在于 HTML');
}

// 5) 检查点歌机专属元素是否齐全
const MUSIC_IDS = [
  'swMusic', 'musicVolume', 'musicDir', 'btnMusicImport', 'musicLibInfo', 'btnMusicClearLib',
  'musicSearch', 'btnMusicSearch', 'musicResults', 'musicNow', 'musicNowTitle', 'musicNowBy',
  'btnMusicSkip', 'btnMusicPause', 'musicQueueInfo', 'btnMusicClearQueue', 'musicQueue',
  'musicUserCooldown', 'musicUserMax', 'musicQueueMax', 'musicTtsOk', 'musicTtsFail', 'musicAllowSameSong',
  // v4.4 操作权限矩阵（4 操作 × 3 身份）+ 面板口令
  'musicPermAddAdmin', 'musicPermAddFan', 'musicPermAddGuest',
  'musicPermSkipAdmin', 'musicPermSkipFan', 'musicPermSkipGuest',
  'musicPermPauseAdmin', 'musicPermPauseFan', 'musicPermPauseGuest',
  'musicPermClearAdmin', 'musicPermClearFan', 'musicPermClearGuest',
  'musicPermVolumeAdmin', 'musicPermVolumeFan', 'musicPermVolumeGuest',
  'musicOpPassword',
  // v5.2+ 观众点歌在线回落开关
  'swDmFallback',
  // v5.3 点歌来源：本地歌库开关（少爷要求本地/在线分开）
  'swLocal', 'swMusicOnline',
];
const lackMusic = MUSIC_IDS.filter(id => !htmlIds.has(id));
if (lackMusic.length) {
  console.log(`\n✗ 点歌机缺少元素（${lackMusic.length} 个）: ${lackMusic.join(', ')}`);
} else {
  console.log(`✓ 点歌机 ${MUSIC_IDS.length} 个元素齐全`);
}

// 6) 检查函数定义是否都存在（JS 里调用了但没定义 → 运行时 undefined）
const MUST_FUNCS = ['renderMusicStatus', 'renderMusicResults', 'handleMusicResult', 'mqSend', 'mqEsc', 'musicSetLibraryInfo'];
const lackFn = MUST_FUNCS.filter(fn => !new RegExp(`function\\s+${fn}\\s*\\(`).test(js));
if (lackFn.length) console.log(`\n✗ 缺少函数定义: ${lackFn.join(', ')}`);
else console.log(`✓ 点歌机 ${MUST_FUNCS.length} 个函数都已定义`);

if (unused.length > 30) {
  console.log(`\n（提示）${unused.length} 个 id 未被 JS 直接引用（多数由 CSS/服务端渲染处理，正常）`);
}

const bad = missing.length + lackMusic.length + lackFn.length;
console.log('\n' + '='.repeat(70));
console.log(bad ? `检查失败：${bad} 处问题` : '检查通过');
console.log('='.repeat(70));
process.exit(bad ? 1 : 0);
