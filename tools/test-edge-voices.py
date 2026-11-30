# 逐个实测 Edge TTS 全部中文音色是否真能合成（避免"列表有但一用就 403/404"）
import asyncio, io, sys, time
import edge_tts
import soundfile as sf

sys.stderr.reconfigure(encoding="utf-8", errors="replace")

VOICES = [
    ("zh-CN-XiaoxiaoNeural",       "晓晓"),
    ("zh-CN-XiaoyiNeural",         "晓伊"),
    ("zh-CN-YunjianNeural",        "云健"),
    ("zh-CN-YunxiNeural",          "云希"),
    ("zh-CN-YunxiaNeural",         "云夏"),
    ("zh-CN-YunyangNeural",        "云扬"),
    ("zh-CN-liaoning-XiaobeiNeural","晓北(东北)"),
    ("zh-CN-shaanxi-XiaoniNeural", "晓妮(陕西)"),
    ("zh-HK-HiuGaaiNeural",        "晓佳(粤语)"),
    ("zh-HK-HiuMaanNeural",        "晓曼(粤语)"),
    ("zh-HK-WanLungNeural",        "云龙(粤语)"),
    ("zh-TW-HsiaoChenNeural",      "晓臻(台湾)"),
    ("zh-TW-HsiaoYuNeural",        "晓宇(台湾)"),
    ("zh-TW-YunJheNeural",         "云哲(台湾)"),
]

TEXT = "欢迎来到我的直播间，今天玩点好玩的。"

async def one(short, cn):
    t0 = time.time()
    try:
        c = edge_tts.Communicate(TEXT, short)
        audio = b""
        async for ch in c.stream():
            if ch["type"] == "audio":
                audio += ch["data"]
        if not audio:
            return (short, cn, "FAIL", "无音频", 0, 0)
        data, sr = sf.read(io.BytesIO(audio), dtype="float32")
        dur = len(data) / sr
        return (short, cn, "OK", "", round(time.time() - t0, 2), round(dur, 2))
    except Exception as e:
        return (short, cn, "FAIL", str(e)[:80], round(time.time() - t0, 2), 0)

async def main():
    print("== 逐个实测（文本：%s）==" % TEXT)
    ok = fail = 0
    for short, cn in VOICES:
        r = await one(short, cn)
        if r[2] == "OK":
            ok += 1
            print("OK    %-16s %-32s 耗时%5ss 时长%5ss" % (r[1], r[0], r[4], r[5]))
        else:
            fail += 1
            print("FAIL  %-16s %-32s 耗时%5ss  %s" % (r[1], r[0], r[4], r[3]))
    print()
    print("合计: 可用 %d / 失败 %d" % (ok, fail))

asyncio.run(main())
