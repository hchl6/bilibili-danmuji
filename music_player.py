# -*- coding: utf-8 -*-
"""
弹幕姬 · 音乐播放进程（点歌机 P1）
================================================
为什么单独一个进程，而不是塞进 player.py：
  1. 风险隔离 —— 音乐解码/切歌的 bug 绝不能连累弹幕朗读（那是核心功能）
  2. player.py 的 PURGE / 5 秒丢弃窗口那套逻辑是给短语音调好的，混进长音频要全推翻
  3. 实测过：两个 PlaybackDevice 可以同时开在 WASAPI 上（互不干扰），
     音乐 4s 音频推进 3.7s、TTS 2s 推进 1.7s，差值只是后端缓冲

与 server.js 的协议（stdin 每行一条命令，UTF-8 字节）：
  PLAY <绝对路径>    立即切换播放（打断当前曲目）
  STOP               停止当前曲目
  PAUSE              暂停（送静音、冻结播放位置；设备不关闭，恢复时原位续播）
  RESUME             恢复播放（从暂停位置继续）
  DUCK [0-100]       压低音量（闪避），默认 4% —— 弹幕朗读开口时由 server.js 下发
  UNDUCK             恢复原音量
  VOLUME <0-100>     设置主音量，默认 100
  __QUIT__           退出
stdout 输出（server.js 逐行解析）：
  DONE <文件名>      一首自然播完
  STOPPED <文件名>   被 STOP/切歌打断
  ERR <文件名>       打开失败
stderr 全部是日志（server.js 转发到 diagnose.log，前缀 [music]）

★踩过的坑（都实测过，别再改回去）★
  · miniaudio 1.71 是低层版：没有 Engine/Sound，做不了"单引擎双音源+调音量"，
    ducking 只能在 generator 里对 PCM 逐样本乘系数。
  · Python 3.13 已移除 audioop（PEP 594），不能用 audioop.mul 缩放音量。
  · stream_file 内部已经 prime 过（dummy = next(g)）。如果把它的输出再包一层
    自己的 generator，必须自己 next(gen) 一次，否则回调里
    `send(framecount)` 会抛 "can't send non-None value to a just-started generator"，
    结果是一声不出、日志全绿 —— 和当年 player.py 的"没声音"是同一类坑。
  · stdin 必须自己按 UTF-8 解码（不能用 sys.stdin 文本层）：中文路径在中文 Windows
    会被按 GBK 解码成乱码 → os.path.isfile 为 False → 任务静默丢弃（v3.8 血泪）。
"""
import array
import os
import queue
import sys
import threading
import time

try:
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stdin.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

try:
    import miniaudio
    _HAS_MINI = True
    _MINI_ERR = ''
except Exception as _e:  # pragma: no cover
    _HAS_MINI = False
    _MINI_ERR = '%s: %s' % (type(_e).__name__, _e)

# ---- PyAV：解 AAC 系容器（m4s/m4a/mp4/aac）----
# 为什么需要它：在线音源（尤其 B 站）给的是 AAC 编码的 m4s，而 miniaudio 只带
#   mp3/flac/wav/vorbis 解码器，打开 AAC 直接 `DecodeError: unsupported file format`。
#   PyAV 自带 FFmpeg 解码器，把 m4s **边解边吐 PCM**，不落盘转码副本 ——
#   音质无二次损失、也省掉一次完整转码的等待（实测首块只要 3ms）。
# 为什么不改 miniaudio 本身：它没有 AAC 后端，加不了。
try:
    import av as _av
    _HAS_AV = True
    _AV_ERR = ''
except Exception as _e:  # pragma: no cover
    _HAS_AV = False
    _AV_ERR = '%s: %s' % (type(_e).__name__, _e)

# 这些是容器格式，里面装的是 AAC，miniaudio 解不了 → 交给 PyAV
AV_EXT = {'.m4s', '.m4a', '.mp4', '.aac', '.m4b'}

OUT_CH = 2          # 双声道铁律（WASAPI 共享模式给双声道设备送单声道会爆音）
OUT_RATE = 48000    # 音乐统一 48k；设备不支持时退 44.1k
BUF_MSEC = 100      # 比 TTS 的 60ms 稍大：音乐是长音频，缓冲大一点更抗抖动
FADE_MAX_STEP = 0.12  # 每块音量变化上限 → 从 100% 淡到 4% 约 8 块 ≈ 170ms
DEFAULT_DUCK = 4    # 闪避时降到原音量的 4%（"微微能听见"，v5.0 起固定）

