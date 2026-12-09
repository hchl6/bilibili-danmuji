# -*- coding: utf-8 -*-
"""
点歌机音乐播放器测试（P1 第二步：真实音乐验证）
=================================================
T1 ducking 振幅客观验证（不出声，纯 PCM 样本分析）
T2 真实 FLAC 播放
T3 真实 MP3 播放
T4 STOP 立即打断
T5 播放中切歌
T6 __QUIT__ 干净退出 + 无残留进程
"""
import array
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

# ★v5.1：歌库锁定 save/music（跟 server.js 的 MUSIC_DIR 一致），历史路径作回退。
# 别再硬编码绝对路径 —— 歌库搬一次就要全仓库找一遍。
_AUDIO_EXT = ('.mp3', '.flac', '.wav', '.ogg')


def _count_audio(d):
    try:
        return sum(1 for n in os.listdir(d) if n.lower().endswith(_AUDIO_EXT))
    except OSError:
        return -1


MUSIC_DIR = next(
    (d for d in (os.path.join(ROOT, 'save', 'music'),
                 r"D:\workbudd\2026-08-27-05-54-11\测试音乐")
     if _count_audio(d) > 0),
    os.path.join(ROOT, 'save', 'music'),
)
def _pick_py():
    """播放测试必须用装了 miniaudio / PyAV 的解释器，否则 T2~T5 全假失败。

    踩过的坑：原来直接用 sys.executable，于是在 bash 里 `python tools/test-music-player.py`
    拿到的是 WorkBuddy 的全局 Python（没有 miniaudio），T2/T3/T4/T5 全报
    「stderr 无 play 日志」「No module named 'miniaudio'」，看起来像播放器坏了，
    其实只是解释器选错。真正的运行环境永远是项目自带的 runtime/python。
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


def _ensure_audio_runtime():
    """当前解释器缺 miniaudio 时，整个测试改用项目运行时重跑一遍。

    为什么必须重跑整个测试、而不是只把被启动的子进程换成 PYEXE：
    T2.2 要在**测试自己的进程内** import miniaudio 裁剪真实音频，
    光换子进程解释器救不了它，只会剩 T2.2 一项永远假失败。
    """
    try:
        import miniaudio  # noqa: F401
        return
    except Exception:
        pass
    if os.path.abspath(sys.executable) == os.path.abspath(PYEXE):
        return   # 已经是项目运行时却仍缺 miniaudio → 交给各测试项自己报错，别再套娃
    print('[提示] 当前解释器缺 miniaudio，改用项目运行时重跑：%s' % PYEXE)
    sys.stdout.flush()
    r = subprocess.run([PYEXE, '-X', 'utf8', os.path.abspath(__file__)] + sys.argv[1:])
    sys.exit(r.returncode)

PASS = []
FAIL = []


def ok(name, detail=""):
    PASS.append(name)
    print("  PASS  %-42s %s" % (name, detail))


def ng(name, detail=""):
    FAIL.append(name)
    print("  FAIL  %-42s %s" % (name, detail))


# ============================================================
# T1: ducking 振幅客观验证 —— 不碰音频设备，直接分析输出样本
# ============================================================
def t1_duck():
    print("\n[T1] ducking 振幅验证（不出声）")
    try:
        import music_player as mp
    except Exception as e:
        return ng("T1 导入 music_player", str(e))

    AMP = 10000
    FRAMES = 4800           # 模拟回调请求的帧数（buffersize_msec=100 @48k）
    BLOCK = 1024 * 2        # 假解码器每次给 1024 帧

    def fake_stream():
        block = array.array('h', [AMP] * BLOCK)
        raw = block.tobytes()
        while True:
            yield raw

    def peak_of(buf):
        try:
            a = array.array('h', buf)
        except Exception:
            return -1
        return max((abs(x) for x in a), default=0)

    mp._stop_evt.clear()
    mp._state['volume'] = 1.0
    mp._state['ducking'] = False
    mp._state['duck_level'] = 0.15

    gen = mp._duck_gen(fake_stream())
    next(gen)   # prime

    # 阶段 A：正常音量
    a_peaks = [peak_of(gen.send(FRAMES)) for _ in range(3)]
    if all(abs(p - AMP) <= 2 for p in a_peaks):
        ok("T1.1 正常音量振幅", "峰值=%s（期望≈%d）" % (a_peaks, AMP))
    else:
        ng("T1.1 正常音量振幅", "峰值=%s" % a_peaks)

    # 阶段 B：下发 DUCK，观察线性收敛到 15%
    mp._set_duck(15)
    b_peaks = []
    for _ in range(12):
        b_peaks.append(peak_of(gen.send(FRAMES)))
    expect = int(AMP * 0.15)
    final = b_peaks[-1]
    if abs(final - expect) <= 20:
        ok("T1.2 闪避收敛到15%", "最终=%d（期望%d）轨迹=%s" % (final, expect, b_peaks[:8]))
    else:
        ng("T1.2 闪避收敛到15%", "最终=%d（期望%d）" % (final, expect))

    # 单调下降检查（线性收敛，不允许反弹）
    mono = all(b_peaks[i] >= b_peaks[i + 1] - 2 for i in range(len(b_peaks) - 1))
    if mono:
        ok("T1.3 闪避过程单调下降")
    else:
        ng("T1.3 闪避过程单调下降", str(b_peaks))

    # 阶段 C：UNDUCK 恢复
    mp._clear_duck()
    c_peaks = [peak_of(gen.send(FRAMES)) for _ in range(12)]
    if abs(c_peaks[-1] - AMP) <= 2:
        ok("T1.4 恢复原音量", "最终=%d 轨迹=%s" % (c_peaks[-1], c_peaks[:8]))
    else:
        ng("T1.4 恢复原音量", "最终=%d" % c_peaks[-1])

    # 阶段 D：主音量乘算（VOLUME 50 + DUCK 15 → 10000*0.5*0.15=750）
    mp._set_volume(50)
    mp._set_duck(15)
    d_peaks = [peak_of(gen.send(FRAMES)) for _ in range(16)]
    exp_d = int(AMP * 0.5 * 0.15)
    if abs(d_peaks[-1] - exp_d) <= 20:
        ok("T1.5 主音量×闪避叠加", "最终=%d（期望%d）" % (d_peaks[-1], exp_d))
    else:
        ng("T1.5 主音量×闪避叠加", "最终=%d（期望%d）" % (d_peaks[-1], exp_d))

    # 阶段 E：_scale 边界
    mp._clear_duck()
    mp._set_volume(100)
    s = mp._scale(array.array('h', [1000, -1000]).tobytes(), 1.0)
    if peak_of(s) == 1000:
        ok("T1.6 _scale(1.0) 原样返回")
    else:
        ng("T1.6 _scale(1.0)", str(peak_of(s)))
    s0 = mp._scale(array.array('h', [1000, -1000]).tobytes(), 0.0)
    if peak_of(s0) == 0:
        ok("T1.7 _scale(0.0) 全静音")
    else:
        ng("T1.7 _scale(0.0)", str(peak_of(s0)))

    try:
        gen.close()
    except Exception:
        pass


# ============================================================
# 端到端辅助
# ============================================================
class Player:
    def __init__(self):
        env = dict(os.environ)
        env['PYTHONUTF8'] = '1'
        env['PYTHONIOENCODING'] = 'utf-8'
        env['PYTHONLEGACYWINDOWSFSENCODING'] = '0'
        self.p = subprocess.Popen(
            [PYEXE, '-X', 'utf8', os.path.join(ROOT, 'music_player.py')],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            cwd=ROOT, env=env,
        )
        self.lines = []
        self.errs = []
        import threading
        self._t1 = threading.Thread(target=self._read_stdout, daemon=True)
        self._t2 = threading.Thread(target=self._read_stderr, daemon=True)
        self._t1.start()
        self._t2.start()

    def _read_stdout(self):
        for raw in self.p.stdout:
            self.lines.append(raw.decode('utf-8', 'replace').rstrip())

    def _read_stderr(self):
        for raw in self.p.stderr:
            self.errs.append(raw.decode('utf-8', 'replace').rstrip())

    def send(self, cmd):
        try:
            self.p.stdin.write((cmd + '\n').encode('utf-8'))
            self.p.stdin.flush()
        except Exception:
            pass

    def wait_line(self, prefix, timeout):
        t0 = time.time()
        while time.time() - t0 < timeout:
            for ln in self.lines:
                if ln.startswith(prefix):
                    return ln, time.time() - t0
            if self.p.poll() is not None:
                break
            time.sleep(0.02)
        return None, time.time() - t0

    def clear(self):
        self.lines.clear()

    def close(self):
        self.send('__QUIT__')
        try:
            self.p.wait(timeout=6)
        except Exception:
            self.p.kill()


def pick(ext):
    if not os.path.isdir(MUSIC_DIR):
        return None
    for n in sorted(os.listdir(MUSIC_DIR)):
        if n.lower().endswith(ext):
            return os.path.join(MUSIC_DIR, n)
    return None


# ============================================================
# 从真实音乐裁一段 8 秒 WAV —— 用真实音频内容验证 DONE 时机，
# 又不用等整首歌播完（最长的一首 4.6 分钟）
# ============================================================
def make_clip(src, dst, secs=8):
    import miniaudio
    import wave
    RATE, CH = 48000, 2
    need = secs * RATE * CH * 2
    s = miniaudio.stream_file(src, output_format=miniaudio.SampleFormat.SIGNED16,
                              nchannels=CH, sample_rate=RATE)
    pcm = bytearray()
    for block in s:
        pcm.extend(block)
        if len(pcm) >= need:
            break
    pcm = pcm[:need]
    with wave.open(dst, 'wb') as w:
        w.setnchannels(CH)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(bytes(pcm))
    return len(pcm) / (RATE * CH * 2)


# ============================================================
# T2 ~ T5：真实文件端到端
# ============================================================
def t2_flac(pl):
    print("\n[T2] 真实 FLAC")
    f = pick('.flac')
    if not f:
        return ng("T2 FLAC", "找不到 flac 文件")
    name = os.path.basename(f)

    # T2.1 启动验证：只播 6 秒就看后端/采样率/声道/时长识别是否正确
    pl.clear()
    pl.errs.clear()
    pl.send('PLAY ' + f)
    time.sleep(6.0)
    playline = next((e for e in pl.errs if 'play:' in e), None)
    if playline is None:
        ng("T2.1 FLAC 启动", "stderr 无 play 日志")
    else:
        good = ('backend=' in playline and 'ch=2' in playline)
        (ok if good else ng)("T2.1 FLAC 启动", playline.replace('[music] ', '')[:78])
    pl.send('STOP')
    time.sleep(0.8)

    # T2.2 DONE 时机：真实音频裁 8 秒
    clip = os.path.join(ROOT, 'save', 'tmp', '_t_music_clip.wav')
    os.makedirs(os.path.dirname(clip), exist_ok=True)
    try:
        real = make_clip(f, clip, 8)
    except Exception as e:
        return ng("T2.2 裁剪片段", str(e)[:60])

    pl.clear()
    pl.send('PLAY ' + clip)
    line, el = pl.wait_line('DONE', 20)
    if line is None:
        ng("T2.2 DONE 时机", "20s 未收到 DONE")
    elif el < real - 1.5:
        ng("T2.2 DONE 时机", "只用了 %.1fs，音频 %.1fs —— 被截断" % (el, real))
    elif el > real + 4:
        ng("T2.2 DONE 时机", "用了 %.1fs，音频仅 %.1fs —— 拖尾过长" % (el, real))
    else:
        ok("T2.2 DONE 时机", "音频%.1fs → DONE 用时%.1fs" % (real, el))
    try:
        os.remove(clip)
    except Exception:
        pass


def t3_mp3(pl):
    print("\n[T3] 真实 MP3")
    f = pick('.mp3')
    if not f:
        return ng("T3 MP3", "找不到 mp3 文件")
    pl.clear()
    pl.errs.clear()
    pl.send('PLAY ' + f)
    time.sleep(5.0)
    playline = next((e for e in pl.errs if 'play:' in e), None)
    if playline is None:
        ng("T3 MP3 启动", "stderr 无 play 日志")
    else:
        (ok if 'ch=2' in playline else ng)("T3 MP3 启动", playline.replace('[music] ', '')[:78])
    pl.send('STOP')
    time.sleep(0.8)


def t4_stop(pl):
    print("\n[T4] STOP 立即打断")
    f = pick('.flac')
    name = os.path.basename(f)
    pl.clear()
    pl.send('PLAY ' + f)
    time.sleep(2.0)                      # 让它播起来
    t0 = time.time()
    pl.send('STOP')
    line, el = pl.wait_line('STOPPED', 8)
    if line is None:
        return ng("T4 STOP 打断", "未收到 STOPPED")
    if el > 1.0:
        return ng("T4 STOP 延迟", "%.2fs 才停（应 <1s）" % el)
    ok("T4 STOP 打断", "%.0fms 响应，收到 %s" % (el * 1000, line[:40]))


def t5_switch(pl):
    print("\n[T5] 播放中切歌")
    a = pick('.flac')
    # 找另一首
    b = None
    for n in sorted(os.listdir(MUSIC_DIR)):
        p = os.path.join(MUSIC_DIR, n)
        if p != a and n.lower().endswith(('.flac', '.mp3')):
            b = p
            break
    if not b:
        return ng("T5 切歌", "没有第二首")
    pl.clear()
    pl.send('PLAY ' + a)
    time.sleep(2.0)
    pl.send('PLAY ' + b)
    line, el = pl.wait_line('STOPPED', 8)
    if line is None:
        return ng("T5 切歌打断前一首", "未收到 STOPPED")
    ok("T5.1 切歌打断前一首", "%.0fms 收到 STOPPED" % (el * 1000))

    # 后一首应该在播（stderr 里有 play: 日志）
    t0 = time.time()
    found = False
    while time.time() - t0 < 6:
        if any('play:' in e and os.path.basename(b) in e for e in pl.errs):
            found = True
            break
        time.sleep(0.05)
    if found:
        ok("T5.2 后一首已开始播放")
    else:
        ng("T5.2 后一首已开始播放", "stderr 未见 play 日志")
    pl.send('STOP')
    time.sleep(0.5)


def list_music_pids():
    """列出系统里所有 music_player.py 进程 pid。

    ★为什么要基线★（v5.0）：少爷的面板服务通常一直开着，它自己就常驻一个
    music_player.py。原来 T6.2 直接全局扫，等于把「别人的进程」判成本次测试的残留
    → 假失败，还害得人去翻测试代码找漏杀。起测前拍快照，只判新增。
    """
    try:
        ps = ("Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | "
              "Where-Object { $_.CommandLine -like '*music_player.py*' } | "
              "Select-Object -ExpandProperty ProcessId")
        r = subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', ps],
                           capture_output=True, timeout=25)
        out = (r.stdout or b'').decode('utf-8', 'replace').strip()
        return set(out.split()) if out else set()
    except Exception:
        return None


def t6_quit(pl, baseline=None):
    print("\n[T6] 干净退出")
    pl.send('__QUIT__')
    try:
        rc = pl.p.wait(timeout=8)
        ok("T6.1 进程退出", "返回码=%s" % rc)
    except Exception:
        pl.p.kill()
        return ng("T6.1 进程退出", "8 秒未退出，已强杀")
    time.sleep(0.6)
    # 残留检查：Win11 已移除 wmic，改用 PowerShell CIM 查命令行
    try:
        now = list_music_pids()
        if now is None:
            ng("T6.2 残留检查", "无法检测")
            return
        left = sorted(now - (baseline or set()))
        if left:
            ng("T6.2 无残留进程", "本次新增仍在运行 PID: " + ','.join(left))
        else:
            ok("T6.2 无残留进程", "已确认无本次新增的 music_player.py")
    except Exception as e:
        ng("T6.2 残留检查", "无法检测: %s" % str(e)[:50])


def main():
    print("=" * 70)
    print("点歌机播放器测试 · 真实音乐")
    print("音乐目录:", MUSIC_DIR)
    print("Python:", PYEXE)
    print("=" * 70)

    # ★起测前拍 pid 快照★：只判本次测试新增的播放进程（详见 list_music_pids 注释）
    baseline = list_music_pids() or set()

    t1_duck()

    files = os.listdir(MUSIC_DIR) if os.path.isdir(MUSIC_DIR) else []
    if not any(n.lower().endswith(('.flac', '.mp3')) for n in files):
        print("\n!! 音乐目录为空，跳过端到端测试")
    else:
        pl = Player()
        time.sleep(1.8)                  # 等启动
        pl.send('VOLUME 20')             # 凌晨测试，音量压到 20%
        time.sleep(0.4)
        try:
            t2_flac(pl)
            t3_mp3(pl)
            t4_stop(pl)
            t5_switch(pl)
            t6_quit(pl, baseline)
        finally:
            if pl.p.poll() is None:
                pl.p.kill()

    print("\n" + "=" * 70)
    print("结果: PASS %d / FAIL %d" % (len(PASS), len(FAIL)))
    if FAIL:
        print("\n失败项:")
        for f in FAIL:
            print("  ✗", f)
    print("=" * 70)
    return 0 if not FAIL else 1


if __name__ == '__main__':
    _ensure_audio_runtime()
    sys.exit(main())
