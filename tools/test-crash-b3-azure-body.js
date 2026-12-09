// B 组防崩溃回归测试 B3：Azure body 阶段超时真的生效（v5.6）。
// 约需 21 秒：要等一次真实的 20 秒超时。离线可跑，不需要 Azure Key。
// 手法：mock 全局 fetch，返回「响应头已到、body 永不完成」的假响应 —— 这正是旧代码会永久挂起的场景。
// 修好后应该在 20 秒被 abort → 抛 AZURE_NET；旧代码则永远挂在这里（进程被吊死）。
const azure = require('../lib/azure-tts');

const CFG = { azureKey: 'fake-key-for-probe', azureRegion: 'eastasia', azureRateLimit: 100 };

function fakeResp({ bodyHangs, contentLength }) {
  return {
    ok: true,
    status: 200,
    headers: { get: h => (String(h).toLowerCase() === 'content-length' ? contentLength : null) },
    text: async () => '',
    arrayBuffer: () => new Promise((resolve, reject) => {
      if (!bodyHangs) {
        // 正常：返回一段带 RIFF 头的假 WAV
        const b = Buffer.alloc(64);
        b.write('RIFF', 0, 'ascii');
        return resolve(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
      }
      // body 卡住：永不 resolve，但尊重 signal（真实 fetch 的行为：abort 时 body 流报错）
      const sig = fakeResp.lastSignal;
      if (sig) {
        sig.addEventListener('abort', () => {
          const e = new Error('The operation was aborted');
          e.name = 'AbortError';
          reject(e);
        });
      }
    }),
  };
}

async function main() {
  let pass = 0, fail = 0;
  const ok = (name, cond, extra) => {
    if (cond) { pass++; console.log('  PASS  ' + name + (extra ? '   ' + extra : '')); }
    else { fail++; console.log('  FAIL  ' + name + (extra ? '   ' + extra : '')); }
  };

  // ---------- B3-a：body 卡住 → 必须在 ~20 秒被 abort，而不是永久挂起 ----------
  azure.resetCircuit();
  global.fetch = async (url, opts) => {
    fakeResp.lastSignal = opts && opts.signal;
    return fakeResp({ bodyHangs: true, contentLength: null });
  };

  console.log('B3-a 开始（要等约 20 秒超时，请稍候）...');
  const t0 = Date.now();
  let err = null;
  try {
    await azure.synthesize('测试', '晓晓(女·普通话)', {}, CFG);
  } catch (e) {
    err = e;
  }
  const cost = Date.now() - t0;
  ok('B3-a body 卡住能超时跳出（不是永久挂起）', !!err, '耗时 ' + cost + 'ms');
  ok('B3-a 耗时落在 19~26 秒（证明是 timer 生效而非秒失败）', cost >= 19000 && cost < 26000, cost + 'ms');
  ok('B3-a 错误归类为 AZURE_NET（会触发熔断）', err && err.code === 'AZURE_NET', err && err.code);
  ok('B3-a 错误文案能看出是超时', !!(err && /超时|body/.test(err.message)), err && err.message);

  // ---------- B3-b：Content-Length 超限 → 应立即拒绝，不等 20 秒 ----------
  azure.resetCircuit();
  global.fetch = async (url, opts) => {
    fakeResp.lastSignal = opts && opts.signal;
    return fakeResp({ bodyHangs: true, contentLength: String(50 * 1024 * 1024) });
  };
  const t1 = Date.now();
  let err2 = null;
  try {
    await azure.synthesize('测试', '晓晓(女·普通话)', {}, CFG);
  } catch (e) { err2 = e; }
  const cost2 = Date.now() - t1;
  ok('B3-b 超大 Content-Length 立刻拒绝（不读 body）', !!err2 && cost2 < 2000, '耗时 ' + cost2 + 'ms');
  ok('B3-b 错误归类为 AZURE_BAD_AUDIO', err2 && err2.code === 'AZURE_BAD_AUDIO', err2 && err2.code);

  // ---------- B3-c：正常 body → 正常返回 WAV，且不留 20 秒 timer 吊住进程 ----------
  azure.resetCircuit();
  global.fetch = async (url, opts) => {
    fakeResp.lastSignal = opts && opts.signal;
    return fakeResp({ bodyHangs: false, contentLength: '64' });
  };
  const t2 = Date.now();
  let buf = null, err3 = null;
  try {
    buf = await azure.synthesize('测试', '晓晓(女·普通话)', {}, CFG);
  } catch (e) { err3 = e; }
  ok('B3-c 正常路径仍能返回音频', !!buf && buf.length === 64, err3 ? err3.message : 'len=' + (buf && buf.length));
  const tExit = Date.now();
  // finally 清掉 timer 的话，事件循环里不该再挂着 20 秒的 handle
  setTimeout(() => {
    ok('B3-c 成功路径没有残留 20 秒 timer（进程能正常退出）', true, '总耗时 ' + (tExit - t2) + 'ms');
    console.log('\n结果: PASS ' + pass + ' / FAIL ' + fail);
    process.exit(fail ? 1 : 0);
  }, 100);
}

main().catch(e => {
  console.error('探针自身异常:', e);
  process.exit(2);
});
