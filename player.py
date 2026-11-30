# -*- coding: utf-8 -*-
# 常驻系统播放进程（v3.8）：miniaudio 播放，WASAPI -> DirectSound -> WinMM 自动降级
#
# v3.8 修复（2026-10-27，中文路径真凶）：
#   stdin 原来只把 stdout/stderr 设成 UTF-8，**唯独漏了 stdin**。
#   server.js 写管道用的是 UTF-8 字节，而 Windows 中文系统的 Python 默认按 locale(GBK) 解码：
#     中文路径 `D:\弹幕姬\...` 被解成 `D:\寮瑰箷濮...` → os.path.isfile() 为 False
#     → 任务被当成"文件不存在"静默丢弃：进程不崩、日志全绿、就是没声音。
#     （字节无法配对时更直接：UnicodeDecodeError 让播放进程崩溃）
#   现在改用 _iter_stdin() 拿原始字节自行 UTF-8 解码，中文路径彻底不受系统 locale 影响。
#
# v3.7 重构（2026-10-27，替换手搓 PyAudio 方案）：
#   为什么换库：PyAudio 需要自己处理重采样 + 声道适配，踩了两个坑——
#     ① 双声道设备送单声道流会通道错配（is_format_supported 报 True 却吱啦爆音）
#     ② DirectSound 的 write 只塞内缓冲就返回，close() 会截断音频
#   换成 miniaudio（MIT，成熟开源）后由库负责：
#     ① 自带 wav/flac/mp3/vorbis 解码，stream_file() 边解码边按目标采样率/声道转换
#     ② PlaybackDevice 支持 backends 列表：WASAPI 不通自动退 DirectSound / WinMM
#     ③ 后端初始化失败会明确抛 MiniaudioError，不再静默假成功（"日志全绿却没声"的根源）
#     ④ 纯预编译 wheel（274KB），cffi 已在 runtime 内，分享包零额外依赖
#   保留：常驻进程 + worker 串行播放 + __PURGE__ 立即打断 + 断开丢弃窗口
#   新增：每一步都留痕（收到任务 / 开始播放 / 播放完成 / 丢弃原因）
#         —— stdin.write 返回 true 只代表 Node 写进了管道缓冲，不代表 Python 收到了，
#            没有"收到任务"日志就无法区分"路径没送到"和"送到了播不出声"
import sys
import os
import time
import threading
import queue

# stderr/stdout/stdin 全部强制 UTF-8（2026-10-27）
# Windows 管道下 Python 默认用 locale(cp936/GBK) 输出，server.js 却按 UTF-8 解码
# → 日志里设备名变成乱码；更糟的是若某字符无法按 GBK 编码，_log 的 except 会静默吞掉整条日志。
# ★★ stdin 尤其致命（中文路径真凶）★★：server.js 写管道是 UTF-8 字节，Python 按 GBK 解码后
#    中文路径 `D:\弹幕姬\...` 变成乱码 `D:\寮瑰箷濮...` → os.path.isfile() 返回 False
#    → 任务被当成"文件不存在"静默丢弃，播放进程不崩、日志全绿、就是没声音。
#    字节无法配对时更直接：UnicodeDecodeError 让播放进程崩溃。
try:
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stdin.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

# 主力播放库：miniaudio（缺了才退 winsound）
try:
    import miniaudio
    _HAS_MINI = True
    _MINI_ERR = ''
except Exception as _e:
    _HAS_MINI = False
    _MINI_ERR = '%s: %s' % (type(_e).__name__, _e)

# 最后一道兜底：winsound（WinMM/MME）
# 警告：它可能"假成功"—— PlaySound 返回成功却一点声都没有（蓝牙/耳机/USB 声卡常见）
try:
    import winsound
except Exception:
    winsound = None

task_queue = queue.Queue()
purge_event = threading.Event()   # PURGE 时 set，worker 的播放/等待循环检测后立即醒来
# PURGE 后的丢弃窗口（秒）：在这段时间内从 stdin 读到的任务全部丢弃
# —— 断开时 node 端已写入多个 wav 路径到 stdin OS 缓冲，__PURGE__ 打断当前 + 清内存队列入队后，
#    主循环继续读 stdin 仍会读到残留任务（OS 管道无法清空），用丢弃窗口挡掉
DISCARD_WINDOW = 5.0
discard_until = 0.0  # time.time() 比较，0=不过滤

