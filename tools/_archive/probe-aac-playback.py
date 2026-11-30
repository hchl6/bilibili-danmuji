"""
PyAV 边播边解 · 原型验证（不影响 music_player.py）

要回答四件事：
  1. PyAV 能不能把 B 站的 m4s 解成 s16 交错 PCM（对齐 miniaudio.stream_file 的接口）
  2. ★真实出声★ 用同一套 PlaybackDevice（WASAPI 双声道）播得出来吗
  3. 首块延迟多少（决定点歌后多久能听到声）
  4. 解码是否快于实时、CPU 占用多少

用法：
  runtime/python/python.exe tools/probe-aac-playback.py
  加 --silent 不实际出声（只测解码速度）
"""
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'save', 'tmp', '_probe-bili', 'full.m4s')

try:
    import miniaudio
except Exception as e:
    print('FATAL miniaudio 不可用: %s' % e)
    sys.exit(1)

try:
    import av
except Exception as e:
    print('FATAL PyAV 不可用: %s' % e)
    sys.exit(1)

OUT_CH = 2
OUT_RATE = 48000
BUF_MSEC = 100

if not os.path.exists(SRC):
    print('FATAL 找不到 %s\n先跑：node tools/probe-bili-music.js "晴天 周杰伦" --full' % SRC)
    sys.exit(1)


# ============ 待验证的核心：能不能产出 stream_file 那种字节流 ============
def pyav_stream(path, nchannels=OUT_CH, rate=OUT_RATE):
    """把 m4s/m4a/aac 解成 s16 交错 PCM 字节块（yield bytes）

    接口刻意对齐 miniaudio.stream_file：调用方只当它是「一个不断吐字节的迭代器」，
    块大小由解码器自己决定，_duck_gen 会负责攒够设备要的帧数。
    """
    container = av.open(path)
    try:
        stream = container.streams.audio[0]
        layout = 'stereo' if nchannels == 2 else 'mono'
        resampler = av.AudioResampler(format='s16', layout=layout, rate=rate)
        for frame in container.decode(stream):
            for rf in resampler.resample(frame):
                yield bytes(rf.to_ndarray().tobytes())
        # 把重采样器里剩的尾巴冲出来
        for rf in resampler.resample(None):
            yield bytes(rf.to_ndarray().tobytes())
    finally:
        container.close()


def wrap_for_device(stream):
    """最小包装器：严格按设备请求的帧数供料

    ★必须做精确切片★ 第一版没做 pending 缓冲，直接把攒的整块 yield 出去，
    结果 PyAV 一块 1024 帧、设备要 4800 帧，攒到 3 块就是 3072 帧送出去还行，
    但下次攒到 6144 帧 > 4800 → miniaudio 抛
    `number of frames from callback exceeds maximum`（cffi 回调里抛，只打 warning 不中断）。
    这正是 music_player.py 的 _duck_gen 用 pending + del pending[:want] 的原因 ——
    所以真正改造时要**直接复用 _duck_gen**，只换它底下的 stream，别自己写包装。
    """
    pending = bytearray()
    need = yield b''
    while True:
        want_bytes = int(need or 1024) * OUT_CH * 2
        while len(pending) < want_bytes:
            try:
                pending.extend(next(stream))
            except StopIteration:
                break
        if not pending:
            return
        out = bytes(pending[:want_bytes])
        del pending[:want_bytes]
        need = yield out


print('=' * 68)
print('PyAV 边播边解 · 原型验证')
print('源文件：%s (%.2f MB)' % (os.path.basename(SRC), os.path.getsize(SRC) / 1024 / 1024))
print('目标：%dHz / %d 声道 / s16' % (OUT_RATE, OUT_CH))
print('=' * 68)

# ---------- 1. 解码信息 ----------
print('\n[1] 解码基本信息')
c = av.open(SRC)
st = c.streams.audio[0]
cc = st.codec_context
dur = float(c.duration) / 1000000 if c.duration else 0
print('  编码=%s  采样率=%s  声道=%s  时长=%.2fs' % (cc.name, cc.sample_rate, cc.channels, dur))
c.close()

# ---------- 2. 首块延迟（点歌后多久能出声） ----------
print('\n[2] 首块延迟（决定点歌后多久能听到声）')
t0 = time.perf_counter()
g = pyav_stream(SRC)
first = next(g)
t_first = (time.perf_counter() - t0) * 1000
print('  首个 PCM 块：%.0f ms，%d 字节（≈%.0f ms 音频）' % (t_first, len(first), len(first) / (OUT_CH * 2) / OUT_RATE * 1000))
g.close()

