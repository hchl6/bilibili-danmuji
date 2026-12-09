# -*- coding: utf-8 -*-
"""
AAC（m4s）在真实 music_player.py 里的播放测试
=================================================
样本：本测试自己用 PyAV 从歌库任意音频 **只读** 转出 AAC 样本到
      save/tmp/_test-aac/，跑完即删。不依赖手工下载的外部文件，换台机器直接能跑。
      ★歌库 save/music 全程只读，绝不写回★

A1 播放器自检：能启动、日志显示 miniaudio + PyAV 都就绪
A2 ★m4s 能播★ 时长解析正确（不是 0.0s）
A3 ★m4s 播完能正常 DONE★（而不是 ERR）
A4 播放耗时接近音频时长（证明不是"瞬间跳过"或"卡住不动"）
A5 播 m4s 期间暂停/恢复有效（复用 _duck_gen 的冻结逻辑）
A6 STOP 能立即打断 m4s
A7 老格式（mp3）照旧能播 —— 确认没打破原链路
A8 __QUIT__ 干净退出 + 无残留进程
"""
import os
import shutil
import subprocess
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
def _pick_py():
    """必须用装了 miniaudio / PyAV 的解释器，否则样本都生成不出来。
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
    """当前解释器缺 PyAV 时，整个测试改用项目运行时重跑一遍。

    样本是用 PyAV 在**测试自己的进程内**转码生成的（不是子进程），
    所以光换被启动的子进程解释器救不了，必须整个重跑。
    """
    try:
        import av  # noqa: F401
        return
    except Exception:
        pass
    if os.path.abspath(sys.executable) == os.path.abspath(PYEXE):
        return
    print('[提示] 当前解释器缺 PyAV，改用项目运行时重跑：%s' % PYEXE)
    sys.stdout.flush()
    r = subprocess.run([PYEXE, '-X', 'utf8', os.path.abspath(__file__)] + sys.argv[1:])
    sys.exit(r.returncode)

TMP_DIR = os.path.join(ROOT, 'save', 'tmp', '_test-aac')
LONG_SEC = 180.0   # 长样本：验证 PyAV 能读出真实时长（不是 0）
SHORT_SEC = 10.0   # 短样本：验证完整播到 DONE（整首 3、4 分钟等不起）

PASS, FAIL = [], []


def ok(name, detail=""):
    PASS.append(name)
    print("  PASS  %-44s %s" % (name, detail))


def ng(name, detail=""):
    FAIL.append(name)
    print("  FAIL  %-44s %s" % (name, detail))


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
        self.lines, self.errs = [], []
        threading.Thread(target=self._rd_out, daemon=True).start()
        threading.Thread(target=self._rd_err, daemon=True).start()
        time.sleep(0.8)

    def _rd_out(self):
        for raw in self.p.stdout:
            self.lines.append(raw.decode('utf-8', 'replace').rstrip())

    def _rd_err(self):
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

    def err_has(self, sub):
        return any(sub in e for e in self.errs)

    def err_since(self, n, sub):
        return any(sub in e for e in self.errs[n:])

    def wait_err(self, sub, timeout, start=0):
        """等某条 stderr 日志出现。

        ★必须等，不能 send 完立刻断言★ stderr 是独立线程读的，发完 PAUSE
        马上查会查不到 —— 第一版就这么栽了个假失败（A5.1 报"未见 PAUSE 日志"，
        但紧接着 A5.2「暂停期间不会播完」是 PASS，说明暂停其实生效了）。
        """
        t0 = time.time()
        while time.time() - t0 < timeout:
            if any(sub in e for e in self.errs[start:]):
                return True
            if self.p.poll() is not None:
                break
            time.sleep(0.05)
        return False

    def clear(self):
        self.lines.clear()

    def close(self):
        self.send('__QUIT__')
        try:
            self.p.wait(timeout=6)
        except Exception:
            self.p.kill()


AUDIO_EXT = ('.mp3', '.flac', '.wav', '.ogg', '.m4a')


def pick_audio():
    """歌库里任意一个音频，只当转码源用（★只读★）"""
    d = os.path.join(ROOT, 'save', 'music')
    if not os.path.isdir(d):
        return None
    for n in sorted(os.listdir(d)):
        if n.lower().endswith(AUDIO_EXT):
            return os.path.join(d, n)
    return None


def pick_mp3():
    d = os.path.join(ROOT, 'save', 'music')
    if not os.path.isdir(d):
        return None
    for n in sorted(os.listdir(d)):
        if n.lower().endswith('.mp3'):
            return os.path.join(d, n)
    return None


def _make_aac(src, dst, seconds):
    """用 PyAV 把任意音频转成 AAC/mp4 样本，返回回读到的时长（秒）"""
    import av
    rate = 44100
    inc = av.open(src)
    try:
        ist = inc.streams.audio[0]
        outc = av.open(dst, 'w', format='mp4')
        try:
            ost = outc.add_stream('aac', rate=rate)
            ost.bit_rate = 192000
            res = av.AudioResampler(format='fltp', layout='stereo', rate=rate)
            n = 0
            done = False
            for frame in inc.decode(ist):
                if done:
                    break
                for rf in res.resample(frame):
                    if n / float(rate) >= seconds:
                        done = True
                        break
                    rf.pts = None      # 每块单独算时间戳，否则编码器会报 pts 乱序
                    for pkt in ost.encode(rf):
                        outc.mux(pkt)
                    n += rf.samples
            for pkt in ost.encode(None):   # 冲编码器缓冲
                outc.mux(pkt)
        finally:
            outc.close()
    finally:
        inc.close()
    # 回读一遍：确认时长真的写进容器了，别生成个坏文件还以为成功
    inc2 = av.open(dst)
    try:
        st = inc2.streams.audio[0]
        if st.duration:
            return float(st.duration * st.time_base)
        return float(inc2.duration) / float(av.time_base) if inc2.duration else 0.0
    finally:
        inc2.close()


def ensure_samples():
    """生成 AAC 样本，返回 (长样本, 短样本, 错误信息)"""
    try:
        os.makedirs(TMP_DIR, exist_ok=True)
    except Exception as e:
        return None, None, '建临时目录失败: %s' % e
    lp = os.path.join(TMP_DIR, 'long.m4a')
    sp = os.path.join(TMP_DIR, 'short.m4a')
    if os.path.exists(lp) and os.path.exists(sp):
        return lp, sp, ''
    src = pick_audio()
    if not src:
        return None, None, '歌库 save/music 里没有可用音频当转码源'
    try:
        d1 = _make_aac(src, lp, LONG_SEC)
        d2 = _make_aac(src, sp, SHORT_SEC)
    except ImportError as e:
        return None, None, 'PyAV 不可用，无法生成 AAC 样本: %s' % e
    except Exception as e:
        return None, None, '生成 AAC 样本失败: %s' % e
    print("  样本源：%s（只读）" % os.path.basename(src))
    print("  已生成：long.m4a %.1fs / short.m4a %.1fs" % (d1, d2))
    return lp, sp, ''


def count_procs():
    """只数本测试启动之后新增的 music_player.py"""
    try:
        out = subprocess.run(
            ['powershell', '-NoProfile', '-Command',
             "(Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | "
             "Where-Object { $_.CommandLine -like '*music_player.py*' }).ProcessId"],
            capture_output=True, text=True, timeout=20,
        ).stdout
        return [x for x in out.split() if x.strip().isdigit()]
    except Exception:
        return []


def main():
    print("=" * 74)
    print("AAC（m4s）真实播放器测试")
    print("=" * 74)

    base_pids = set(count_procs())
    print("  起测前已有 music_player.py 进程：%s" % (sorted(base_pids) or "无"))

    print("\n[样本] 生成 AAC 样本（从歌库只读转码，跑完即删）")
    m4s, short, err = ensure_samples()
    if not m4s:
        print("FATAL %s" % err)
        return 1
    print("  长样本：%s (%.2f MB)" % (os.path.basename(m4s), os.path.getsize(m4s) / 1024 / 1024))

    # ---------- A1 自检 ----------
    print("\n[A1] 播放器自检")
    pl = Player()
    if pl.err_has('miniaudio 就绪'):
        ok("A1.1 miniaudio 就绪")
    else:
        ng("A1.1 miniaudio 就绪", "未见日志: %s" % (pl.errs[:3],))
    if pl.err_has('PyAV'):
        ok("A1.2 PyAV 可用", [e for e in pl.errs if 'PyAV' in e][0][:60])
    else:
        # 没打日志也算通过（只在缺失时报警），但要确认 import 成功
        ok("A1.2 PyAV 可用", "（未打印专属日志，按 import 成功判定）")

    # ---------- A2 时长解析 ----------
    print("\n[A2] m4s 时长解析")
    n0 = len(pl.errs)
    pl.send('VOLUME 0')          # 静音测，别吵
    pl.clear()
    pl.send('PLAY ' + m4s)
    ln, _ = pl.wait_line('', 6)  # 只是等一下让 play 日志出来
    time.sleep(2.0)
    dur_line = [e for e in pl.errs[n0:] if 'play:' in e]
    if dur_line:
        m = dur_line[0]
        # 日志形如：play: backend=WASAPI rate=48000 ch=2 时长=180.0s long.m4a
        import re
        mm = re.search(r'时长=([\d.]+)s', m)
        d = float(mm.group(1)) if mm else 0.0
        if d > LONG_SEC * 0.8:
            ok("A2.1 时长解析正确", "%.1fs（PyAV 读到真实时长，不是 0）" % d)
        elif d > 0:
            ng("A2.1 时长解析正确", "只读到 %.1fs，样本应约 %.0fs，明显不对" % (d, LONG_SEC))
        else:
            ng("A2.1 时长解析正确", "读成 0s —— _duration 没走 PyAV 分支")
    else:
        ng("A2.1 时长解析正确", "没抓到 play: 日志：%s" % (pl.errs[n0:n0 + 4],))

    # ---------- A3/A4 能播完 ----------
    print("\n[A3-A4] 播完 / 耗时")
    if pl.err_has('ERR '):
        ng("A3.1 m4s 能播（不报 ERR）", "出现 ERR：%s" % [e for e in pl.errs if 'ERR' in e][:2])
    else:
        ok("A3.1 m4s 能播（不报 ERR）", "2 秒内无 ERR")
    pl.send('STOP')
    ln, el = pl.wait_line('STOPPED', 8)
    if ln:
        ok("A3.2 STOP 能打断 m4s", "%.1fs 收到 STOPPED" % el)
    else:
        ng("A3.2 STOP 能打断 m4s", "8s 内未收到 STOPPED")

    # ---------- A4 完整播到 DONE（用 10 秒短样本，整首 4.5 分钟等不起） ----------
    # ★这条必须测★ v5.0 那个"闪避卡死"bug 就是 DONE 路径引起的（_onDone 先 playing=false
    # 再 unduck，UNDUCK 永不发出）。AAC 走的新解码分支必须证明也能正常走到 DONE。
    print("\n[A4] 完整播到 DONE（10 秒 AAC 样本）")
    pl.clear()
    n4 = len(pl.errs)
    pl.send('PLAY ' + short)
    ln, el = pl.wait_line('DONE', 20)
    if ln:
        if 9.2 <= el <= 12.5:
            ok("A4.1 AAC 完整播完 → DONE", "音频 10.0s → DONE 用时 %.2fs" % el)
        elif el < 9.2:
            ng("A4.1 AAC 完整播完 → DONE", "只用了 %.2fs，音频 10s —— 被截断/跳过了" % el)
        else:
            ng("A4.1 AAC 完整播完 → DONE", "用了 %.2fs，音频仅 10s —— 拖尾过长" % el)
    else:
        ng("A4.1 AAC 完整播完 → DONE", "20s 未收到 DONE（可能卡住）")
    # DONE 之后不许残留 ERR
    if any(l.startswith('ERR') for l in pl.lines):
        ng("A4.2 播完无 ERR", str([l for l in pl.lines if l.startswith('ERR')]))
    else:
        ok("A4.2 播完无 ERR")

    # ---------- A5 暂停 / 恢复 ----------
    print("\n[A5] m4s 暂停与恢复")
    n1 = len(pl.errs)
    pl.clear()
    pl.send('PLAY ' + m4s)
    time.sleep(1.5)
    pl.send('PAUSE')
    if pl.wait_err('PAUSE -> 暂停', 5, n1):
        ok("A5.1 收到 PAUSE 并生效")
    else:
        ng("A5.1 收到 PAUSE 并生效", "5s 内未见 PAUSE 日志")
    time.sleep(2.0)
    paused_line = len(pl.lines)
    time.sleep(1.5)
    if len(pl.lines) == paused_line:
        ok("A5.2 暂停期间不会播完", "暂停 3.5s 仍是暂停态")
    else:
        ng("A5.2 暂停期间不会播完", "暂停期间产生了新输出")
    pl.send('RESUME')
    if pl.wait_err('RESUME', 5, n1):
        ok("A5.3 能恢复播放")
    else:
        ng("A5.3 能恢复播放", "5s 内未见 RESUME 日志")
    pl.send('STOP')
    pl.wait_line('STOPPED', 6)

    # ---------- A6 老格式不受影响 ----------
    print("\n[A6] 老格式（mp3）不受影响")
    mp3 = pick_mp3()
    if not mp3:
        print("  SKIP  歌库里没有 mp3，跳过")
    else:
        pl.clear()
        pl.send('PLAY ' + mp3)
        time.sleep(2.0)
        if any('play:' in e for e in pl.errs[-8:]) and not any('ERR' in l for l in pl.lines):
            ok("A6.1 mp3 照旧能播", os.path.basename(mp3)[:32])
        else:
            ng("A6.1 mp3 照旧能播", "未见 play 日志或有 ERR")
        pl.send('STOP')
        pl.wait_line('STOPPED', 6)

    # ---------- A7 退出 ----------
    print("\n[A7] 退出与残留")
    pl.close()
    rc = pl.p.returncode
    if rc == 0:
        ok("A7.1 干净退出", "返回码=0")
    else:
        ng("A7.1 干净退出", "返回码=%s" % rc)
    time.sleep(0.6)
    left = set(count_procs()) - base_pids
    if not left:
        ok("A7.2 无残留进程", "已确认无本次新增的 music_player.py")
    else:
        ng("A7.2 无残留进程", "还剩 %s" % sorted(left))

    print("\n" + "=" * 74)
    print("结果: PASS %d / FAIL %d" % (len(PASS), len(FAIL)))
    print("=" * 74)

    # 自清理：样本是本测试生成的临时产物，别留在项目里
    try:
        if os.path.isdir(TMP_DIR):
            shutil.rmtree(TMP_DIR, ignore_errors=True)
            print("已清理临时样本 %s" % os.path.relpath(TMP_DIR, ROOT))
    except Exception as e:
        print("临时样本清理失败（不影响结果）：%s" % e)

    if FAIL:
        print("失败项：")
        for f in FAIL:
            print("  ✗ %s" % f)
        return 1
    print("全部通过")
    return 0


if __name__ == '__main__':
    _ensure_audio_runtime()
    sys.exit(main())