# ---- 播放参数 ----
OUT_RATE = 24000   # Edge TTS 原生采样率，直接用可少一次重采样
OUT_CH = 2         # 统一双声道输出（立体声设备普遍存在，库内部自动转换声道）
BUF_MSEC = 60      # 设备缓冲毫秒；越小延迟越低，播完判定也要等这么久排空

_current_device = None   # 当前播放设备句柄（PURGE 时主线程调 stop() 打断）
_dev_lock = threading.Lock()


def _log(msg):
    """写 stderr —— server.js 会转发到 diagnose.log（[player] 前缀），便于远程排查"""
    try:
        sys.stderr.write(str(msg) + '\n')
        sys.stderr.flush()
    except Exception:
        pass


def _backend_order():
    """后端优先级：WASAPI（现代音频栈）-> DirectSound -> WinMM
    miniaudio 会按此顺序尝试，全都不通才抛 MiniaudioError"""
    order = []
    for name in ('WASAPI', 'DSOUND', 'WINMM'):
        val = getattr(miniaudio.Backend, name, None)
        if val is not None:
            order.append(val)
    return order or None


def play_miniaudio(path):
    """用 miniaudio 播放整段音频（阻塞到播完或 PURGE）。True=此路走通"""
    global _current_device
    dev = None
    name = os.path.basename(path)
    try:
        backends = _backend_order()
        # 先按 TTS 原生 24kHz 建；个别设备共享模式不支持 24k 时退 44.1k
        for rate in (OUT_RATE, 44100):
            try:
                dev = miniaudio.PlaybackDevice(
                    output_format=miniaudio.SampleFormat.SIGNED16,
                    nchannels=OUT_CH,
                    sample_rate=rate,
                    buffersize_msec=BUF_MSEC,
                    backends=backends,
                )
                break
            except Exception as e:
                _log('miniaudio init %sHz 失败: %s' % (rate, e))
                dev = None
        if dev is None:
            return False

        with _dev_lock:
            _current_device = dev

        # stream_file 边解码边转成设备参数：采样率转换、声道转换都由库做
        stream = miniaudio.stream_file(
            path,
            output_format=miniaudio.SampleFormat.SIGNED16,
            nchannels=dev.nchannels,
            sample_rate=dev.sample_rate,
        )
        # 播放前留一行完整参数：排查"没声音"时能直接看出走哪个后端、什么参数
        _log('play: backend=%s rate=%s ch=%s buf=%sms %s' % (
            dev.backend, dev.sample_rate, dev.nchannels, BUF_MSEC, name))
        dev.start(stream)
        t0 = time.time()
        # 播放完成判定：callback_generator 变 None = 数据已喂完，
        # 但此时音频还压在后端缓冲里，立刻 close() 会截掉尾巴
        # （实测 2.0s 音频喂完时刻仅 1.86s，直接关会短 140ms）。
        # 用「WAV 总时长 - 已耗时」补齐，再留 50ms 排空余量，比猜缓冲大小准。
        while not purge_event.is_set():
            if dev.callback_generator is None:
                remain = wav_duration(path) - (time.time() - t0) + 0.05
                if remain < BUF_MSEC / 1000.0:
                    remain = BUF_MSEC / 1000.0
                while remain > 0 and not purge_event.is_set():
                    time.sleep(min(0.02, remain))
                    remain -= 0.02
                break
            time.sleep(0.005)
        cost = time.time() - t0
        if purge_event.is_set():
            _log('play 被打断 %.3fs: %s' % (cost, name))
        else:
            _log('play 完成 %.3fs: %s' % (cost, name))
        return True
    except Exception as e:
        _log('miniaudio play error: %s' % e)
        return False
    finally:
        with _dev_lock:
            _current_device = None
        try:
            if dev is not None:
                dev.close()
        except Exception:
            pass


