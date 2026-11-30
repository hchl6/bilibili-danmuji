"""
ctypes 调 runtime/electron/ffmpeg.dll 解 AAC —— 可行性侦察

Chromium 定制版 ffmpeg.dll 的现实：
  · av_version_info / avutil_version 全被裁掉 → 不知道 FFmpeg 版本
  · av_find_best_stream 缺失 → 没法用它定位音频流
  · 只能自己读 AVFormatContext->streams[]->codecpar，结构体布局靠对版本猜
  · ★布局猜错不是抛异常，是直接段错误（进程当场死）★

所以本脚本分两步，绝不一步到位：
  步骤 1：只读 AVFormatContext 的 nb_streams / streams 指针（偏移稳定，风险低）
  步骤 2：把 AVStream 前 64 字节 dump 成 hex，人工判断 codecpar 在哪
         —— 只读不解析，即使布局错了也只会读出垃圾值，不会崩

用法：runtime/python/python.exe tools/probe-ffmpeg-dll.py
"""
import ctypes
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DLL = os.path.join(ROOT, 'runtime', 'electron', 'ffmpeg.dll')
SRC = os.path.join(ROOT, 'save', 'tmp', '_probe-bili', 'full.m4s')

AVMEDIA_TYPE_AUDIO = 1
CODEC_NAME = {86018: 'AAC', 86017: 'MP3', 86028: 'FLAC', 65536: 'PCM_S16LE'}

if not os.path.exists(SRC):
    print('FATAL 缺少样本 %s' % SRC)
    sys.exit(1)

print('=' * 70)
print('ctypes 调 ffmpeg.dll · 可行性侦察')
print('DLL: %s (%.1f MB)' % (os.path.basename(DLL), os.path.getsize(DLL) / 1024 / 1024))
print('=' * 70)

d = ctypes.WinDLL(DLL)

# ---------- 步骤 1：打开文件（只用指针，不读结构体） ----------
print('\n[1] avformat_open_input')

d.avformat_open_input.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p]
d.avformat_open_input.restype = ctypes.c_int
d.avformat_find_stream_info.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
d.avformat_find_stream_info.restype = ctypes.c_int
d.av_strerror.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_size_t]
d.av_strerror.restype = ctypes.c_int


def err_str(code):
    buf = ctypes.create_string_buffer(256)
    try:
        d.av_strerror(code, buf, 256)
        return buf.value.decode('utf-8', 'replace')
    except Exception:
        return '(无法转译)'


ctx = ctypes.c_void_p(None)
rc = d.avformat_open_input(ctypes.byref(ctx), SRC.encode('utf-8'), None, None)
print('  返回 %d (%s)' % (rc, '成功' if rc == 0 else err_str(rc)))
if rc != 0 or not ctx:
    print('  ❌ 连打开都失败 → ctypes 方案直接不可行')
    sys.exit(1)
print('  AVFormatContext 指针 = 0x%X' % ctx.value)

rc2 = d.avformat_find_stream_info(ctx, None)
print('  avformat_find_stream_info 返回 %d' % rc2)

# ---------- 步骤 2：只读 AVFormatContext 头部（偏移稳定） ----------
print('\n[2] 读 AVFormatContext 头部（FFmpeg 4~7 这段布局一致）')
raw = ctypes.string_at(ctx.value, 64)
print('  前 64 字节 hex:')
for i in range(0, 64, 16):
    print('    +%02X  %s' % (i, raw[i:i + 16].hex(' ')))

# av_class(0,ptr) iformat(8,ptr) oformat(16,ptr) priv_data(24,ptr) pb(32,ptr)
# ctx_flags(40,int) nb_streams(44,uint) streams(48,AVStream**)
nb_streams = int.from_bytes(raw[44:48], 'little')
streams_ptr = int.from_bytes(raw[48:56], 'little')
print('  → nb_streams = %d' % nb_streams)
print('  → streams    = 0x%X' % streams_ptr)