_play_queue = queue.Queue()
_stop_evt = threading.Event()     # 当前曲目立即停止（切歌/STOP）
_pause_evt = threading.Event()    # 暂停中（只送静音、不消费解码流）
_quit_evt = threading.Event()     # 进程退出
# ★v5.6 C5★ 每次 PLAY 的代数。worker 用它判断"队里这首是否已经被更新的一次切歌取代"。
# 踩过的坑：只用共享 _stop_evt 时，连续发 PLAY B、PLAY C 会出现
#   worker 打断 A → 取出 B → **_stop_evt.clear()** 把 C 的打断意图一起抹掉
#   → B 完整播完才轮到 C。用户连切两次却必须听完中间那首。
# 现在：PLAY 时代数 +1，worker 取到比当前代数旧的一律跳过（不播、不发事件）。
# 为什么跳过时**不发** STOPPED 给 JS：连续切歌时 JS 的 current 早已是最后那首，
# 被跳过的中间项 JS 根本不在等；乱发事件反而会让 JS 把队列推进多一次。
_gen_lock = threading.Lock()
_play_gen = 0


def _bump_gen():
    """推进播放代次并返回新代次；代次比当前旧的队列项一律跳过。

    抽成函数是因为「推进代数」必须发生在 STOP 分支的**最前面**：
    晚一步（哪怕只是中间插了一条 _log 写盘）worker 就可能已经通过代次检查、
    把本该作废的残留曲目播出来。而直接在分支里写 with 锁块会把
    测试 K.21c 的断言窗口撑爆，所以收成一行调用。
    """
    global _play_gen
    with _gen_lock:
        _play_gen += 1
        return _play_gen


_state_lock = threading.Lock()
_state = {
    'volume': 1.0,      # 主音量 0..1
    'ducking': False,   # 是否处于闪避状态
    'duck_level': DEFAULT_DUCK / 100.0,
}


def _log(msg):
    try:
        sys.stderr.write('[music] ' + str(msg) + '\n')
        sys.stderr.flush()
    except Exception:
        pass


def _backend_order():
    order = []
    for name in ('WASAPI', 'DSOUND', 'WINMM'):
        val = getattr(miniaudio.Backend, name, None)
        if val is not None:
            order.append(val)
    return order or None


def _target_level():
    """当前应达到的音量系数：主音量 × （闪避中 ? 闪避比例 : 1）"""
    with _state_lock:
        base = _state['volume']
        if _state['ducking']:
            return base * _state['duck_level']
        return base


def _scale(buf, factor):
    """按系数缩放 16bit PCM。factor≈1 时原样返回（省一次遍历）"""
    if factor >= 0.995:
        return buf
    try:
        samples = array.array('h', buf)
    except Exception:
        return buf
    if factor <= 0.002:
        return array.array('h', bytes(len(samples) * 2))  # 静音
    return array.array('h', [int(s * factor) for s in samples])


def _duck_gen(stream):
    """把 stream_file 的输出包一层：每块按当前目标音量缩放，实现 ducking 淡变

    ★必须由调用方先 next() 一次★（见文件头说明）

    ★★必须严格按回调请求的帧数供料★★
    回调是 `generator.send(framecount)`，framecount 由设备缓冲决定
    （buffersize_msec=100 @48k → 4800 帧/次）。如果忽略它、每次只 yield 一小块，
    回调只会填满缓冲的一小部分，其余当静音 —— 实测表现为"每秒只消费 10240 帧 =
    正常速度的 21%"，一首 3 秒的歌要播 14 秒，而且永不结束、DONE 永远不来。
    stream_file 内部就是严格按请求帧数供料的，所以包装层也必须自己攒够再发。
    """
    cur = _target_level()
    pending = array.array('h')  # 攒着还没送出去的样本（可能来自多个解码块）
    need = yield b''            # 第一帧返回空数据，同时接收回调请求的帧数
    while not _stop_evt.is_set():
        want = int(need or 0) * OUT_CH
        if want <= 0:
            want = 1024 * OUT_CH
        # ★暂停★ 只往设备送静音，不从解码流里取数据 → 播放位置原地冻结，恢复时接着放。
        # 为什么不用 dev.stop() + 重建设备：那样设备时钟就没了，恢复必须先算播放进度再 seek，
        # 而 stream_file 不支持任意跳转（得改成从指定位置开流），复杂且容易跳错位置。
        # 这里设备一直在跑，只是没数据进来 —— 最省事也最准。
        if _pause_evt.is_set():
            need = yield array.array('h', bytes(want * 2))
            continue
        while len(pending) < want:
            try:
                buf = next(stream)
            except StopIteration:
                # 解码到头：剩余不足一块的尾巴补静音送出，避免最后一截被截掉
                if len(pending):
                    pending.extend(array.array('h', bytes((want - len(pending)) * 2)))
                    yield _scale(pending[:], cur)
                return
            pending.extend(array.array('h', buf))
        out = pending[:want]
        del pending[:want]
        # 线性收敛而不是"按比例逼近"：后者是指数曲线，永远差一点点到不了目标
        # （实测会停在 185/1000 而不是 150，恢复也停在 965 —— 音量就一直不准）
        target = _target_level()
        diff = target - cur
        if abs(diff) <= FADE_MAX_STEP:
            cur = target
        else:
            cur += FADE_MAX_STEP if diff > 0 else -FADE_MAX_STEP
        need = yield _scale(out, cur)