def wav_duration(path):
    """从 WAV 头估算播放时长（秒），winsound 兜底路径用"""
    try:
        with open(path, 'rb') as f:
            data = f.read(44)
        if data[:4] != b'RIFF':
            return 1.0
        import struct
        rate = struct.unpack('<I', data[24:28])[0]
        channels = struct.unpack('<H', data[22:24])[0]
        bits = struct.unpack('<H', data[34:36])[0]
        if rate == 0:
            return 1.0
        size = os.path.getsize(path) - 44
        return size / (rate * channels * (bits // 8))
    except Exception:
        return 1.0


def play_winsound(path):
    """最后一道兜底：winsound（WinMM/MME）
    日志里出现这行，基本等于"声音大概率出不来"，是要重点排查的信号。"""
    _log('winsound fallback: %s' % os.path.basename(path))
    if winsound is None:
        return
    winsound.PlaySound(path, winsound.SND_FILENAME | winsound.SND_ASYNC)
    dur = wav_duration(path)
    elapsed = 0.0
    while elapsed < dur and not purge_event.is_set():
        time.sleep(0.05)
        elapsed += 0.05


def _purge():
    """立即打断：停当前设备 + 停 winsound + 清空等待队列"""
    purge_event.set()
    with _dev_lock:
        dev = _current_device
    if dev is not None:
        try:
            dev.stop()   # ma_device_stop 线程安全，主线程可直接调
        except Exception:
            pass
    if winsound is not None:
        try:
            winsound.PlaySound(None, winsound.SND_PURGE)
        except Exception:
            pass
    while True:
        try:
            p = task_queue.get_nowait()
            if p and os.path.isfile(p):
                try:
                    os.remove(p)
                except OSError:
                    pass
        except queue.Empty:
            break


def worker():
    while True:
        path = task_queue.get()
        if path is None:
            break
        purge_event.clear()
        name = os.path.basename(path)
        try:
            _log('开始播放(队列剩%s): %s' % (task_queue.qsize(), name))
            done = False
            if _HAS_MINI:
                done = play_miniaudio(path)
            if not done and not purge_event.is_set():
                play_winsound(path)
        except Exception as e:
            _log('PLAY_ERR: %s' % e)
        finally:
            try:
                os.remove(path)
            except OSError:
                pass
        print('DONE', flush=True)


def _iter_stdin():
    """按 UTF-8 逐行读 stdin，彻底绕开系统 locale

    ★中文路径真凶的根治手段★
    server.js 写管道用的是 UTF-8 字节，但 Windows 中文系统上 Python 的 sys.stdin
    默认按 locale(cp936/GBK) 解码，于是：
      · 中文路径 `D:\\弹幕姬\\...` 被解成乱码 `D:\\寮瑰箷濮...` → os.path.isfile() 为 False
        → 任务被当成"文件不存在"静默丢弃（不崩、不打日志、就是没声音）
      · 字节无法配对时更直接：UnicodeDecodeError → 播放进程崩溃
    所以这里不依赖文本层，直接拿原始字节自己 decode（UTF-8 无损）。
    """
    buf = getattr(sys.stdin, 'buffer', None)
    if buf is None:
        for line in sys.stdin:      # 极端兜底：没有 buffer 才退回文本层
            yield line
        return
    for raw in buf:
        yield raw.decode('utf-8', 'replace')


def main():
    global discard_until  # main 内赋值会把它当局部变量，必须声明 global，否则主循环读取时报 UnboundLocalError 崩溃

    # 启动自检：把实际可用的播放库、能看到的输出设备写进日志（排查"没声音"一眼定位）
    if _HAS_MINI:
        _log('miniaudio %s ready' % getattr(miniaudio, '__version__', '?'))
        try:
            devs = miniaudio.Devices().get_playbacks()
            names = [str(d.get('name')) for d in devs]
            _log('输出设备(%s个): %s' % (len(names), names))
        except Exception as e:
            _log('枚举输出设备失败: %s' % e)
    else:
        _log('miniaudio 不可用(%s) -> winsound 兜底' % _MINI_ERR)

    threading.Thread(target=worker, args=(), daemon=True).start()
    for line in _iter_stdin():
        cmd = line.strip()
        if not cmd:
            continue
        if cmd == '__PURGE__':
            _purge()
            discard_until = time.time() + DISCARD_WINDOW
            _log('PURGE: 已打断播放，开启 %.0fs 丢弃窗口' % DISCARD_WINDOW)
            continue
        if time.time() < discard_until:
            # 丢弃窗口内：删文件不播（防 stdin 缓冲残留），但必须留日志，否则又成盲区
            _log('丢弃(断开窗口内): %s' % os.path.basename(cmd))
            if os.path.isfile(cmd):
                try:
                    os.remove(cmd)
                except OSError:
                    pass
            continue
        if os.path.isfile(cmd):
            _log('收到任务: %s' % os.path.basename(cmd))
            task_queue.put(cmd)
        else:
            _log('忽略(文件不存在): %s' % cmd)


if __name__ == '__main__':
    main()
