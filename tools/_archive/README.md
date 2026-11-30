# 归档：v5.2 调研期的一次性探针

这些是 2026-11 做 **B 站音源 / AAC 边播边解** 功能之前，用来验证可行性的探针脚本。
功能已全部落地（`lib/bili-music.js` + PyAV 解码），所以它们**没有生产代码引用**，
从 `tools/` 根目录挪到这里归档，避免和日常测试脚本混在一起。

留着不删的原因：里面有当时的实测数据（编码格式、码率、ffmpeg dll 依赖探测结果），
B 站以后改版要重新调研时可以直接翻。

| 文件 | 当时的用途 |
|---|---|
| `probe-bili-music.js` | WBI 签名搜索、取 cid / DASH 音频流、嗅编码和文件头（只下前 300KB） |
| `probe-bili-stress.js` | 连续取流压测，看风控/限流阈值 |
| `probe-aac-playback.py` | 验证 miniaudio 解不了 AAC、需要 PyAV 边播边解 |
| `probe-bili-transcode.py` | 验证转码方案（AAC → WAV/MP3）的耗时和音质 |
| `probe-ffmpeg-dll.py` | 探测 PyAV 自带的 ffmpeg dll 依赖是否齐全 |

**注意**：这些不是测试，不要加进回归流程。真要跑，正装请用 `tools/test-bili-music.js`。