if not (1 <= nb_streams <= 16):
    print('  ❌ nb_streams 明显不合理（%d）→ 布局猜错，ctypes 方案不可行' % nb_streams)
    sys.exit(1)
if streams_ptr < 0x10000:
    print('  ❌ streams 指针明显不合法 → 布局猜错')
    sys.exit(1)
print('  ✅ 布局对得上（nb_streams 合理、指针像堆地址）')

# ---------- 步骤 3：dump AVStream 前 64 字节，判断 codecpar 位置 ----------
print('\n[3] dump AVStream 指针数组 + 第 0 个流的前 64 字节')
arr = ctypes.string_at(streams_ptr, 8 * nb_streams)
stream_ptrs = [int.from_bytes(arr[i * 8:(i + 1) * 8], 'little') for i in range(nb_streams)]
for i, p in enumerate(stream_ptrs):
    print('    stream[%d] = 0x%X' % (i, p))

p0 = stream_ptrs[0]
s = ctypes.string_at(p0, 64)
print('\n  AVStream[0] 前 64 字节：')
for i in range(0, 64, 16):
    print('    +%02X  %s' % (i, s[i:i + 16].hex(' ')))

print('\n  布局判断：')
print('    FFmpeg 5+ : av_class(0) index(+) id(+) codecpar(16)')
print('    FFmpeg 4- : index(0) id(4) codec(NULL) time_base(16) ... codecpar 在后面')
# 试着按 FFmpeg 5+ 读
idx5 = int.from_bytes(s[8:12], 'little', signed=True)
id5 = int.from_bytes(s[12:16], 'little', signed=True)
cp5 = int.from_bytes(s[16:24], 'little')
print('    按 FFmpeg5+ 解析: index=%d id=%d codecpar=0x%X' % (idx5, id5, cp5))

# 试着按 FFmpeg 4 读
idx4 = int.from_bytes(s[0:4], 'little', signed=True)
id4 = int.from_bytes(s[4:8], 'little', signed=True)
print('    按 FFmpeg4 解析: index=%d id=%d' % (idx4, id4))

looks_like_5 = cp5 > 0x10000 and cp5 % 8 == 0 and (idx5 == 0 or idx5 < 64)
if looks_like_5:
    print('\n  → 像 FFmpeg 5+ 布局，尝试读 codecpar')
    # AVCodecParameters: codec_type(0,int) codec_id(4,int) codec_tag(8,u32) pad(12) extradata(16,ptr) extradata_size(24,int)
    cp = ctypes.string_at(cp5, 32)
    print('    codecpar 前 32 字节：')
    for i in range(0, 32, 16):
        print('      +%02X  %s' % (i, cp[i:i + 16].hex(' ')))
    ctype_ = int.from_bytes(cp[0:4], 'little', signed=True)
    cid = int.from_bytes(cp[4:8], 'little', signed=True)
    extradata = int.from_bytes(cp[16:24], 'little')
    ed_size = int.from_bytes(cp[24:28], 'little', signed=True)
    print('    codec_type = %d (%s)' % (ctype_, 'AUDIO ✅' if ctype_ == AVMEDIA_TYPE_AUDIO else '不是音频 ❌'))
    print('    codec_id   = %d (%s)' % (cid, CODEC_NAME.get(cid, '未知')))
    print('    extradata  = 0x%X  size=%d' % (extradata, ed_size))
    if ctype_ == AVMEDIA_TYPE_AUDIO and cid in CODEC_NAME and 0 < ed_size < 256:
        print('\n  ★ 布局确认成功：能定位音频流和 extradata ★')
        print('  → ctypes 方案技术上可行（但要写 ~300 行绑定，且版本升级就崩）')
    else:
        print('\n  ⚠️ 读出来的值不像音频流 → 布局可能不对，读取位置需再校准')
else:
    print('\n  ⚠️ 不像 FFmpeg 5+ 布局，需要另行校准')

# ---------- 收尾 ----------
d.avformat_close_input.argtypes = [ctypes.POINTER(ctypes.c_void_p)]
d.avformat_close_input(ctypes.byref(ctx))
print('\n已关闭输入。')