def _av_stream(path, nchannels, rate):
    """m4s/m4a → s16 交错 PCM 字节块（接口对齐 miniaudio.stream_file）

    调用方只把它当成「一个不断吐 bytes 的迭代器」，块大小由解码器自己决定 ——
    _duck_gen 会用自己的 pending 缓冲攒够设备要的帧数再精确切片，
    所以这里**不要**自己去凑设备帧数（第一版原型手写包装器就因为直接整块 yield，
    攒到 6144 帧 > 设备要的 4800 帧，miniaudio 抛
    `number of frames from callback exceeds maximum`）。

    rate 传设备实际采样率：B 站音源本身是 48kHz，和 OUT_RATE 一致，
    多数情况是零重采样直接透传。
    """
    container = _av.open(path)
    try:
        stream = container.streams.audio[0]
        layout = 'stereo' if nchannels == 2 else 'mono'
        resampler = _av.AudioResampler(format='s16', layout=layout, rate=rate)
        for frame in container.decode(stream):
            for rf in resampler.resample(frame):
                yield bytes(rf.to_ndarray().tobytes())
        # 冲掉重采样器里残留的尾巴，否则结尾一小截被截（和 _duck_gen 补静音同理）
        for rf in resampler.resample(None):
            yield bytes(rf.to_ndarray().tobytes())
    finally:
        container.close()


def _open_stream(path, nchannels, rate):
    """统一解码入口：AAC 系走 PyAV，其余走 miniaudio

    ★为什么不一律用 PyAV★ 现有 mp3/flac/wav/ogg 走 miniaudio 已经稳了很多个版本，
    实测两者首块延迟相当（PyAV 3ms / miniaudio 0ms）、解码倍速也接近（1363x / 861x），
    没必要为了"统一"去动老路径。只把 miniaudio 打不开的交给 PyAV，风险面最小。
    """
    ext = os.path.splitext(path)[1].lower()
    if ext in AV_EXT:
        if not _HAS_AV:
            raise RuntimeError('%s 是 AAC 容器，需要 PyAV 解码但未安装（%s）' % (ext, _AV_ERR))
        return _av_stream(path, nchannels, rate)
    return miniaudio.stream_file(
        path,
        output_format=miniaudio.SampleFormat.SIGNED16,
        nchannels=nchannels,
        sample_rate=rate,
    )


def _duration(path):
    ext = os.path.splitext(path)[1].lower()
    if ext in AV_EXT and _HAS_AV:
        # miniaudio.get_file_info 对 m4s 必失败，得让 PyAV 报时长
        try:
            with _av.open(path) as c:
                return float(c.duration) / 1000000 if c.duration else 0.0
        except Exception:
            return 0.0
    try:
        info = miniaudio.get_file_info(path)
        return float(getattr(info, 'duration', 0) or 0)
    except Exception:
        return 0.0


def play_one(path, cur_name_holder):
    """播一首，阻塞到播完/被打断。返回 'done' | 'stopped' | 'err'"""
    name = os.path.basename(path)
    cur_name_holder[0] = name
    if not os.path.isfile(path):
        _log('文件不存在: %s' % path)
        return 'err'
    dev = None
    try:
        backends = _backend_order()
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
                _log('init %sHz 失败: %s' % (rate, e))
                dev = None
        if dev is None:
            return 'err'

        stream = _open_stream(path, dev.nchannels, dev.sample_rate)
        gen = _duck_gen(stream)
        next(gen)  # ★prime★ 少了这行就是"静默无声、日志全绿"
        dur = _duration(path)
        _log('play: backend=%s rate=%s ch=%s 时长=%.1fs %s' % (
            dev.backend, dev.sample_rate, dev.nchannels, dur, name))
        dev.start(gen)

        # 等流被消费完（callback_generator 变 None）或被 STOP 打断
        while not _stop_evt.is_set():
            if dev.callback_generator is None:
                break
            time.sleep(0.02)
        if _stop_evt.is_set():
            return 'stopped'
        # 流喂完 ≠ 放完：数据还压在后端缓冲里，等一下再关，否则尾巴被截
        time.sleep((BUF_MSEC / 1000.0) + 0.05)
        return 'done'
    except Exception as e:
        _log('播放异常(%s): %s' % (name, e))
        return 'err'
    finally:
        try:
            if dev is not None:
                dev.close()
        except Exception:
            pass