# ---------- 3. 完整解码速度（是否快于实时） ----------
print('\n[3] 完整解码速度（比实时快多少倍）')
t0 = time.perf_counter()
frames = 0
total_bytes = 0
for chunk in pyav_stream(SRC):
    total_bytes += len(chunk)
    frames += len(chunk) // (OUT_CH * 2)
    if time.perf_counter() - t0 > 30:
        print('  ⚠️ 超过 30 秒还没解完，异常')
        break
t_dec = time.perf_counter() - t0
audio_sec = total_bytes / (OUT_CH * 2) / OUT_RATE
print('  解码 %.2fs 音频用了 %.2fs 墙钟（%.1f 倍速）' % (audio_sec, t_dec, audio_sec / t_dec if t_dec else 0))
print('  PCM 总量 %.1f MB' % (total_bytes / 1024 / 1024))

# ---------- 4. ★真实出声★ ----------
SILENT = '--silent' in sys.argv
PLAY_SEC = 4.0
print('\n[4] %s' % ('解码兼容性（静音模式，跳过出声）' if SILENT else '★真实出声★ 播 %.0f 秒' % PLAY_SEC))
if SILENT:
    print('  已用 --silent 跳过')
else:
    dev = None
    try:
        dev = miniaudio.PlaybackDevice(
            output_format=miniaudio.SampleFormat.SIGNED16,
            nchannels=OUT_CH,
            sample_rate=OUT_RATE,
            buffersize_msec=BUF_MSEC,
        )
        print('  设备就绪：backend=%s %dHz %dch' % (dev.backend, dev.sample_rate, dev.nchannels))
        gen = wrap_for_device(pyav_stream(SRC))
        next(gen)   # ★prime★ 跟 music_player.py 一样，少这行就静默无声
        cpu0 = time.process_time()
        wall0 = time.perf_counter()
        dev.start(gen)
        time.sleep(PLAY_SEC)
        wall = time.perf_counter() - wall0
        cpu = time.process_time() - cpu0
        dev.close()
        dev = None
        print('  ✅ 播放了 %.2fs，CPU 占用 %.1f%%（CPU %.2fs / 墙钟 %.2fs）' % (
            wall, cpu / wall * 100 if wall else 0, cpu, wall))
    except Exception as e:
        print('  ❌ 出声失败：%s: %s' % (type(e).__name__, e))
    finally:
        if dev is not None:
            try:
                dev.close()
            except Exception:
                pass

# ---------- 5. 与 miniaudio 原生路径对比 ----------
print('\n[5] 与 miniaudio 原生解码对比（拿转好的 mp3 做基线）')
mp3 = os.path.join(ROOT, 'save', 'tmp', '_probe-bili', 'baseline.mp3')
if not os.path.exists(mp3):
    print('  生成基线 mp3 ...')
    inp = av.open(SRC)
    out = av.open(mp3, 'w', format='mp3')
    ost = out.add_stream('libmp3lame', rate=OUT_RATE)
    ost.bit_rate = 192000
    ost.layout = 'stereo'
    res = av.AudioResampler(format='fltp', layout='stereo', rate=OUT_RATE)
    for fr in inp.decode(audio=0):
        for rf in res.resample(fr):
            for pkt in ost.encode(rf):
                out.mux(pkt)
    for rf in res.resample(None):
        for pkt in ost.encode(rf):
            out.mux(pkt)
    for pkt in ost.encode(None):
        out.mux(pkt)
    out.close()
    inp.close()

t0 = time.perf_counter()
st = miniaudio.stream_file(mp3, output_format=miniaudio.SampleFormat.SIGNED16,
                           nchannels=OUT_CH, sample_rate=OUT_RATE)
f = next(st)
t_mini = (time.perf_counter() - t0) * 1000
print('  miniaudio 首块延迟：%.0f ms' % t_mini)
t0 = time.perf_counter()
n = 0
for chunk in miniaudio.stream_file(mp3, output_format=miniaudio.SampleFormat.SIGNED16,
                                   nchannels=OUT_CH, sample_rate=OUT_RATE):
    n += len(chunk)
    if time.perf_counter() - t0 > 30:
        break
t_mini_full = time.perf_counter() - t0
mini_sec = n / (OUT_CH * 2) / OUT_RATE
print('  miniaudio 解码 %.2fs 音频用了 %.2fs（%.1f 倍速）' % (mini_sec, t_mini_full, mini_sec / t_mini_full if t_mini_full else 0))

print('\n' + '=' * 68)
print('【结论】')
print('  PyAV 出 PCM：%s' % ('✅ 可以' if total_bytes > 0 else '❌ 不行'))
print('  首块延迟：%.0f ms' % t_first)
print('  解码倍速：%.1f 倍（>1 即快于实时，不会卡顿）' % (audio_sec / t_dec if t_dec else 0))
print('=' * 68)
