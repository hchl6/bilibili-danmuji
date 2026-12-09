# -*- coding: utf-8 -*-
"""
点歌机 · 暂停/恢复测试
=================================================
分两层，一层管"逻辑对不对"，一层管"真播的时候对不对"：

P1-P4  纯 PCM 分析（不碰音频设备、不出声）
       直接驱动 _duck_gen 生成器，验证：暂停时送静音、解码流不被消费、恢复后从原位继续。
       这一层是确定性的，能精确到样本。

P5-P7  真实播放计时
       用 6 秒正弦 WAV 真放一遍，比对总耗时：
         不暂停      ≈ 6s
         暂停 3 秒   ≈ 9s   ← 若不是 9 而是 6，说明暂停根本没生效
       这是"暂停到底有没有冻结播放位置"的唯一硬证据。

跑法（必须用带 miniaudio 的运行时 Python）：
  runtime\\python\\python.exe tools\\test-music-pause.py
"""
import array
import os
import struct
import subprocess
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

def _pick_py():
    """必须用装了 miniaudio 的解释器启动 music_player.py，否则进程一启动就 FATAL 退出，
    stdin 立刻关闭 → proc.stdin.flush() 抛 OSError [Errno 22]，看起来像播放器崩了。
    优先级与 server.js 的 findPython() 一致：DM_PYTHON → runtime/python → 当前解释器。
    """
    env_py = os.environ.get('DM_PYTHON')
    if env_py and os.path.isfile(env_py):
        return env_py
    bundled = os.path.join(ROOT, 'runtime', 'python', 'python.exe')
    if os.path.isfile(bundled):
        return bundled
    return sys.executable


PYEXE = _pick_py()
TMPDIR = os.path.join(ROOT, 'save', 'tmp', '_test-pause')

PASS = []
FAIL = []


def ok(name, detail=''):
    PASS.append(name)
    print('  PASS  %-42s %s' % (name, detail))


def ng(name, detail=''):
    FAIL.append(name)
    print('  FAIL  %-42s %s' % (name, detail))


def make_wav(path, secs, freq=440, rate=44100):
    frames = int(rate * secs)
    data = bytearray()
    for i in range(frames):
        v = int(8000 * __import__('math').sin(2 * 3.141592653589793 * freq * i / rate))
        data += struct.pack('<hh', v, v)
    hdr = b'RIFF' + struct.pack('<I', 36 + len(data)) + b'WAVEfmt ' + struct.pack('<IHHIIHH', 16, 1, 2, rate, rate * 4, 4, 16) + b'data' + struct.pack('<I', len(data))
    with open(path, 'wb') as f:
        f.write(hdr + bytes(data))


# ============================================================
# 第一层：纯 PCM 分析（不出声，确定性）
# ============================================================
def test_generator_layer():
    print('\n[P1-P4] 生成器层（纯 PCM，不出声）')
    try:
        import music_player as mp
    except Exception as e:
        ng('P1 导入 music_player', str(e))
        return

    BLOCK = 1024
    CH = mp.OUT_CH
    pulled = [0]

    def fake_stream():
        """每块给一个"块序号"值：第 1 块全是 1，第 2 块全是 2……这样能看出有没有跳块

        ★一块的样本数必须是 帧数×声道数★：_duck_gen 的 want 是「样本数」不是帧数，
        写少了它会一次拉取两块，测试就会看到 {1,2} 这种混合取值（踩过）。
        """
        n = 0
        while True:
            n += 1
            yield array.array('h', [n] * (BLOCK * CH)).tobytes()
            pulled[0] = n

    mp._stop_evt.clear()
    mp._pause_evt.clear()
    with mp._state_lock:
        mp._state['volume'] = 1.0
        mp._state['ducking'] = False

    gen = mp._duck_gen(fake_stream())
    next(gen)   # prime（少这行回调会抛 "can't send non-None value to a just-started generator"）

    # --- P1 正常播放：应拿到第 1 块的数据 ---
    out = gen.send(BLOCK)
    vals = set(int(x) for x in out)
    ok('P1 正常播放按请求帧数供料', '帧数=%d 样本数=%d 取值=%s' % (BLOCK, len(out), vals))
    if not (len(out) == BLOCK * CH and vals == {1}):
        ng('P1 正常播放内容正确', '期望 %d 个样本且全为 1，实际 %d 个 %s' % (BLOCK * CH, len(out), vals))

    before = pulled[0]

    # --- P2 暂停：应送全静音 ---
    mp._pause_evt.set()
    out2 = gen.send(BLOCK)
    peak = max(abs(int(x)) for x in out2) if len(out2) else -1
    if len(out2) == BLOCK * CH and peak == 0:
        ok('P2 暂停时输出全静音', '%d 个样本，峰值 0' % len(out2))
    else:
        ng('P2 暂停时输出全静音', '样本数=%d 峰值=%d' % (len(out2), peak))

    # --- P3 暂停期间解码流不被消费（位置冻结的关键）---
    for _ in range(5):
        gen.send(BLOCK)
    if pulled[0] == before:
        ok('P3 暂停期间不消费解码流', '连续 5 块后拉取块数仍为 %d' % pulled[0])
    else:
        ng('P3 暂停期间不消费解码流', '拉取块数 %d → %d（跳过了内容！）' % (before, pulled[0]))

    # --- P4 恢复后从原位继续（不是从头、也不是跳过）---
    mp._pause_evt.clear()
    out3 = gen.send(BLOCK)
    vals3 = set(int(x) for x in out3)
    if vals3 == {2}:
        ok('P4 恢复后从原位继续', '下一块是第 2 块（未跳过、未重放）')
    else:
        ng('P4 恢复后从原位继续', '期望取值为 2 的块，实际 %s' % vals3)

    mp._pause_evt.clear()