def worker():
    cur_name = ['']
    while not _quit_evt.is_set():
        try:
            item = _play_queue.get(timeout=0.2)
        except queue.Empty:
            continue
        if item is None:
            break
        # ★v5.6 C5★ 队列项是 (path, 代数)。比当前代数旧的 = 已被更新的一次切歌取代 → 跳过。
        path, my_gen = item
        with _gen_lock:
            superseded = (my_gen != _play_gen)
        if superseded:
            _log('跳过已被新切歌取代的曲目: %s' % os.path.basename(path))
            continue
        _stop_evt.clear()
        _pause_evt.clear()   # 新曲目一定从"播放中"开始，不继承上一首的暂停态
        result = play_one(path, cur_name)
        name = cur_name[0] or os.path.basename(path)
        if _quit_evt.is_set():
            break
        if result == 'done':
            _log('播完: %s' % name)
            print('DONE ' + name, flush=True)
        elif result == 'stopped':
            _log('被打断: %s' % name)
            print('STOPPED ' + name, flush=True)
        else:
            print('ERR ' + name, flush=True)


def _set_volume(percent):
    try:
        v = max(0, min(100, int(percent))) / 100.0
    except Exception:
        return
    with _state_lock:
        _state['volume'] = v
    _log('主音量 -> %d%%' % int(v * 100))


def _set_duck(percent=None):
    with _state_lock:
        if percent is not None:
            try:
                _state['duck_level'] = max(0, min(100, int(percent))) / 100.0
            except Exception:
                pass
        _state['ducking'] = True
        lv = _state['duck_level']
    _log('DUCK -> %d%%' % int(lv * 100))


def _clear_duck():
    with _state_lock:
        _state['ducking'] = False
    _log('UNDUCK -> 恢复')


def _iter_stdin():
    """按 UTF-8 逐行读原始字节（绕开系统 locale，中文路径必需）"""
    buf = getattr(sys.stdin, 'buffer', None)
    if buf is None:
        for line in sys.stdin:
            yield line
        return
    for raw in buf:
        yield raw.decode('utf-8', 'replace')


def main():
    # 注：_play_gen 的自增已收进 _bump_gen()（见模块顶部），那个函数里有 global 声明。
    # 这里**不要**再加 `global _play_gen` + 直接 += **——曾经就是漏了 global，
    # Python 把 _play_gen 当局部变量 → 一执行到 PLAY 就 UnboundLocalError，
    # 整个播放进程启动即挂、点歌机彻底没声。这跟 player.py 里 global discard_until
    # 是同一个坑：模块级变量在任何函数里做 += 都必须先声明 global。
    if not _HAS_MINI:
        _log('miniaudio 不可用: %s' % _MINI_ERR)
        print('FATAL miniaudio', flush=True)
        return 1
    _log('启动 (miniaudio 就绪)')
    threading.Thread(target=worker, daemon=True).start()

    for line in _iter_stdin():
        cmd = line.strip()
        if not cmd:
            continue
        parts = cmd.split(' ', 1)
        op = parts[0].upper()
        arg = parts[1].strip() if len(parts) > 1 else ''
        if op == 'PLAY':
            if not arg:
                continue
            my_gen = _bump_gen()
            _stop_evt.set()                  # 打断当前曲目
            _play_queue.put((arg, my_gen))   # 带上代数：更旧的会被 worker 跳过
        elif op == 'STOP':
            _bump_gen()   # ★v5.6 C5★ 先作废队列残留项，再停当前曲目
            _stop_evt.set()
            _pause_evt.clear()
            # ★v5.0★ 停止后就没有音乐可压了，闪避态必须一起清掉。
            # 不清的话：闪避中（语音在念）观众「清空队列」→ 播放器 ducking 卡在 true
            # → 下一次 PLAY 起来是静音/几乎听不见，只有再走一轮完整的 DUCK→UNDUCK 才恢复。
            # 这里直接改 state 不调 _clear_duck()，避免日志里冒出一条"UNDUCK -> 恢复"误导排查。
            with _state_lock:
                _state['ducking'] = False
            _log('STOP')
        elif op == 'PAUSE':
            _pause_evt.set()
            _log('PAUSE -> 暂停（位置冻结）')
        elif op == 'RESUME':
            _pause_evt.clear()
            _log('RESUME -> 继续')
        elif op == 'DUCK':
            _set_duck(arg or None)
        elif op == 'UNDUCK':
            _clear_duck()
        elif op == 'VOLUME':
            _set_volume(arg or 100)
        elif op == '__QUIT__':
            break
        else:
            _log('未知命令: %s' % cmd)

    _quit_evt.set()
    _stop_evt.set()
    _play_queue.put(None)
    _log('退出')
    return 0


if __name__ == '__main__':
    sys.exit(main())
