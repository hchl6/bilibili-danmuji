"""
B 站音频转码实测（可行性探针，不属于正式功能）

回答三件事：
  1. PyAV 能不能解开 B 站的 m4s（AAC in MP4 fragment）
  2. 转 mp3 / wav 各自耗时多久、体积多大
  3. 转出来的 mp3 能不能被现有播放链路（miniaudio）播放

用法（PYTHONPATH 指向临时装的 PyAV）：
  PYTHONPATH=save/tmp/_probe-bili/pylibs runtime/python/python.exe tools/probe-bili-transcode.py
"""
import json
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TMP = os.path.join(ROOT, 'save', 'tmp', '_probe-bili')
SRC = os.path.join(TMP, 'full.m4s')

try:
    import av
except Exception as e:
    print('FATAL PyAV 不可用: %s' % e)
    sys.exit(1)

try:
    import miniaudio
except Exception:
    miniaudio = None

if not os.path.exists(SRC):
    print('FATAL 找不到源文件 %s（先跑 node tools/probe-bili-music.js "关键词" --full）' % SRC)
    sys.exit(1)

src_mb = os.path.getsize(SRC) / 1024 / 1024
print('=' * 66)
print('B 站音频转码实测')
print('源文件：full.m4s  %.2f MB' % src_mb)
print('=' * 66)

# ---------- 1. 打开并读流信息 ----------
print('\n[1] PyAV 打开源文件')
t = time.time()
container = av.open(SRC)
streams = container.streams.audio
if not streams:
    print('  FATAL 没有音频流')
    sys.exit(1)
st = streams[0]
codec = st.codec_context
dur = float(container.duration) / 1000000 if container.duration else 0
print('  ✅ 打开成功（%.0f ms）' % ((time.time() - t) * 1000))
print('  编码=%s  采样率=%s  声道=%s  时长=%.1f 秒' % (
    codec.name, codec.sample_rate, codec.channels, dur))
container.close()

# ---------- 2. 转 mp3 ----------
def transcode_mp3(bitrate=192000, rate=44100):
    out_path = os.path.join(TMP, 'out_%dk.mp3' % (bitrate // 1000))
    t0 = time.time()
    inp = av.open(SRC)
    out = av.open(out_path, 'w', format='mp3')
    ost = out.add_stream('libmp3lame', rate=rate)
    ost.bit_rate = bitrate
    ost.layout = 'stereo'
    res = av.AudioResampler(format='fltp', layout='stereo', rate=rate)
    n_frames = 0
    for frame in inp.decode(audio=0):
        for rf in res.resample(frame):
            for pkt in ost.encode(rf):
                out.mux(pkt)
                n_frames += 1
    for rf in res.resample(None):
        for pkt in ost.encode(rf):
            out.mux(pkt)
    for pkt in ost.encode(None):
        out.mux(pkt)
    out.close()
    inp.close()
    dt = time.time() - t0
    mb = os.path.getsize(out_path) / 1024 / 1024
    return out_path, dt, mb


print('\n[2] 转 MP3（192k / 44.1kHz / 双声道）')
try:
    p192, t192, mb192 = transcode_mp3(192000)
    print('  ✅ 完成  耗时 %.2f 秒  体积 %.2f MB  → %s' % (t192, mb192, os.path.basename(p192)))
    print('     压缩比：源 %.2f MB → %.2f MB（%.0f%%）' % (src_mb, mb192, mb192 / src_mb * 100))
except Exception as e:
    print('  ❌ 失败：%s: %s' % (type(e).__name__, e))
    p192 = None

print('\n[3] 转 MP3（128k，对照体积下限）')
try:
    p128, t128, mb128 = transcode_mp3(128000)
    print('  ✅ 完成  耗时 %.2f 秒  体积 %.2f MB' % (t128, mb128))
except Exception as e:
    print('  ❌ 失败：%s' % e)
    p128 = None

# ---------- 4. 转 wav（对照，看是否适合当缓存） ----------
print('\n[4] 转 WAV（44.1kHz / 16bit / 双声道，对照用）')
wav_path = os.path.join(TMP, 'out.wav')
try:
    t0 = time.time()
    inp = av.open(SRC)
    out = av.open(wav_path, 'w', format='wav')
    ost = out.add_stream('pcm_s16le', rate=44100)
    ost.layout = 'stereo'
    res = av.AudioResampler(format='s16', layout='stereo', rate=44100)
    for frame in inp.decode(audio=0):
        for rf in res.resample(frame):
            for pkt in ost.encode(rf):
                out.mux(pkt)
    for rf in res.resample(None):
        for pkt in ost.encode(rf):
            out.mux(pkt)
    for pkt in ost.encode(None):
        out.mux(pkt)
    out.close()
    inp.close()
    dt = time.time() - t0
    mb = os.path.getsize(wav_path) / 1024 / 1024
    print('  ✅ 完成  耗时 %.2f 秒  体积 %.2f MB' % (dt, mb))
except Exception as e:
    print('  ❌ 失败：%s' % e)

# ---------- 5. miniaudio 能否播转出的文件 ----------
print('\n[5] ★关键★ miniaudio 能否播放转出的文件')
if miniaudio is None:
    print('  miniaudio 不可用，跳过')
else:
    for tag, p in [('MP3-192k', p192), ('MP3-128k', p128), ('WAV', wav_path)]:
        if not p or not os.path.exists(p):
            print('  %-10s (未生成)' % tag)
            continue
        try:
            info = miniaudio.get_file_info(p)
            print('  %-10s ✅ 可播  声道=%s 采样率=%s 时长=%.2fs' % (
                tag, info.nchannels, info.sample_rate, info.duration))
        except Exception as e:
            print('  %-10s ❌ %s: %s' % (tag, type(e).__name__, e))

print('\n' + '=' * 66)
print('【转码汇总】')
print('  PyAV 解 AAC：%s' % ('✅ 可以' if p192 else '❌ 失败'))
if p192:
    print('  转码耗时：%.2f 秒（4 分半的歌）' % t192)
    print('  192k MP3 体积：%.2f MB' % mb192)
print('=' * 66)