# ============================================================
# 第二层：真实播放计时
# ============================================================
def run_player():
    return subprocess.Popen(
        [PYEXE, '-u', os.path.join(ROOT, 'music_player.py')],
        cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=dict(os.environ, PYTHONUTF8='1', PYTHONIOENCODING='utf-8'),
    )


class Reader(threading.Thread):
    """收集 stdout 的 DONE / STOPPED / ERR 行"""

    def __init__(self, proc):
        super().__init__(daemon=True)
        self.proc = proc
        self.lines = []

    def run(self):
        for raw in self.proc.stdout:
            s = raw.decode('utf-8', 'replace').strip()
            if s:
                self.lines.append((time.time(), s))


def wait_done(reader, timeout):
    t0 = time.time()
    while time.time() - t0 < timeout:
        for ts, s in reader.lines:
            if s.startswith('DONE') or s.startswith('STOPPED') or s.startswith('ERR'):
                return ts - t0, s
        time.sleep(0.05)
    return None, None


def test_real_playback():
    print('\n[P5-P7] 真实播放计时（6 秒音频）')
    wav = os.path.join(TMPDIR, 'pause_test.wav')
    SECS = 6
    make_wav(wav, SECS)

    # --- P5 基线：不暂停 ---
    proc = run_player()
    time.sleep(1.2)   # 等进程起好
    reader = Reader(proc)
    reader.start()
    proc.stdin.write(('PLAY ' + wav + '\n').encode('utf-8'))
    proc.stdin.flush()
    elapsed, line = wait_done(reader, SECS + 8)
    proc.stdin.write(b'__QUIT__\n')
    proc.stdin.flush()
    try:
        proc.wait(timeout=6)
    except Exception:
        proc.kill()

    if elapsed is None:
        ng('P5 基线播放完成', '等不到 DONE')
        return
    if SECS - 0.6 <= elapsed <= SECS + 1.5:
        ok('P5 基线播放耗时正常', '%.2fs（音频 %.0fs）' % (elapsed, SECS))
    else:
        ng('P5 基线播放耗时异常', '%.2fs（期望约 %.0fs）' % (elapsed, SECS))

    # --- P6 中途暂停 3 秒：总耗时应该是 6 + 3 = 9 秒 ---
    PAUSE_SECS = 3.0
    proc = run_player()
    time.sleep(1.2)
    reader = Reader(proc)
    reader.start()
    t_play = time.time()
    proc.stdin.write(('PLAY ' + wav + '\n').encode('utf-8'))
    proc.stdin.flush()
    time.sleep(2.0)                      # 先唱 2 秒
    proc.stdin.write(b'PAUSE\n')
    proc.stdin.flush()
    t_pause = time.time()
    time.sleep(PAUSE_SECS)
    proc.stdin.write(b'RESUME\n')
    proc.stdin.flush()
    elapsed, line = wait_done(reader, SECS + 15)
    proc.stdin.write(b'__QUIT__\n')
    proc.stdin.flush()
    try:
        proc.wait(timeout=6)
    except Exception:
        proc.kill()

    if elapsed is None:
        ng('P6 暂停后仍能播完', '等不到 DONE')
        return
    # elapsed 从 PLAY 命令发出后开始算（含 1.2s 启动偏差已排除，这里从写入 PLAY 起算）
    total = time.time() - t_play
    expect = SECS + PAUSE_SECS
    if expect - 1.0 <= total <= expect + 2.5:
        ok('P6 暂停 3 秒后总耗时增加', '实测 %.2fs ≈ 期望 %.1fs' % (total, expect))
    else:
        ng('P6 暂停 3 秒后总耗时增加', '实测 %.2fs，期望 %.1fs（若接近 %.0fs 说明暂停没生效）' % (total, expect, SECS))

    # --- P7 暂停期间不结束 ---
    proc = run_player()
    time.sleep(1.2)
    reader = Reader(proc)
    reader.start()
    proc.stdin.write(('PLAY ' + wav + '\n').encode('utf-8'))
    proc.stdin.flush()
    time.sleep(1.0)
    proc.stdin.write(b'PAUSE\n')
    proc.stdin.flush()
    time.sleep(SECS + 1)     # 暂停后等得比整首还久
    ended = any(s.startswith('DONE') or s.startswith('STOPPED') for _, s in reader.lines)
    if not ended:
        ok('P7 暂停期间不会播完', '暂停 %.0f 秒后仍未 DONE' % (SECS + 1))
    else:
        ng('P7 暂停期间不会播完', '暂停期间居然收到了结束事件')

    proc.stdin.write(b'__QUIT__\n')
    proc.stdin.flush()
    try:
        proc.wait(timeout=6)
    except Exception:
        proc.kill()


def main():
    print('=' * 78)
    print('点歌机 · 暂停/恢复测试')
    print('=' * 78)
    os.makedirs(TMPDIR, exist_ok=True)

    test_generator_layer()
    test_real_playback()

    # 清理
    try:
        import shutil
        shutil.rmtree(TMPDIR, ignore_errors=True)
    except Exception:
        pass

    print('\n' + '=' * 78)
    print('结果：%d 通过 / %d 失败 / 共 %d' % (len(PASS), len(FAIL), len(PASS) + len(FAIL)))
    if FAIL:
        print('失败项：' + ' | '.join(FAIL))
    else:
        print('全部通过')
    print('=' * 78)
    return 1 if FAIL else 0


if __name__ == '__main__':
    sys.exit(main())
