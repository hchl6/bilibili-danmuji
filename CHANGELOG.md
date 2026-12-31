# 弹幕姬版本记录

> 从 v3 起，功能「添加完毕 + 完全验证没问题」后递增版本号并在此登记（开发/调试过程中不递增）。
> **版本号规则**：v3 → v3.1 → v3.2 → … → v3.5 → v4；v4 系列同样 v4 → v4.1 → v4.2 → …（小版本 +0.1；.5 后跳下一个大版本，如 v3.5→v4、v4.5→v5）
> v3 之前（v1/v2）未做版本记录，从 v3 开始正式登记。

---

## v6.3（2026-12-30）

> 主题：**稳定性 + 架构优化版**（v6.2 之后全部 P0–P4 工作 + 12 月修的两个线上 bug）
> 构建标记：`dm-2612-31A`（12-31 首个：复查小修包 1~6；12-30 曾到 30B）
> 验证（30B 实据）：**52 个 `test-*.js` 全部通过** —— 同一 runner 顺序连跑 48 个直接通过；另 4 个在共享同一 `CODEBUDDY_TOOL_CALL_ID` 时因 WorkBuddy 沙箱 `safe-delete` 批量删除阈值 50 在收尾清理阶段报 `SAFE_DELETE_BULK_CONFIRM_REQUIRED`（业务断言本身全过），分别在独立工具调用下单跑全绿：`test-online-music` 53/0、`test-music-command` 170/0、`test-online-e2e` 54/0、`test-security` 34/0。7 个抽源码测试改 require 模块（`extractFn`/`extractCall`/`extractArrow` 清零）。无头 Edge 三端连接 + 配置兼容 + 7 秒退出零残留实测 **20/20**（CIM 子进程 0 残留、`netstat` 0 LISTENING）。补丁 C 不联网行为单测 **21/0**（变异 **8/8** 精准打红并核对 SHA-256 还原）；toast **22/0**（变异 **2/2** 打红）。本版升版号后已于 2027-01-01 打包并发布（GitHub Release v6.3，`bilibili-danmuji-v6.3.zip`）。
> 验证（2027-01-01 全量实跑）：**53 个 `test-*.js` 全部实跑**，其中 52 个带断言的全部 `rc=0` / 0 失败（合计约 1480 条断言；分 12 批独立 Bash 调用跑，不再触发 `safe-delete` 假红）；2 个无断言诊断脚本见下「2027-01-01 全量回归实跑」段；同日已打包并发布 GitHub Release v6.3。

### 12-31 复查小修包（1~6，保持 v6.3、未打包）
- **补漏轮询加请求硬超时 + 过期轮次自愈**：`lib/history-poller.js` `fetchHistory` 用 `AbortController` + `Promise.race`（哨兵 resolve 防 unhandledRejection）设 5s 超时（`DM_HISTORY_FETCH_TIMEOUT_MS` 可调）；`pollHistory`/`startHistoryPoll`/`stopHistoryPoll` 加代次号 `pollSeq`，stop/重开后过期轮次的结果、游标写入、锁释放一律作废（堵住「gethistory 挂起拖死补漏锁与 connectRoom」）。`test-history-poller` 21→**28**（新增 E 段：挂起超时判负 / start 不拖死 / 过期轮次不注入不回退 / 旧轮次不清新锁），变异 **12/12** 打红
- **在线缓存清理统计真实化**：`lib/online-music.js` `safeUnlink` 返回是否真删除，`cleanCache` 只在真删掉时计 `removed/gone`、新增 `failed` 计数并支持注入 `unlink`；`server.js` 清缓存回执/日志带 `failed`。新增离线单测 `tools/test-online-clean.js` **7/0**（删不掉/抛异常不虚报、目录缺失优雅返回），变异 **3/3** 红；`test-online-music` 53/0
- **透明窗运行目录可隔离**：`overlay/main.js` 日志与 `port.txt` 支持 `DM_SAVE_DIR`（默认不变）；`test-overlay-relative` 改临时隔离目录 + 按 PID 树结束（不再 `taskkill /IM electron.exe` 误杀其它 Electron，不再写真实 `save/overlay.log`）
- **`debugEvent` 收紧本机**：路由 `auth:'none'`→`'local'`（排障开 `DM_DEBUG` 时局域网设备也不能注入假弹幕）；`test-p2-gateway-server` 31→**32**（+T1c）、`test-security` 34→**35**（+A2f）
- **文案/测试卫生/死代码**：`README.md` 与面板点歌机气泡「歌库路径已锁定」改为「可自定义 + 应用生效」；`test-music-api` 仅在真实配置字节变化时才回写（不再无谓刷 mtime）；删 `server.js` 无调用的 `fetchHistory` 薄包装
- 回归（本轮实跑全绿）：`test-stability` 27、`test-session-wiring` 18、`test-event-normalizer-e2e` 31、`test-online-music` 53、`test-panel-render` 80、`test-p4-appjs-split` 12、`check-panel-ids`、`test-music-api` 18、`test-music-command` 170、`test-security` 35、`test-p2-gateway-server` 32。**说明**：12-31 当时只跑了受影响项，全量 53 个已由 2027-01-01 实跑补齐（见下一段）；无头三端连接与 7 秒退出零残留为上轮 30B 已验。

### 2027-01-01 全量 53 个测试回归实跑（保持 v6.3 / `dm-2612-31A`）
- **结果**：**52 个带断言的 `test-*.js` 全部 `rc=0` / 0 失败**（合计约 1480 条断言）；另 2 个诊断脚本无断言级问题（见下）。
- **跑法**：分 12 批独立 Bash 工具调用顺序跑（每批新 `CODEBUDDY_TOOL_CALL_ID`），避开 `safe-delete` 按 tool_call_id 记账阈值 50 的误伤；本轮**未再出现** `SAFE_DELETE_BULK_CONFIRM_REQUIRED`。
- **明细（通过/失败）**：`panel-auth` 40/0、`panel-fold` 24/0、`panel-render` 80/0、`panel-toast` 22/0、`search-controller` 36/0、`frontend-store` 15/0、`p4-appjs-split` 12/0、`ws-gateway` 45/0、`p2-gateway-server` 32/0、`session` 36/0、`session-wiring` 18/0、`connection-registry` 32/0、`heartbeat` 8/0、`exit-supervisor` 17/0、`event-normalizer` 36/0、`event-normalizer-e2e` 31/0、`history-poller` 28/0、`stability` 27/0、`crash-b2-stat` 9/0、`music-command` 170/0、`music-command-e2e` 64/0、`music-api` 18/0、`music-dir` 21/0、`music-library` 30/0、`music-perm` 13/0、`music-queue` 71/0、`music-search` 31/0、`music-service` 35/0、`dm-fallback` 51/0、`online-music` 53/0、`online-e2e` 54/0（真联网：搜歌 / 下载 / PyAV 读到 269.5s）、`online-clean` 7/0、`lx-host` 33/0、`bili-music` 51/0、`bili-vvoucher` 27/0、`bili-cookie-fallback` 27/0、`bili-auth` 22/0、`security` 35/0、`crash-c1` 21/0、`crash-c7-panel` 28/0、`crash-c6-scripts` 22/0、`crash-c34-conn` 8/0、`crash-b4-config` 8/0、`crash-b3-azure-body` 8/0、`crash-b1-stdin` 3/0、`crash-c2-online` rc=0、`disconnect-role` rc=0、`config-rules` 18/0、`text-utils` 31/0、`sapi-path` 6/6。
- **诊断脚本（无断言 / 恒 exit 0）**：`test-azure-tts` 未传 Key → 只做本地音色表自检（通过），线上核对按设计跳过；`test-overlay-relative` 判定「可用方案: A 绝对路径 / B 相对 overlay / C 相对 ./overlay」；`test-e2e-room` 默认房间 `1766744358` 当时 `live_status=0` 未开播、改试 `room=1` 也是轮播（`live_status=2`）→ 两次连接流程 `idle→connecting→resolving→connecting→connected`、B 站认证成功，但窗口内 0 条事件（B 站规则：开播才推互动事件）。「真房间收弹幕」这一步本轮**未覆盖**（非失败）。
- **异常耗时**：`test-crash-c1` **705s**（内含 3 次 `execSync` 查 PowerShell/CIM 进程列表，当时环境 WMI 查询极慢；21/0 全过，非测试失败）；其余 1~115s，全程 05:02→05:24 约 22 分钟。
- **环境干净度核查**：`save/config.json` sha256 `1e2e6458…23a1` 不变、mtime 仍 12-19 05:40；`save/overlay.log`、`save/port.txt` mtime 未变；`save/tmp` 0 项；`save/music-sources/` 三个脚本内容与 mtime（11-15）未变（仅目录 mtime 被测试临时建删碰到，无残留）；进程只剩 5 个 WorkBuddy 自身 node（与跑前一致），无 python/electron 残留；端口 3000/3917/3946/3950/3960 无监听；Temp 中 `test-online-clean` CL5 留下的空目录 `omc-不存在-<ts>` 已删除（`OnlineMusic` 构造器会先 `mkdirSync` 把该「不存在的 cacheDir」建出来——小卫生项，同日已修，见下条）。
- **测试修正（同日，保持 v6.3 / `dm-2612-31A`、未打包）**：`tools/test-online-clean.js` CL5 重写 —— 旧写法把 `cacheDir` 指向不存在的路径，但构造器第 84 行 `mkdirSync` 先把它建了出来，实际测的是「空目录」假场景（`cleanCache` 第 452 行 `readdirSync` 抛错返回 0/0/0 的「目录真不存在」分支从未被覆盖），且每次跑完 Temp 留空目录。新写法：先 `new OnlineMusic`（目录被建出）→ `fs.rmSync` 删掉目录 → 再调 `cleanCache()`，断言返回 0/0/0 **且不重建目录**。`test-online-clean` **7/0**（断言数不变），变异 **1/1**（把缺失目录分支返回值改成 9/9/9 → CL5 变红 rc=1，还原后 `lib/online-music.js` SHA-256 `44ecdbf0…39b34` 与基线一致）；回归 `test-online-music` 53/0；跑完 Temp `omc-*` 残留 0 个。只动测试，运行时代码 / 版本号 / 构建标记均不变。
- **打包与发布（2027-01-01）**：`runtime/python/python.exe tools/pack-share.py` → `bilibili-danmuji-v6.3.zip`（写入 5593 个文件、跳过 346 项、原始 645.2 MB → 压缩 **250.7 MB / 262,903,228 字节**，耗时 42.5 秒；包内校验 6 项全过：关键文件 39 项齐全 / 无 `save/` / 无日志 / 面板无 Azure 入口 / `app.js` 白名单无 azure / 中文名 UTF-8 标志正确）。源码提交 `1493ff9`（`feat: v6.3 稳定性 + 架构优化版 —— 弹幕捕捉稳定性 + P0–P4 架构优化`，55 个文件、+9269/−2899）+ 标签 `v6.3` 推送至 `github.com/hchl6/bilibili-danmuji`（main `b02d86b..1493ff9`）；创建 GitHub Release **v6.3**（release id 505868940）并上传 zip 资产 `bilibili-danmuji-v6.3.zip`：GitHub 回读 `state=uploaded`、`size=262903228`、`digest=sha256:b4120235…849f65b3`，与本地 zip sha256 一致。内部文档 `架构优化方案-2026-12-12.md` 未进仓库（与本机其它内部文档同处理，留在本地）。

### 修复
- **在线搜歌恒 0 条**：Cookie 失效 → B 站回 `code=0` 但 `data` 只有 `v_voucher`（人机验证凭证）、`result` 为空 → `lib/bili-music.js` `_searchRaw` 检测到 `data.v_voucher` + result 空 + 当前带 Cookie 时，清掉 Cookie 用游客态重试一次（`test-bili-vvoucher` 27）
- **Cookie 失效不再"停死"**：`lib/bilibili.js` `handleClose` 判定失效（认证前 1006）→ 清空 cookie 立即游客态重连继续收弹幕（面板仍发 `cookie_invalid` 提示；游客 5 分钟后昵称匿名化为 X***）(`test-bili-cookie-fallback` 27)
- **游客态弹幕捕捉不稳**（稳定性三件套）：
  - 第0步观测：`lib/bilibili.js` `stat` 埋点 + `onWsMessage()`；`server.js` 每 30 秒一行 `[dm-stat] 30s:`（WS包/WS弹幕/去重吞/history收/history注/末次下行/parseErr/状态）
  - 心跳看门狗：75s 无任何下行（`DM_WATCHDOG_SILENT_MS` 可调）→ `terminate()` 主动重连；首重连 30s→5s（`RECONNECT_DELAYS`）；`reconnectAttempts` 改为认证成功才清零
  - gethistory 游标：`>= cursor` + 新增 `historyLastKeys`（session defaults 第 22 字段，同秒不丢不重）；处理完才推游标；失败节流日志 `[补漏] gethistory …`；WS 重连成功立即补拉一次。A 档收尾：轮询抽入 `lib/history-poller.js`（工厂注入可 require），游标边界 `hKey` 补 uid 维度改 `uid|text|timeline`（防同秒不同人同文案共用 key 互顶）；新增不联网行为单测 `test-history-poller` 21/0（变异 8/8 红）
  - 去重按 uid 区分：`recentByTime` 值改 `{ts, uids:Set}` —— 不同 uid 同秒同文案放行（游客刷同梗不再误杀），同 uid 双推副本仍吞
- 录到的 `[dm-stat]`/事件日志实测（12-25）：进场 + 2 条弹幕全部捕获、TTS 播报正常、看门狗无误差触发

### 架构（P0–P4）
- **P0**：心跳（`DM_HEARTBEAT_MS`）/ `ProcessSupervisor` 退出唯一出口 `exitAll()`（三子进程 `getChild` 函数登记）/ 歌库目录可变（`DM_MUSIC_DIR` > `cfg.musicDir` > `save/music`，唯一入口 `applyMusicDir()`）
- **P1**：`lib/session.js` `Session` 对象（defaults 唯一声明 + `dispose()` 全量还原 + 登记定时器 + `keep`）；`state` 仅剩 `cfg/browserGone/lastCookie/myUid`；`lib/connection-registry.js` role 判定（panel/display/OBS UA）
- **P2**：`lib/ws-gateway.js` 路由表（25 条 `wsRoute`；未登记类型拒绝并回执 `未知消息类型，已拒绝: xxx`）；`lib/event-normalizer.js` 统一事件入口 `ingestEvent`（进场双通道判重 `DM_ENTER_DEDUPE_MS`，`shouldSpeak` 读 `dedupeKey/antispamKey`）
- **P3**：P3-1 `SearchController` 统一两套搜索（迟到结果闸门、清空三样清）；P3-2 前端最小 store `dmStore`/`storeSet`（cfg/conn/music/search，渲染缺参读 store）
- **P4**：P4-1 面板 JS 从 index.html 抽 `public/app.js`（`<script src="app.js?v=…">`；`.js` 也 no-cache；index.html 153KB→38.9KB）；P4-2 抽出 `lib/bili-auth.js`（扫码登录）/ `lib/text-utils.js`（7 纯函数）/ `lib/config-rules.js`（sanitizeCfg/validateVoiceCfg 参数化）/ `lib/music-perm.js`（createMusicPerm 工厂）；P4-3 app.js 变双栖（6 处顶层自动执行 `typeof module === 'undefined'` 守卫 + 底部 `module.exports` + `cfgViewHooks` 测试钩子）→ 7 个抽源码测试全改 `require`，**extractFn/extractCall/extractArrow 清零**；A 档收尾再抽 `lib/history-poller.js`（gethistory 补漏轮询，server.js 3560→3477 行，调用点经 4 个薄包装不变）。**注**：方案 P4 第 1 条「server.js 入口只保留启动装配」目前仍属**部分完成**（核心 TTS 调度/事件处理/HTTP 路由仍在 server.js 内）；P3-2 的 `dmStore` 为最小 store（渲染缺参读 store），尚未成为前端唯一数据源。
- **打包脚本 `pack-share.py`（A 档收尾）**：`MUST_HAVE` 补 `public/app.js`、`music_player.py`、`lib/lx-worker.js` 及 `server.js` 硬 require 的全部 lib 模块（防文件被占用跳过后误报打包成功）；引擎白名单去 azure 的替换改由 `strip_azure_js_engine` 同时作用于 `public/app.js`（修复 JS 外链后该步对 index.html 替换 0 处的失效死逻辑），并在包内校验 `app.js` 无残留 azure 白名单。仅改脚本并做内存自测，**本次未运行打包**。

### 新增/更新测试
- 新增/补强：`test-stability` **27**（+S11 模块接线锁，S6/S8/S10 随迁新模块）、`test-history-poller` **21**（补丁 C 不联网行为单测，变异 8/8 红）、`test-bili-auth` 22、`test-text-utils` 31、`test-config-rules` 18、`test-bili-vvoucher` 27、`test-bili-cookie-fallback` 27、`test-p4-appjs-split` 12、`test-frontend-store` 15、`test-search-controller` 36、`test-session` 36、`test-connection-registry` 32、`test-ws-gateway` 45、`test-p2-gateway-server` 31、`test-event-normalizer` 36、`test-event-normalizer-e2e` 31、`test-session-wiring` 18（T1/T2/T3 检查集纳入 `history-poller.js`，18 不变）
- 更新：`test-panel-render`（改 require app.js，80）、`test-panel-fold`（24）、`test-panel-toast`（**22**：T0 导出检查 + T1–T19 原行为 + 新增 T20/T21 节流 4999ms/5000ms 边界行为断言替代被替换的旧 T0a 常量抽取检查）、`test-crash-c7-panel`（28）、`test-music-perm`（13，require lib/music-perm）
- 版本号同步 6 处：index.html 徽标+tooltip、app.js `ui/panel v6.3`、danmaku.html、overlay/main.js、server.js 启动横幅、README.md（构建标记统一 `dm-2612-30B`，版本号保持 v6.3）

---

## v6.2（2026-12-09）

> 主题：**标题行加作者署名**（一处小改动）。v6.1 的面板优化 4 项与 v6.0 的 17 项安全/播放加固全部保留。
> 构建标记：`dm-2612-09C`（同日升版字母递增 09B → 09C）
> 验证：真机截图确认单行不折行、署名灰色小字不抢标题焦点；面板渲染 49 / 折叠 24 / toast 21 / 面板 ID 检查全绿。

### 改动

- `<h1>` 版本徽标右侧加 `<a class="author" href="https://space.bilibili.com/44780177" target="_blank" rel="noopener">by 花吹_花落</a>`
- CSS `.author`：13px / 字重 400 / `var(--dim)` 灰，hover 变 `--accent` 蓝 + 下划线。**必须降级处理** —— h1 是 20px/600 粗体，作者名用同尺寸会抢标题焦点
- `rel="noopener"` 不是装饰：本地服务对本机回环一律放行，点外链时必须切断 `window.opener`，否则外站 JS 可反向操控面板
- 弹幕小窗 `danmaku.html` **未加** —— 小窗是 OBS 抓的直播画面，加字会直接上屏；且他人用分享包时也会挂上作者名
- **顺带修了打包脚本**：`pack-share.py` 原本**无条件**把徽标 tooltip 换成 v4.x 时代的固定文案（那段逻辑是为裁 Azure 入口而写），本版 tooltip 已不提 Azure → 改成**只在 tooltip 真含「Azure」时**才替换，否则会把准确的当版说明换成过期信息

## v6.1（2026-12-09）

> 主题：**电脑端面板体验优化 4 项**。功能一个没加，改的都是「直播时能不能一眼看到、顺手点到」——状态信息分散两处且会整块消失、右栏长到要滚半天、报错只埋在日志里没人翻。
> 构建标记：`dm-2612-09B`
> 验证：**面板渲染 49 项 / 折叠 24 项 / toast 21 项全绿**；并做**真机实测**（隔离实例：端口 3999 + 临时数据目录，零污染），少爷四轮实测全部通过。
> 打包：**已打包** → `bilibili-danmuji-v6.1.zip`（2026-12-09 23:07，5558 文件，644.7 MB → 250.6 MB）。打包脚本本次一并修了一处：徽标 tooltip 原来**无条件**被换成 v4.x 时代的固定文案（那段逻辑本是用来处理 Azure 入口的），现在改成**只在 tooltip 真含「Azure」时**才替换 —— 否则收包人看到的是过期描述。

### 1. 播放状态条（双段合并）
**问题**：朗读状态在左栏 `#nowPlaying`、音乐状态在中栏 `#musicNow`，两处分离；而且 `#musicNow` 没放歌时是 `display:none` **整块消失**。主播得两头看，还看不出「为什么没歌」（是队列空、还是点歌总开关关了）。
**改动**：合并成左栏一条常驻双段横条 `#npBar` —— 左段 `#npSpeech`（🔊 朗读，念完回「空闲」并变灰）、右段 `#npMusic`（在播 = `歌名 - 歌手 ← 点歌人`；有排队 = `队列 N 首等待`；全空 = `未放歌`；功能关 = `点歌未启用`）。
**要点**：中栏 `#musicNow` 原样不动（带暂停/切歌按钮属操作区，且 C9 断言其空闲时必须 `display:none`）；文字**超长才缓和来回滚**（用 `alternate` 而非单向循环，避免跑完瞬跳回起点的闪烁）；`.np-seg{min-width:0}` 是跑马灯能生效的关键（flex 子项默认 `min-width:auto` 会撑破容器）。

### 2. 右栏折叠分组
**问题**：右栏三块（屏蔽设置 5 开关 / 弹幕小窗 5 组 / 点歌机）叠起来很长，直播时想瞄一眼点歌队列得滚半天。
**改动**：标题可点击折叠，状态存 `localStorage['dmj_fold']`，下次打开保持；标题 `::before` 画 `▾`，折叠时 `rotate(-90deg)`。
**要点**：只作用于 `.col-right`，左栏（连接/播报/日志）和中栏（朗读设置）一律不动；**不给内容包新 div** —— 用一条 `.card.folded > *:not(h2){display:none}` 收起来（包层要改几十行 HTML，风险远大于收益）；存档**只存「折起来的」**（展开的不写，存档不会越用越大、将来新增块缺省展开）；恢复只认 `true`（脏数据不会把整栏收起来）；`initRightFold` 三级 key 兜底：`data-fold` 属性 > 标题文本（取 h2 **第一个文本节点**，避开 `?` 图标的 span）> 序号。

### 3. 失败提示 toast
**问题**：所有错误只 `addLog('err', ...)` 进左下角日志区。主播正盯直播间画面/游戏时根本不会翻日志，「点了没反应」只能靠猜 —— 而日志里其实早写着原因。另有 5 个阻塞式 `alert` 必须手动点掉才继续。
**改动**：右上角浮动提示，5 秒自动消失、可点击关闭。接 **11 个关键失败**：被口令拒绝 / 导入歌库 / 在线搜索 / 在线点歌 / 本地点歌 / 未连接 / 与服务断开 / 弹幕姬报错 / 透明窗开关 / 扫码失败 / 字体上传（5 个 `alert` 全替换）。
**要点**：**同标题 5 秒节流 + 同屏最多 3 条**（断线重连若逐条弹会糊成一片，反而淹掉真正要看的那条）；`title` 不许拼动态内容（拼了每次都不一样，节流失效 → 动态原因一律进 `detail`）；主播自己点「断开」不弹错误（用 `dmj_skip_autoconnect` 区分「意外断开」和「我要断开」）；容器 `pointer-events:none` 不挡面板控件；退场用 `setTimeout(200)` 摘节点而非 `animationend`（后台标签页动画可能不跑，事件永不来，节点会永久留着）。

### 4. 真机实测抓到的 2 个 bug（单测测不出）
- **折叠收不干净**：右栏有些 `.row` 自带内联 `style="...display:flex..."`（点歌机「成功提示音/失败提示音」那行），**内联样式优先级高于任何类选择器** → 折叠后那两行照样留在卡片里。修：`display:none !important`（覆盖内联样式的唯一 CSS 手段）。假 DOM 单测没有样式系统，测不到；只能靠源码静态断言（F18~F21）兜住「`!important` 别被人删」。
- **点「?」可能连带折叠**：不折叠原本全靠 tooltip 段对 `.info` 调用的 `stopPropagation`，那属别处逻辑，一改就复发。加 `closest('.info')` 双保险。

### 测试
| 文件 | 项数 | 重点覆盖 |
|---|---|---|
| `tools/test-panel-render.js` | 28 → **49** | N1~N21：三种音乐状态、disabled 文案、超长才滚、超长变短要停滚、缺 querySelector 防御 |
| `tools/test-panel-fold.js`（新建） | **24** | 恢复只认真 `true`、点击翻转、存档不残留、key 优先级、localStorage 不可用不崩、CSS 静态检查、点 ? 不折叠 |
| `tools/test-panel-toast.js`（新建） | **21** | 节流、同屏上限、内容转义、自动/手动关闭、摘节点、容器缺失不崩 |

变异验证均精准打红：`over > 6`→`true`（N16/N17/N19）、删撤销 `roll`（N19）、删 `querySelector` 防御（N20）；删节流（T9/T10）、删上限（T11/T12）、去转义（T6/T7）；`=== true`→真值（F4/F5）、全量存档（F10/F12）、`toggle`→`add`（F11/F12）。

---

## v6.0（2026-12-09）

> 主题：**安全加固 + 防崩溃 + 播放正确性，一次性清掉 17 项欠账**。表面功能没变，但修的都是「平时不出声、出事就致命」的那类问题：崩溃后整个应用消失、第一条弹幕就把进程冻死、点停止后队列永不推进、脚本误杀别人家的程序。
> 构建标记：`dm-2612-09A`
> 验证：**901 项自动化测试全绿**（其中为本次改动新写 86 项专项断言），污染自检干净、零残留进程，主播实测通过。

### A 组 · 安全加固（6 项）
1. **畸形 URL 异常边界** — `decodeURIComponent` 遇非法转义整段抛异常，包进 try 兜底
2. **口令覆盖 `connect/disconnect/test`** — 这三个写操作原来不在 `PANEL_OP_TYPES` 里，局域网设备可无口令停掉弹幕姬；现已纳入鉴权（本机回环仍放行）
3. **WS Origin 白名单** — 校验来源，无 Origin 时放行（照顾 OBS / 工具直连）
4. **Cookie 接口仅本机** — `/api/debug/getcookie` 只在 `DM_DEBUG` 下挂载且限定 127.0.0.1
5. **扫码日志与诊断配置脱敏** — Cookie、Key 不进日志
6. **HTTP 敏感接口鉴权** — `httpOpAllowed(req)` 统一判定

### B 组 · 防崩溃（4 项）
7. **子进程 stdin 的 EPIPE** — 子进程死后管道破裂抛的是**异步 error 事件**，无 listener 就 `uncaughtException` 整个服务没。三处 spawn 补 `stdin.on('error')`，只吞错记日志不抛，恢复交给 exit 处理器
8. **歌库扫描 TOCTOU** — `statSync` 在文件被删后抛异常，「重新扫描」直接崩。新增 `statQuiet()`，扫描入口外层加 try
9. **Azure body 阶段超时** — 超时只覆盖到响应头，body 卡住就**永久挂起**，`synthesizing` 卡死不释放 → 之后所有 TTS 弹幕全堵且日志一条错都没有。同一个计时器覆盖到 body 读完 + 20MB 上限
10. **脏配置冻死进程** — `queueCapacity=0` 时 `while(0>=0)` + 空数组 splice = 死循环，启动后第一条弹幕就把 CPU 打满。抽出 `sanitizeConfig()`，`loadConfig()` 与 WS config 分支都调用；`pumpSynth` 的 while 补 `length > 0`

### C 组 · 播放正确性（7 项）
11. **`PLAY` 写入失败仍标 `playing`** → 队列永久卡死。`playNext()` 检查 `_send()` 返回值，失败回滚四件事（清 current / 放回队首 / 撤单曲冷却 / `playing=false`）
12. **播放进程重启后不续播** → 积压的歌永远躺着。`start()` 末尾补 800ms 自检主动驱动队列
13. **断开后在飞的在线点歌仍入队** → 断开后音乐自己响。`dmOnlineFallback()` 与面板 `musicOnlineEnqueue` 两处加 `sessionId` 校验
14. **扫码换登录态不生效** — 复用连接时没比较 Cookie。新增 `cookieFingerprint()`（`DedeUserID` + `SESSDATA`），指纹变了必须重建
15. **`connectRoom()` 并发重入** → 旧连接被覆盖且无引用可关，旧房间弹幕继续念、定时器各泄漏一份。加 `state.connectSeq` 代次，每个 `await` 后校验，被取代的自己收摊
16. **连续切歌会播已跳过的中间曲** — 共用 `_stop_evt`，B 播放前的 `clear()` 把 C 的打断意图一起抹掉。引入播放代次 `_play_gen`，worker 跳过代数落后的项（且**不发** `STOPPED`，否则 JS 会把队列多推进一次）
17. **启动/停止脚本误杀别人进程** — `findstr ":3000"` 是纯子串匹配，`:30000`/`:13000` 全部命中且无条件 kill。改为按**项目路径**匹配 + 端口精确查找并核验进程归属，别人的程序只报告不动手

### D 组 · 面板与工具
18. **面板三字段未回写**（`queueCapacity` / `maxTextLength` / `enterNameMax`）被全量推送覆盖 → 设备 B 一开面板就把设备 A 的设置改回默认。`applyCfg()` 补 `setIfDiff`
19. **播放测试选错解释器** — 三个播放测试写死 `sys.executable`，在 shell 里拿到的是没装 miniaudio/PyAV 的全局 Python，导致大面积假失败。统一改为自动切到 `runtime/python/python.exe`

### 已知遗留
- `danmakuMode` 是 C7 同类缺口（推但不回写），需两台设备才能复现，本轮暂不处理，详见核心状态文档 §6.3

---

## v5.5（2026-11-30）

> 主题：**点歌机收口，并把 v5.1~v5.4.x 的欠账一次性发版**。缓存不再"认错版本"、慢 CDN 节点不再让观众干等十几秒、同一首歌第二次点几乎 0 毫秒出声。
> 构建标记：`dm-2611-30A`
> 说明：代码注释里标 **v5.4.x** 的那批改动（缓存键 / 慢节点 / 点歌索引）没单独发版，全部并入本版。

### 一、缓存键加入「源内唯一 ID」（修「优先 UP 白设」）
原来 key 只取「歌名|歌手」，而 B 站这两项是从视频标题里扒出来的 —— 同一首歌的**两个不同视频会撞成同一个缓存文件**。后果很实际：点过 A 版（翻唱/AAC 版），后来加了优先 UP 主，再点这首歌时 `findCache` 直接命中旧文件，**连搜索和取流都不做**，优先等于白设。
现在 key 里带上 `bvid / songmid / hash`，各存各的。
- 验证方法：优先 UP 关掉跑一轮 13 首，开 `JLRS*` 再跑一轮 → **5 首 bvid 变了，落盘文件也变成 5 个不同的**，说明旧缓存确实没挡路
- 代价：同一首歌不同版本各存一份，空间由 `maxCache` 总量上限 + TTL + 6 小时定时清理兜住，不再靠"撞车"省

### 二、慢 CDN 节点「低速切换」
`后来/BV1HP4y1X7ye`（9.96MB）：取链只 142ms，**下载 14939 / 9691 / 10522ms**（三次重测都这样，约 680KB/s）；正常节点 6-8MB 只要几百毫秒（16MB/s 量级）。这种节点**不超时、不断线、不报错**，连接超时（5s）和全程超时（90s）都拦不住它。
- 下载 body 从 `arrayBuffer()` 改成**流式读 + 计字节**（`_readBodyWatchingSpeed`）
- 开头 2 秒收不到 2MB 就掐掉，换 `backupUrl` 备用节点；只在**有备用节点**且文件 ≥3MB 时启用（没得换就别折腾）
- 超时原因分开报：「节点太慢（2s 只收到 xxxKB）」，不再伪装成「下载中断」
- 效果：真实慢节点 **14939ms → 1300ms**；假慢服务器（533KB/s，8MB）2179ms 切换后完整拿到

### 三、点歌索引（关键词 → 上次选中的曲目）
缓存只省「下载」，因为算 key 之前必须先搜出 bvid/songmid —— **搜索本身 400ms 起，上游抖动时实测能到 25 秒**。直播间观众反复点同一首歌是常态。
- `.keyword-index.json` 存 `关键词 → 完整曲目(含 bvid)`，TTL 12 小时 / 上限 200 条 / 超量丢最旧
- **按源过滤**：B 站分支只认 `source==='bili'`，否则拿到洛雪那条会白试一次再回退，等于没加速
- `cleanCache` / `stats` 跳过 `.` 开头文件 —— 索引不是音频，被 TTL 清理顺手删掉就白记了；索引临时文件用 `.writing` 不用 `.part`（`.part` 是音频半截、会被无条件删，语义混一起排查会被误导）
- 接线两处：观众弹幕点歌 + 面板点歌的 B 站兜底
- **失效**：优先 UP 名单一改就清空索引（`case 'config'` 里 diff `musicPreferUps`，旧值必须在 `Object.assign` **之前**取，跟 `oldMusicEnabled/oldMusicVolume` 同一个坑）
- 效果：同一关键词 **1053ms → 0ms / 1ms**

### 四、其他收口
| 项 | 内容 |
|---|---|
| 缓存定时清理 | `setInterval(6 小时).unref()`，只清 `save/music-cache`，不动歌库；`unref()` 保证退出不留后台 |
| 死代码 | 删 `MusicService.addFile` / `getTrack`；`start()` 加防重入（原来会覆盖 `this.proc` → 旧播放器变孤儿抢音频设备）；`stop()` 清 `paused` |
| 旧探针归档 | 5 个 v5.2 调研探针移进 `tools/_archive/` + README（git 未跟踪，删了永久丢失，里面是 AAC 转码实测数据） |

### 五、验证
- 全量回归 **19 套件 / 715 项 + overlay 3 方案全绿**，污染自检干净（真实 `config.json` / `music-library.json` md5 未变、无残留进程）
- 热门歌实测三轮 13/13 全成功：优先 UP 关 2098ms → 开 `JLRS*` 735ms → 再点一遍 435ms（13/13 命中缓存）
- 顺手修了 3 条**假失败断言**：`C3` 断言的正是本次改掉的旧语义、`E6/E7/E8` 用「同一关键词」验证缓存（上游两次首选版本会变）、`E7b` 墙钟断言改成「没有取流/下载」的结构断言
- **洛雪链的三个毛病没修**（`LX_PAUSED=true` 生产不跑，修它要重新验证一条死链路）：`URL_TIMEOUT 40s / TOTAL 45s` 且试 3 条 → 观众最坏等 135s；**取链失败不打日志**；正版失败后**降级到「晴天 (KTV版伴奏)」并播放**。恢复洛雪前必先修第三条

---

## v5.4（2026-11-30）

> 主题：**洛雪那套暂存，在线点歌收口到「本地歌库 + B 站」两个源；新增优先 UP 主与五层排序。**（补登）

### 一、洛雪 / 酷我 / 酷狗暂存
`LX_PAUSED = true`：公益源取链不稳、还会返回「KTV 伴奏」这类版本。暂存后点歌只走「本地歌库 → B 站」，B 站成为唯一在线源，取不到就是没找到（所以 B 站重试提到**最少 5 条**，实测取流 130~170ms/条，多试 2 条只多 0.3 秒）。
恢复方法：`server.js` 里 `LX_PAUSED` 改 `false`，洛雪那段自动重新生效。

### 二、优先 UP 主（`musicPreferUps`，默认 `JLRS*`）
专门发高音质音乐的 UP 主（如 `JLRS-LeoFM` 及其矩阵号）在「确实是这首歌」的前提下优先。
- **双路并发**：主关键词一轮 + 「关键词 + UP名」一轮，按 `bvid` 去重合并（实测多 90ms）
- **支持星号通配**：`JLRS*` 覆盖整个矩阵号；不含 `*` 时按**精确相等**匹配（不能用 `includes`，会把 `JLRS-LeoFM2` 也算进来）
- 面板可填，留空=关闭，改完即时生效

### 三、五层排序（搜出来常是翻唱 → 按"是不是这首"优先）
`sink（伴奏/翻唱/鬼畜沉底） → songIn（2 确实对上歌名 / 1 只对上歌手 / 0 判不出） → upRank → matchRank → 播放量`
- **`upRank` 必须排在 `songIn` 之后**：点《孤勇者》时优先 UP 搜出来的是《孤独患者》（同歌手另一首，969 万），只对上歌手，不能被"是他发的"顶到"确实是《孤勇者》"前面
- 贴边匹配（`edgeHit`）单独写，窗口宽度**就是歌名长度**，不留余量；`textHasSong` 的滑动窗口容错放到贴边场景会立刻变松
- `LOOKS_SONG` 闸：标题里得有分隔符/空格/括号才允许宽松匹配，**刻意不含「，。、」**（那是句子断句符）

### 四、cookie 接线 + 抢无损音质
- 原来 `state.cfg.cookie` 全项目零赋值 → **B 站音源永远是游客态**。改为连直播间时把 `fullCookie` 同步给音源（档位是否有提升取决于 Cookie 是不是大会员）
- `fnval` 放宽（`4048` 失败退回 `16`），优先 `dash.flac.audio`（Hi-Res 无损），**刻意跳过 `dash.dolby.audio`** —— 那是 EC-3/AC-3，miniaudio 不支持，选了直接没声音

---

## v5.3.1（2026-11-28）

> 文案改动：观众点歌提示「去网上找」→「**搜索歌曲中**」。（补登）

---

## v5.3（2026-11-27）

> 主题：**点歌来源本地/在线分开 + B 站搜索排序**。（补登）

### 一、点歌来源分开
面板新增「观众点歌搜本地歌库」开关（服务端默认开，只认明确 `false`）。本地关掉就不搜本地、直接走在线回落，两条链路的话术分四种组合各自不同。

### 二、B 站搜索排序
原来 `search()` 压根没排序，谁在前看接口心情。改成按「歌名匹配 / 歌手匹配 / 版本（不是原曲）」打分，**不能只看播放量** —— 实测反例：搜某首歌时播放量最高的那条是鬼畜二创。

---

## v5.2（2026-11-21 ~ 2026-11-24）

> 主题：**在线点歌（B 站视频音源）+ 安全 P0 三连修**。（补登）

### 一、B 站视频音源
`lib/bili-music.js`：WBI 签名、`x/web-interface/wbi/search/type` 搜索、DASH 取流。**B 站给的是 AAC(`mp4a.40.2`) m4s**，miniaudio 只带 mp3/flac/wav/vorbis → 靠 PyAV 边播边解（AAC 是这套方案的硬卡点）。
必须下载不能流式：① CDN 强制 Referer，播放器只能开本地路径（远程 403）② URL 带时效签名 ③ 三道校验（大小/文件头/`.part` 再 rename）必须落盘。
实测 **B 站比洛雪快约 3.5 倍**（颠覆了原预判）。

### 二、安全 P0（三条铁律）
| 问题 | 修法 |
|---|---|
| 面板凭证明文广播 | `NO_BROADCAST_FIELDS` 只剔**真凭证**；`blockWords` / `roomId` 面板要靠广播回填，一起砍会导致屏蔽词空白 |
| 远端可改配置/清口令 | `'config'` 进 `PANEL_OP_TYPES`，远端改配置必须带口令 |
| 多设备配置互相覆盖 | **`config.json` 是唯一权威，`onopen` 只拉不回写**（原来每台设备一连上就全量上传 → 谁最后连上谁说了算） |

---

## v5.1（2026-11-15）

> 主题：**歌库锁定 `save/music` + 几处状态机 bug**。（补登）

- **歌库锁死**：`MUSIC_DIR = join(SAVE_DIR, 'music')`，面板那个路径框只读显示绝对路径。所有路径/配置一律从 `SAVE_DIR` 派生（`CONFIG_PATH`、歌库 `storePath` 全踩过），测试污染判据看**真实文件 md5**
- **修「播放器进程崩了，`queue.current` 却留在原地」**：`playNext` 的条件从 `!playing && !current` 放宽成 `!playing`
- 面板搜索结果点 ＋ → 排到队尾（连点多首按点击顺序播），服务端同时豁免观众级队列规则
- 修一处**权限放大** bug

---

## v5.0（2026-11-15）

> 主题：**把"播放中被语音打断"这条链路全线收拾干净** —— 切歌不再把当前曲弄丢、面板拖音乐音量真的下发到播放器、提示音拆成成功/失败两个开关、允许重复点同一首、点歌权限单独成组、语音一开口音乐压到微微能听见且语速加快。
> 按版本规则，v4.5 之后跳大版本 → **v5.0**（不是 v4.6）。
> 构建标记：`dm-2611-16A`

### 一、切歌：队列空时「不切也不停」

少爷实测现象：队列只剩正在放的那一首时按切歌，**面板歌曲卡变空白，接着暂停报「没有在放的歌」**。

真凶：`skip()` 无条件先 `queue.finished()` 再 `playNext()`，队列空时 `playNext()` 返回 null 且把 `playing` 置 false —— 歌还在播，服务却以为停了。

现在：

| 场景 | 行为 |
|---|---|
| 队列还有待播歌 | 正常切，`skip()` 返回新曲目 |
| 队列空了（只剩正在放这首） | **不切、不停**，`skip()` 返回 `null`，念「队列暂时没有歌曲」 |

面板那条「切歌」按钮和弹幕口令走同一个 `skip()`，行为一致。

### 二、面板拖音乐音量没反应（真凶是取值顺序）

少爷原话：「点歌 UI 面板手动改数值音量没变化，弹幕口令没问题」。

`case 'config'` 里原来是先 `Object.assign(state.cfg, msg.cfg)` 合并新配置，**之后**才 `const oldMusicVolume = state.cfg.musicVolume` —— 取到的"旧值"其实已经是新值，下面新旧 diff 永远相等 → 只写 `config.json`，从不通知播放进程。

弹幕口令走 `applyMusicVolume()` 直连播放进程，所以不受影响 —— 这就是「口令没问题、面板没反应」的原因。

修法：`oldMusicEnabled` / `oldMusicVolume` 全部提升到 `Object.assign` **之前**。并加静态锁 K.17 钉死顺序，谁都别再挪回去。

### 三、提示音拆成「成功」「失败」两个开关

原来只有一个「点歌结果语音播报」，要么全念要么全哑。现在：

| 开关 | 管什么 | 默认 |
|---|---|---|
| 点歌成功提示音 `musicTtsOk` | 点歌成功、切歌、暂停/继续、取消点歌、音量调整、队列查询… | 开 |
| 点歌失败提示音 `musicTtsFail` | 没找到这歌、被拒（权限/冷却/上限）、队列空、歌名太长… | 开 |

旧字段 `musicReadDanmaku` 标记【已弃用 v5.0】，老配置首次启动时一次性迁移成两个新开关（旧值是关 → 两个都关；旧值是开 → 两个都开），用户不用重设。

分流靠 `say(text, kind)` 的第二个参数：`kind==='fail'` 走失败开关，其余走成功开关。**只影响语音，不影响日志** —— 关掉提示音，日志照常记录，排查时还有据可查。

### 四、允许点重复的歌 `musicAllowSameSong`

默认仍拦（避免有人刷 20 首同一首）。勾上后：

- 队列里已有的歌可以再点
- **正在放的那首也可以再点**（会排到队尾再放一遍）
- 但**每人上限 / 池容量 / 黑名单照样生效** —— 这个开关只放开"重复"，不放开"刷屏"

### 五、点歌权限单独成组 `musicPermAdd`

权限矩阵第一行新增「点歌」× 房管/粉丝/非粉丝。**默认三个全勾** —— v5.0 之前点歌对所有人开放，升级不能悄悄收窄。其余四项（切歌/暂停/清空/调音量）仍是默认只勾房管。

被拒时念「你没有点歌权限」，日志记 `弹幕点歌被拒（无点歌权限）`。

### 六、语音一开口：音乐压到 4%，语速 +15

原来闪避降到 15%，音乐还听得挺清楚，盖语音。现在：

| 项 | 旧 | 新 |
|---|---|---|
| 闪避等级 | 15% | **固定 4%**（微微能听见） |
| 语速 | 不变 | 音乐在播时 **+15** |

两个设计取舍：

- **闪避等级直接硬编码成常量，不再读 `cfg.musicDuckLevel`**。面板本来就没这个控件，老 `config.json` 里存着旧默认 15；改默认值对老存档不生效，还得写迁移。只认常量 → 旧存档自然失效，零迁移代码。
- **语速 +15 只在音乐真在播时生效**。无条件加等于偷偷把全局语速从 50 拉到 65，跟"提示音让路"毫无关系，还会跟用户自己设的语速叠加。这么设计的目的很明确：语音说完得快一点，音乐被压住的时间就短一点。
- 语速偏移收口成 `speechRate()` 单一出口，**4 处取语速的地方（合成 + 3 处 SAPI 兜底）全部改走它** —— 分散写早晚漏一处，症状是"晓晓音色加速了、系统语音没加"，极难察觉。K.19 静态锁钉死。

#### 顺手逮到并修掉一个老 bug：闪避卡在 4% 再也恢复不了

降到 4% 之后复盘才暴露出来（15% 时代它一直存在，只是"闷一点"没人察觉）：

`_onDone()` 里第 178 行先 `this.playing = false`，第 184 行队列空了才调 `this.unduck(true)`；而旧 `unduck()` 第一行是 `if (!this.playing) return false` —— 走到那里时 `playing` **已经是 false**，于是直接 return，`UNDUCK` 永远发不出去。

后果链条：放着歌 → 观众发弹幕触发闪避 → 这首歌正好播完、队列空了 → 播放器 `ducking` 卡在 true → **下一次点歌一响起来就是 4% 音量，几乎听不见**，直到某次语音完整走完一轮闪避循环才恢复。

修法三层：

| 层 | 改法 |
|---|---|
| 服务端（根因） | `unduck()` 改用 `this.ducked` 标志判断，**不再看 playing**；压过就必须恢复 |
| `stop()` | 主动清掉 `ducked` 和残留的 unduck 定时器（STOP 会连带让播放器清闪避态，两边保持同步） |
| 播放器兜底 | `music_player.py` 收到 `STOP` 时直接清 `ducking`（不调 `_clear_duck()`，避免日志里冒一条误导排查的「UNDUCK -> 恢复」） |

回归锁：服务层 F4/F5/F6 —— 断言「闪避后歌自然播完 → 日志里必须出现 UNDUCK」，旧代码必然红；F6 顺带验证恢复后的幂等（重复 unduck 不重复下发）。

面板无新增控件（少爷要求「不做选项，固定减小」）。

### 七、新增「音量50」绝对值口令

v4.5 只有相对加减（音乐大声点/音乐小声点 ±10%），这次补上绝对值：`音量50` / `音量 50` / `音量:50` / `音量50%`，clamp 到 0-100。走同一套 `musicPermVolume` 权限和 `applyMusicVolume()` 收口。
**仍然故意不做「音量加」式的裸数字玩法**，也不收「把音量调成一半」这种自然语言 —— 直播弹幕里误触发的代价太大（一发能把音量设成 0）。

### 八、口令收口（每个操作只留一个主口令）+ 权限矩阵加问号气泡

面板权限矩阵原来只有干巴巴的「点歌 / 切歌 / 暂停播放 / 清空队列 / 调音量」× 房管/粉丝/非粉丝，**谁也不知道观众该打什么字**。加气泡时顺手暴露了另一个问题：口令别名太多，气泡写不下、观众也记不住。

于是两件事一起做（少爷定）：

**1. 口令砍到只剩主口令**，宽容别名全删：

| 操作 | 旧口令（已删） | 现在只剩 |
|---|---|---|
| 点歌 | 点播 / 點播 | `点歌 歌名` |
| 切歌 | 下一首 / 下一曲 / 跳过 / 换一首 | `切歌` |
| 暂停 | 暂停 / 暂停一下 / 暂停播放 / 停止 / 停止播放 / 停止音乐 | `暂停音乐` |
| 继续 | 继续播放 / 恢复 / 恢复播放 / 播放 / 接着放 | `播放音乐` |
| 清空 | 清除队列 / 清空歌单 / 清空 / 清除 / 全部清空 / 停止点歌 | `清空队列` |
| 音量 | 音量加/音量＋/加音量/减音量/调大音量/调小音量/大声点/小声点/大声一点/小声一点/响一点/轻一点… | `音乐大声点` / `音乐小声点` / `音量50` |

唯一的例外是**繁体写法**（點歌 / 暫停音樂 / 清空佇列 / 音樂大聲點…）—— 那不是别名，是同一句口令的字形变体，用繁体输入法的观众照样打得出，留着不增加记忆负担。

> ⚠️ 删别名是有代价的：观众习惯的「下一首」「停止」「继续播放」现在会被当**普通弹幕朗读**出来。这是刻意选择的取舍 —— 口令表干净、主播在直播间讲一遍就够，比"支持十种说法但没人记得住"更有用。

**2. 气泡只写口令本身**，不再写解释：

| 操作 | 气泡内容 |
|---|---|
| 点歌 | `点歌+歌名` |
| 切歌 | `切歌` |
| 暂停播放 | `暂停音乐、播放音乐` |
| 清空队列 | `清空队列` |
| 调音量 | `音量50、音乐大声点、音乐小声点` |

气泡复用面板已有的 `.info` + `data-tip` 机制（`.info` 类名只归问号气泡，日志里那些是 `.dm/.enter/.sys/.err`，别再撞车）。

测试上加了一条**反向断言**（I.2 / K6）：不只验证"新口令能用"，还要验证"删掉的旧别名真的不再是指令"。只测正向的话，删不干净的症状极隐蔽 —— 观众打「清除队列」，弹幕不朗读、日志里也没有清空记录，两边都以为是别的问题。

顺带统一了一处分类：`清空队列` 时的「队列本来就是空的」从成功提示音改归失败提示音（属于没做成），否则用户嫌吵关掉失败提示，这句还会冒出来。

### 九、README 补上点歌机章节

README 之前停在 v4.2，而且**整篇没有点歌机** —— 观众口令表、权限矩阵、队列规则全在 CHANGELOG 里翻。现在补齐：版本号、九类口令对照表、5×3 权限矩阵、队列规则、闪避行为。

### 十、测试冲掉真实歌库（`DM_SAVE_DIR` 隔离的第二处漏网）

`CONFIG_PATH` 上次改成从 `SAVE_DIR` 派生之后，**歌库路径还在走 `MusicService` 的默认值** `path.join(root,'save','music-library.json')`，`root = __dirname` → 绕过 `DM_SAVE_DIR` → 端到端测试的「清空歌库 + 导入 3 首测试曲」直接把少爷真实 21 首歌库冲成 3 首临时曲（实测症状：点「唯一」「光年之外」提示没找到这首歌）。

修法：`storePath: path.join(SAVE_DIR, 'music-library.json')`，与 `CONFIG_PATH` 同一个真相来源。K.16 加静态锁。

⚠️ 同源的诊断陷阱记一笔：**判据必须是「真实那个文件 md5 有没有变」**，不是「新目录有没有生成文件」—— 新目录生成了 `port.txt` 会给人"隔离已生效"的假阳性。

### 测试

全绿，合计 **417** 项：
command **151** / command-e2e **62** / queue **46** / music-service **31** / music-library **30** / panel-auth **29** / panel-render **28** / music-api **18** / music-player.py **15** / music-pause.py **7** / check-panel-ids（124 id / 39 点歌机元素）

新增关键回归锁：

| 锁 | 防什么 |
|---|---|
| F2b | 闪避必须**实际下发 4%**（只看 `duck()` 返 true 证明不了发的是几），证据取播放器 stderr 回显 `[music] DUCK -> 4%` |
| F4/F5/F6 | 闪避后歌**自然播完**仍必须发出 UNDUCK（旧代码因 `playing` 已为 false 而丢掉）；恢复后重复 unduck 幂等 |
| K.18a/b/c | 服务端与播放器的 `DEFAULT_DUCK` 必须都是 4，且 `duck()` 不许再读 cfg |
| K.19a-d | 语速必须走 `speechRate()` 单一出口，且偏移只在音乐真在播时生效 |
| K.20a-d | 权限矩阵 5 个操作各有问号气泡，且气泡里**真有对应口令关键词**（不是只有一句"管权限"） |
| K.21a/b/c | `unduck()` 用 `ducked` 标志判断不再看 `playing`；播放器 STOP 时清闪避态 |
| O1/O3（e2e） | 音乐没在放 → 不加速；在放 → 验证 `+15` 的**算术关系**（不写死数字） |
| K.16 / K.17 | 歌库路径派生、`oldMusicVolume` 取值顺序 |

**顺手修掉三处"假失败"**：`test-music-service` / `test-music-command-e2e` / `test-music-api` / `test-music-player.py` 的「无残留进程」断言原来全局扫 python 进程，把少爷常驻的面板服务判成"测试漏杀"。全部改成**起测前拍 pid 基线，只判本次新增**。
→ 沉淀成规矩：**新写任何"无残留"断言，第一步就是拍基线。**

---

## v4.5（2026-11-13）

> 主题：**音量两条路，各管一段** —— 面板上是精确绝对值（想设 37 就打 37），弹幕里是相对加减 ±10%（观众想听清喊「大声点」就行，不用先算数字）。顺手把「测试会改用户真实配置」这个老问题彻底堵死。
> 构建标记：`dm-2611-15A`

### 一、面板：播报音量加精确输入框

原来播报音量只有一根滑块 + 一个百分比文字，拖半天对不准。现在滑块右边是数字输入框，**双向同步**：

| 操作 | 效果 |
|---|---|
| 拖滑块 | 数字框跟着变，实时下发服务端 |
| 在数字框打字 | 只放行数字，回车或点别处生效，clamp 到 0-100 并回推滑块 |
| 输入空/非法 | 回退到滑块当前值（不会突然静音） |

音乐音量本来就有输入框，这次统一走同一套 clamp 规则。

### 二、弹幕口令：调音乐音量，每次 ±10%

新增 2 类指令（20 条别名，含全角 `＋/－`）：

| 方向 | 别名 |
|---|---|
| 加 10% | `音量加` `音量+` `音量＋` `加音量` `音量增` `调大音量` `声音调大` `大声点` `大声一点` `响一点` `声音大点` `音乐大声点` `音乐大声一点` |
| 减 10% | `音量减` `音量-` `音量－` `减音量` `调小音量` `声音调小` `小声点` `小声一点` `声音小点` `音乐小声点` `音乐小声一点` `轻一点` `轻点声` |

设计取舍：

- **只做加减、不做绝对值口令**。观众想听清会说「大声点」，让他先算一个数字再打字是反人类的；而且绝对值口令一旦误触发，一发就能把音量设成 0 或 100，比 ±10% 危险得多。绝对值交给面板。
- **别名都带「点/一点」这类请求语气词**，避开 `大声`/`小声` 裸词 —— 那可能是观众在聊别的事（「小声点说话」）。`跑调大一点`、`轻点一下` 都不会被误吃。
- **到顶到底给一句提示就停**（「音量已经最大了」），不重复下发 `VOLUME`，免得观众以为没生效疯狂刷指令。
- **暂停中、没在放歌时也能调**：音量是设备属性，不该被「没在播」卡住。冷场时观众喊「小声点」也该有反应。
- **不吃点歌冷却**：音量口令跟点歌配额无关（有人被 120 秒冷却卡着，不代表他不能调音量）。

执行链路收口成一个函数 `applyMusicVolume(v)`：**改 cfg → clamp → 推播放进程 → 广播面板 → 防抖存盘**。面板输入和弹幕口令共用这一条路，避免两处各写一套导致「面板显示 60 实际 40」。

### 三、音量口令单独一组权限

权限矩阵从 3 行变 **4 行**：

| 操作 | 房管 | 粉丝 | 非粉丝 | 默认 |
|---|:--:|:--:|:--:|---|
| 切歌 | ☑ | ☐ | ☐ | 只勾房管 |
| 暂停/继续 | ☑ | ☐ | ☐ | 只勾房管 |
| 清空队列 | ☑ | ☐ | ☐ | 只勾房管 |
| **调音量** | ☑ | ☐ | ☐ | 只勾房管 |

音量**独立成组**而不是复用「暂停」那组：调音量的风险和暂停完全不同（观众能把音乐调到听不见），该单独控制。

### 四、★修掉「测试会改用户真实配置」★

**现象**：少爷打开面板测试，一点声音都没有 —— TTS 无声、音乐无声，很容易误判成功能坏了。

**根因（两层，第一层修完才发现第二层）**：

1. E2E 测试为了不突然出声，把 `volume:0 / musicVolume:0` 通过 `send` 下发；被测服务是**真 server.js**，顺手写进了用户真实 `save/config.json`
2. 加 `DM_SAVE_DIR` 环境变量覆盖 `SAVE_DIR` 后**照样被改** —— 因为 `server.js` 里还有个**独立的**

   ```js
   const CONFIG_PATH = path.join(__dirname, 'save', 'config.json');   // ← 硬编码，绕过 SAVE_DIR
   ```

   `loadConfig`/`saveConfig` 全走这个，`SAVE_DIR` 只管了 tmp / events.log / port.txt。**改了 SAVE_DIR 等于没改。**

**修法**：
- `SAVE_DIR` 定义上移到文件顶部（配置持久化之前），`CONFIG_PATH = path.join(SAVE_DIR, 'config.json')` —— 只有这一个真相来源
- 设了 `DM_SAVE_DIR` 就打印一行「运行数据目录 = 」，隔离没生效时日志里一眼可见
- `test-music-command-e2e.js` / `test-music-api.js` 都改用临时目录（`save/tmp/_test-*/save`），跑完自动删除
- 测试里加断言 `A3 测试隔离生效`：srvOut 里必须出现那行日志，否则直接 FAIL
- 再加两条静态回归锁：`K.14 CONFIG_PATH 从 SAVE_DIR 派生` / `K.15 CONFIG_PATH 不许硬编码 __dirname`

**顺带恢复被污染的真实配置**：`volume` 0→50、`musicVolume` 0→80、`musicPermClear.guest` true→false（旧 E2E 勾上非粉丝后留在真实配置里的，导致「观众能清空队列」）。

**同一个坑还有第三处**：`test-music-service.js` 拿用户真实 `save/music-library.json` 当测试曲库 —— 先备份 → 删掉 → 跑 → 再写回。但「写回」不在 `finally` 里，**中途抛错就等于把歌单删了**。现改为 `MusicService` 支持独立的 `storePath` 选项（`root` 同时决定 `music_player.py` 在哪，不能动），测试把歌库指到 `save/tmp/_test-music-root/`，彻底不碰真实文件。

### 五、测试

| 测试 | 结果 | 新增覆盖 |
|---|---|---|
| `test-music-command.js` | **91 → 115** | H2 音量组 13 例（±10%、上下边界、权限位、暂停中可调、无歌可调、不吃冷却）、别名表 38 → 52 条、日常弹幕新增 6 条音量裸词、K.11-K.15 接线断言 |
| `test-music-command-e2e.js` | **42 → 50** | A3 隔离断言、N 组音量口令 7 例（40→50→40、面板广播、观众被拒、勾上非粉丝后放行） |
| 其余 | 不变 | queue 42 / service 24 / library 30 / api 18 / panel-auth 29 / panel-render 28 / player.py 15 / pause.py 7 / check-panel-ids |

合计 **358 项断言全绿**。

### 六、升级注意

- **必须 Ctrl+F5 强刷**：音量那栏 DOM 变了（`volumeVal` 文字 → `volumeNum` 输入框），缓存的老 JS 会找不到元素
- 面板元素从 121 → 124 个 id（点歌机 31 → 34）

---

## v4.4（2026-11-13）

> 主题：**主播要全权，观众要有分寸** —— 「停止」改「暂停」并可原位续播；切歌/暂停/清空队列三项操作各自可勾选「房管 / 粉丝 / 非粉丝」谁能用；主播本人点歌不吃冷却、不占个人名额；本机面板直接可用，局域网远端必须过口令。
> 构建标记：`dm-2611-14A`

### 一、「停止」改「暂停」+ 继续播放

面板原本只有一个「停止」（一发 STOP，歌直接没了，队列里那首也被消耗掉）。v4.4 改成**暂停 / 播放**二态按钮：

| 按钮态 | 点击后 | 效果 |
|---|---|---|
| 显示「暂停」（有歌在放） | 发 `PAUSE` | 播到哪停到哪，设备时钟保持，**恢复后从原位继续**，不重头 |
| 显示「播放」（已暂停，带 `.on` 高亮） | 发 `RESUME` | 从暂停点续播 |
| `disabled`（队列空） | — | 没歌时不可点 |

实现要点（`music_player.py`）—— 这里**没有**用 `dev.stop()` + 重建设备那套：

```python
if _pause_evt.is_set():
    need = yield array.array('h', bytes(want * 2))   # 送静音，但不消费解码流
    continue
```

- 在 `_duck_gen` 生成器里检测暂停标志 → **只往设备送静音样本，不读解码器** → 设备时钟照走（不 underrun、不爆音），解码位置原地冻结 → 恢复即原位
- 为什么不用 `dev.stop()`：那样要自己算播放进度再 `seek`，而 `stream_file` 不支持任意跳转，只能整个重开 → 一定重头
- 每首曲子开始时 `_pause_evt.clear()`，`STOP` 时也 clear，避免暂停态泄漏到下一首
- **暂停期间观众点歌照常入队，但不会自动起播** —— `playing`/`current` 都还在，「空队列立刻起播」条件不成立。刻意为之：主播按了暂停，就不该被观众顶起来

### 二、权限矩阵：三操作 × 三角色

面板新增 3 行 × 3 列勾选（`musicPermSkip*` / `musicPermPause*` / `musicPermClear*`）：

| 操作 | 房管 | 粉丝 | 非粉丝 | 默认 |
|---|:--:|:--:|:--:|---|
| 切歌 | ☑ | ☐ | ☐ | **只勾房管** |
| 暂停/继续 | ☑ | ☐ | ☐ | **只勾房管** |
| 清空队列 | ☑ | ☐ | ☐ | **只勾房管** |

- **「粉丝」的定义**：关注了主播就算。复用现有 `ensureFanFresh()` + `state.fanCache.ids`（粉丝列表 TTL 120s），再叠加 `state.fanRecent`（`INTERACT_WORD_V2` msgType=2 关注事件即时标记，不用等下一个 TTL）
- **无 Cookie / 无 `myUid` → 无法判定关注关系 → 按非粉丝处理**（宁可少放行）
- **暂停与继续共用同一组权限**：能暂停的人自然也能继续，不拆两套勾选
- **降级省请求**：`if (!!perm.fan === !!perm.guest) return Promise.resolve(!!perm.fan)` —— 粉丝档和非粉丝档结论相同就不必去查粉丝列表，省一次 HTTP
- **主播始终全权**，不受矩阵约束（`isMusicAdmin` = 房管 或 uid == 主播 uid）

### 三、主播点歌豁免

`checkRules(track, uid, uname, bypass)` 新增 `bypass`：

| 规则 | 主播能否豁免 |
|---|---|
| 单曲冷却（同一首歌的重复点播间隔） | ✅ 豁免 |
| 每人上限（`musicUserMax`） | ✅ 豁免 |
| 观众冷却（`musicCooldown`） | ✅ 豁免 |
| **点歌池容量（`musicQueueMax`）** | ❌ 不豁免 |
| **黑名单** | ❌ 不豁免 |
| **重复歌（正在放的那首）** | ❌ 不豁免 |

取舍理由：豁免是为了让主播调试/自己放歌时不被冷却和名额卡住；但容量和安全边界属于全局约束，主播超了也该拦 —— 否则主播一人能把池子塞爆，观众的体验就没了。

顺带修了一个**每人上限形同虚设**的 bug：原 `checkRules` 只数 `items` 不数 `current`，某人第一首被提成「正在播」后，再查他时 `items` 里已经没有他了 → `musicUserMax=1` 实际能占 2 个位。现在统计含 `current`。

### 四、面板操作口令（安全收口）

发现一个真实安全面：`server.listen(port)` 没绑 host → 监听 `0.0.0.0` → 局域网内任何设备都能打开面板，而且播放控制按钮（切歌/暂停/清空/删歌/导入/删库）**没有任何鉴权**。

新增 `lib/panel-auth.js`：

| 来源 | 规则 |
|---|---|
| 本机（`127.0.0.1` / `::1` / `::ffff:127.0.0.1`） | **免口令**，开箱即用 |
| 局域网远端 + 已设口令 | 必须带对 `musicOpPassword` |
| 局域网远端 + **没设口令** | **一律拒绝**（绝不默认放行） |

覆盖 11 个写操作：`musicEnqueue` `musicSkip` `musicStop` `musicPause` `musicResume` `musicRemove` `musicClearQueue` `musicVolume` `musicImport` `musicDeleteTrack` `musicClearLibrary`。只读消息（`config` / `ping` / `musicSearch`）不拦。

口令存入 `SENSITIVE_FIELDS`，**不落盘**到 `config.json`，前端存 `localStorage['dmj_music_pwd']`。

### 五、指令模块重写（`lib/music-command.js`）

**修掉 3 个静默失效 bug**（都是零报错，最难查的那种）：

| 现象 | 根因 |
|---|---|
| 「停止点歌」没反应 | 首字快速筛 `FIRST_CHAR_OK` 里没有「停」→ 指令在第一步就被丢了 |
| 「清除队列」没反应 | 同上，且 `clear` 组压根没有「清除队列」这个别名 |
| 「取消点歌」没反应 | 同上，首字筛里没有「取」 |

**v4.4 直接删除 `FIRST_CHAR_OK` 白名单** —— 这个「优化」省下的那点算力，换来的是三个功能静默失效，不值。改全正则匹配。

**架构：同步识别 + 异步执行分离**。这是必须拆的：

```
match(ev)  → 同步纯识别，返回 {action, text} 或 null
run(m, ev) → 异步查权限 + 执行
```

原因：权限矩阵里「粉丝」判定要查粉丝列表（异步）。如果整条指令做成异步，那**「这不是指令」的判断也变异步了** → `handleMusicCommand` 返回 Promise（真值）→ 所有普通弹幕都会被当成指令吞掉。服务端用 `musicCmdChain` 串行链保证执行顺序，但识别必须同步返回布尔。

**全串匹配必须前置，前缀匹配垫底**：`add`（点歌）是唯一前缀匹配，它抢在「点歌台」前面会把它吃成「点歌 台」→ 回「没找到台这歌」。所以 8 条全串指令先判，「点歌」永远最后。

指令表（8 类共 **57 条**别名）：

| 指令 | 条数 | 别名 |
|---|:--:|---|
| 点歌 | 4 | 点歌 / 點歌 / 点播 / 點播 |
| 取消 | 4 | 取消点歌 / 取消點歌 / 退歌 / 不点了 |
| 查队列 | 8 | 点歌台 / 點歌臺 / 查看队列 / 查看佇列 / 看队列 / 我的歌 / 歌单 / 歌單 |
| 暂停 | 10 | 暂停 / 暫停 / 暂停播放 / 暫停播放 / 停止 / 停止播放 / 停止音乐 / 停止音樂 / 暂停一下 / 暫停一下 |
| 继续 | 9 | 继续播放 / 繼續播放 / 播放 / 恢复 / 恢復 / 恢复播放 / 恢復播放 / 接着放 / 接著放 |
| 切歌 | 7 | 切歌 / 下一首 / 下一曲 / 跳过 / 跳過 / 换一首 / 換一首 |
| 删歌 | 4 | 删歌 N / 刪歌 N / 删掉 N / 刪掉 N |
| 清空 | 11 | 清空队列 / 清空佇列 / 清空歌单 / 清空歌單 / 清除队列 / 清除佇列 / 清空 / 清除 / 全部清空 / 停止点歌 / 停止點歌 |

**故意不收裸「继续」**：直播弹幕里「继续」太常见（「继续加油」「继续播啊」），收进来会把正常弹幕吞成指令。只认「继续播放 / 播放 / 恢复」这类明确表述。

### 六、迟到事件防护

播放进程的 `DONE/STOPPED/ERR` 是**异步行**回来的，可能晚于下一条 `PLAY`。典型翻车场景：

```
关点歌 → stop() → 发 STOP
立刻点歌 → playNext() → 发 PLAY
   迟到的 STOPPED 到达 → 把新曲目的 playing 清掉
→ 面板：以为没在放（但队列还有 1 首）→ 暂停/继续按钮全失效
```

修法：`_staleEvent(name)` 用 `path.basename` 比对当前曲目文件名，对不上就丢弃并打日志「忽略迟到的 STOPPED: xxx」。

### 七、测试

| 测试文件 | 结果 | 覆盖 |
|---|---|---|
| `test-music-command.js` | **91/91** | 20 条日常弹幕不误触发、指令格式、队列规则、权限矩阵 15 例、38 条别名识别（覆盖全部 8 类指令）、静态接线断言 |
| `test-music-command-e2e.js` | **42/42** | 真起服务 + 注入弹幕 + 暂停/权限矩阵/主播豁免全链路 |
| `test-music-queue.js` | **42/42** | 含 L 组 bypass 8 例（豁免冷却/名额，不越容量/黑名单/重复歌） |
| `test-panel-auth.js` | **29/29** | 本机识别、远端必须带对口令、11 写操作全覆盖、只读不拦 |
| `test-panel-render.js` | **28/28** | 状态渲染、异常输入不崩 |
| `test-music-service.js` | **24/24** | 连播/切歌/停止/闪避/规则透传/无残留 |
| `test-music-library.js` | **30/30** | 歌库导入与评分 |
| `test-music-api.js` | **18/18** | 真服务 + WS 全流程 |
| `test-music-player.py` | **15/15** | FLAC/MP3/STOP 打断/切歌/干净退出 |
| `test-music-pause.py` | **7/7** | 暂停送静音、不消费解码流、恢复原位、真实计时（暂停 3s → 总时长 +3s） |
| `check-panel-ids.js` | 通过 | 121 个 id / 120 引用 / 点歌机 31 元素齐全 |

合计 **326 项断言全绿**。

### 八、升级注意

- **面板必须 Ctrl+F5 强刷**：`index.html` 内嵌 JS 会被整页缓存，普通 F5 可能命中旧版
- **老配置自动兜底**：权限矩阵字段缺失/类型不对 → 一律回「只勾房管」；`musicQueueMax` 兜底 1–20（默认 20）、`musicUserMax` 兜底 1–10
- **口令不回显**：`applyCfg` 不写回口令输入框，值存 `localStorage`
- **顺手修了个僵尸字段**：`musicReadDanmaku`（点歌结果语音播报开关）之前前端有 UI 但服务端没接，现已接上 —— 关掉时点歌反馈只进日志不出声

---

## v4.3（2026-11-13）

> 主题：**点歌机从面板走向弹幕** —— 观众打一句话就能点歌，房管能远程切歌删歌；同时按实际使用把队列容量定下来（池 20 / 每人 10）。
> 构建标记：`dm-2611-13A`

### 一、弹幕点歌（新功能）

指令表（`lib/music-command.js`）：

| 指令 | 写法 | 谁能用 |
|---|---|---|
| 点歌 | `点歌 光年之外` / `点歌光年之外` / `点播` / 繁体`點歌` | 所有人 |
| 取消自己的 | `取消点歌` / `退歌` / `不点了` | 所有人（只动自己的） |
| 查队列 | `点歌台` / `查看队列` / `我的歌` | 所有人 |
| 切歌 | `切歌` / `下一首` / `跳过` | 房管、主播 |
| 删歌 | `删歌 3` | 房管、主播 |
| 清空 | `清空队列` / `停止点歌` | 房管、主播 |

设计取舍（调研了点歌姬 / MusicMini / bilibili-ordersong-plugin 之后定的）：
- **不加 `#` 前缀**：中文场景观众习惯直接说「点歌 xxx」，加前缀只会增加门槛
- **不取搜索结果第一条**：点歌姬被观众吐槽「点错版本」正是这个原因；这里走本地歌库评分排序（歌名精确 > 前缀 > 包含，歌手加分，变体扣分）
- **两级权限**：观众只能取消自己的；切歌/删歌/清空限房管与主播（`isAdmin` 或 uid == 主播 uid）
- **指令弹幕本身不朗读**，改为朗读执行结果（否则观众会听到「点歌光年之外」这句废话）
- 反馈文案走 `kind='music'`，**豁免弹幕字数限制**（长歌名不会被整句丢弃）

### 二、队列容量按实际使用定稿

- `musicQueueMax` 点歌池总容量 → **20 首**（服务端兜底范围 1–20）
- `musicUserMax` 每人上限 → 可设 **1–10 首**
- 新增面板开关 **点歌结果语音播报**（`musicReadDanmaku`）—— 这个字段 v4.2 就写在 cfg 里但从来没人读，属僵尸字段，本版补上服务端判断与面板入口

### 三、【重要 bug 修复】测试抓出来的三个真问题

1. **「取消点歌」完全失效**：首字快速筛 `/^[点點切下跳删刪清退不我查看]/` 漏了「取」字，指令在第一步就被丢掉且**毫无报错**。加字并补注释「漏一个首字 = 那条指令彻底失效」。
2. **「点歌台」被当成点歌**：`MUSIC_CMD.add` 是前缀匹配，抢在「点歌台」前面把它吃掉当成「点歌 台」→ 回一句「没找到台这歌」。改为**全串匹配的指令全部前置，「点歌」前缀匹配垫底**。
3. **每人上限形同虚设**：`checkRules` 只数等待队列，不数正在播的那首 → 某人第一首被提成「正在播」后就查不到他，立刻能再点一首，`musicUserMax=1` 实际能占 2 个位置。改为**正在播的那首也算占用名额**。

### 四、结构调整与测试

- 指令解析从 `server.js`（已 2000+ 行）抽到 `lib/music-command.js`，纯逻辑、依赖注入，可脱离服务单测
- 新增 `DM_DEBUG` 门控的 WS 钩子 `{type:'debugEvent', ev:{…}}`：真实弹幕只能从 B站 WS 进来、客户端伪造不了，没有这个钩子弹幕功能只能等观众真的打字来测（生产环境不生效，与已有 `/api/debug/*` 同一套路）
- 测试：`tools/test-music-command.js` **65/65**（指令识别 / 日常弹幕不误触发 / 队列规则 / 权限分级 / 接线静态断言）、`tools/test-music-command-e2e.js` **27/27**（真起服务、注入弹幕、验证队列变化与状态广播，全程静音）
- 回归：队列 34/34、服务层 24/24、面板渲染 28/28、元素 ID 检查通过

---

## v4.2（2026-11-12）

> 主题：**中文兼容补完 + 修复「连发语音被静默吞掉」**。前者是接手中文 Windows 机器的兼容性收尾，后者是一个潜伏很久、影响面极大的真 bug —— 密集弹幕下大约每两条就有一条被无声吃掉。
> 构建标记：`dm-2611-12B`

### 一、【重要 bug 修复】连发语音被静默吞掉（约每两条丢一条）

**现象**：语音日志明明写着「已入队」，但永远等不到 `[TTS] 完成`，也没有任何报错。表现为密集弹幕时漏念、进场+关注连发时关注那句不见了。

**根因**（`server.js` `pumpSynth()`）：执行顺序写成「先出队 → 再判断限流节流」：

```js
state.synthesizing = true;
const item = state.synthQueue.shift();        // ① 先把语音从队列取出来
...
const synthWait = SYNTH_MIN_INTERVAL - (Date.now() - state.lastSynthEnd);
if (synthWait > 0) {
  state.synthesizing = false;
  setTimeout(pumpSynth, synthWait);           // ② 命中节流，重新调度
  return;                                     // ③ 但 item 已经出队了，没人再念 → 静默丢弃
}
```

**触发条件极常见**：上一条语音刚合成完，400ms 内又来一条，必丢。而合成耗时约 1.5 秒，
所以只要队列里堆了 2 条以上，后面就会交替丢 —— 开播人多时体感就是「一半弹幕没念」。

**修复**：把节流判断**前置到 `shift()` 之前**，队列条目先留在原地；同时只保留一个等待定时器
（`state.pumpTimer`），避免每个事件都堆一个 `setTimeout`；`stopAll` 里一并清理该定时器，防跨会话残留。

**验证**：3 条同时连发 = 修复前念 2 条（第 2 条丢）、修复后 3 条全念；真实直播间 7734200
的 4 条真弹幕全部朗读。

### 二、中文兼容补完（接手中文机器的最后一公里）

一个汉字在 UTF-8 里占 3 字节，管道（`child.stdout`）的分块边界可能正好切在汉字中间。
旧写法 `chunk.toString('utf8')` 会让两个半截汉字各吐一个 `�`(U+FFFD)；
`setEncoding('utf8')` 内部用 `StringDecoder`，会缓存凑不齐的尾部字节等下一块 —— 这是标准解法。
实测 4 字节粗暴切分下：旧写法产生 25 个 `�`（`微�����黑 宋体 黑���`），新写法 0 个。

改动 5 处流式读取点（都是「长时间、多块、含中文」的场景）：

| 位置 | 场景 | 说明 |
|---|---|---|
| `server.js` player stdout/stderr | 播放器日志 | 中文设备名/中文路径回显 |
| `server.js` 系统字体枚举 | `/api/system-fonts` | 最严重：成百上千条中文字体名，跨块概率极高，旧写法会让下拉里出现「微软雅�」 |
| `server.js` 体检 `runPs` | `/api/selfcheck` | 顺带补上 `[Console]::OutputEncoding=UTF8` 前缀（同文件其它处早就有，这处漏了） |
| `lib/edge-tts.js` stderr | 合成报错信息 | stdout 是二进制 WAV，**绝不能** setEncoding |
| `lib/sapi.js` / 其它 spawn | 见代码内注释 | 同上原则 |

> **诚实标注**：这几处属**防御性加固**。本机实测 `/api/system-fonts` 只返回 2850 字节、
> 一次读完，`�` 不会复现；只有「字体装很多」或「报错信息很长」的机器才会真正踩到。
> 真正会必现的是中文路径/编码那几条（v3.9 已修），本轮是把同类风险一次性清干净。

### 三、`停止弹幕姬.bat` 重写（纯 ASCII，0 个非 ASCII 行）

原版有两个真问题：

1. **硬编码 `findstr ":3000"`** —— 端口被占用时 `server.js` 会自动换口（实际端口写在 `save/port.txt`），换了口就杀不掉
2. **只杀端口占用者** —— 会留下孤儿 `player.py` 常驻进程（正是"关了还有声音/进程残留"的来源）

新版：从 `save/port.txt` 读真实端口（带数字校验，异常回落 3000）→ 杀端口占用者 → 再按
`ExecutablePath` 前缀 + `CommandLine` 包含匹配清理整棵进程树（node.exe / python.exe），
路径通过**环境变量** `$env:BOTDIR` 传给 PowerShell，绝不拼进命令行（避开中文路径引号剥离的坑）。
实测 3007 / 3008 / 3010 三个换口场景均能正确杀干净。

### 四、验证记录

| 测试 | 结果 |
|---|---|
| 综合功能测试（26 项：四类过滤/屏蔽词/字数/防刷屏/进场/关注/礼物/门槛/SC/上舰/尾字/健康度/小窗/字体/体检/断开即全停） | **26/26 通过** |
| 连发吞队列专项（3 条同发） | 修复前 2/3 → 修复后 **3/3** |
| 真实直播间端到端（7734200，70 秒，真 ws 真弹幕） | 连接→解析→收弹幕→朗读全通，4/4 条弹幕均朗读 |
| 中文路径实测（`D:\中文 路径 测试 目录\弹幕姬 空格版`，中文+4 空格） | 自检 8 项全过、真实播放成功、`save/tmp` 无残留、停止脚本正确杀 PID |
| GBK 环境模拟（`PYTHONUTF8=0 PYTHONIOENCODING=gbk`） | 中文完整无损（pyEnv + player.py 内部 `stdin.reconfigure` 双保险） |

---

## v4.1（2026-11-12）

> 主题：**Azure 官方引擎 + 限流熔断 + 额度分级**。在免费 edge 通道之外接上微软 Azure 语音服务，音色从 14 个扩到 **48 个中文音色**（补齐四川/河南/山东/广西话、吴语、粤语简体等方言），并配套熔断与分级两套保护，避免限流时卡死、避免免费额度被普通弹幕吃光。

### 一、新引擎：Azure 官方语音（48 个中文音色）

- 新增 `lib/azure-tts.js`（239 行）+ `voices.azure.json`，走 `https://<region>.tts.speech.microsoft.com/cognitiveservices/v1`
- **48 个中文音色**，比 edge 免费通道多出 34 个，主要是方言：
  - 四川话（云希）、河南话（云登）、山东话（云翔）、广西话（云齐）、东北话（晓北/云彪）、陕西话（晓妮）
  - 吴语（晓彤/云哲）、粤语简体（晓敏/云松）、粤语繁体（晓佳/晓曼/云龙）、台湾腔（晓臻/晓宇/云哲）
  - 多语种系列（晓晓/晓辰/晓双/晓悠/晓宇/云帆/云潇/云逸）
- **F0 免费层：50 万字符/月、永不过期**，需绑卡但不扣费，商用允许 —— 对直播间场景完全够用
- 引擎下拉新增 Azure 选项，面板按引擎**动态切换音色表**（edge 走 14 个 / azure 走 48 个），选 sapi 时隐藏音色栏
- Key 只存本机浏览器 localStorage + 服务端内存，**不进 `config.json`、不进分享包**（`SENSITIVE_FIELDS`）

### 二、限流熔断：撞限流/断网不白等，自动降级 edge

F0 免费层硬限流 **20 次/60 秒**，超了要等，断网时每条都白等到超时（20 秒）—— 密集弹幕下会雪崩。熔断器按**错误类型分级冷却**（不是一刀切）：

| 错误 | 冷却时长 | 理由 |
|---|---|---|
| 本地窗口打满（`AZURE_LOCAL_LIMIT`） | 精确到下一个 token 释放时刻 | 这是自己算得出来的，等那么久就够，不必多等 |
| 服务端 429（`AZURE_RATE_LIMIT`） | 60 秒 | 一整个窗口 |
| Key 失效 401 / 配置错 403（`AZURE_BAD_KEY`） | 5 分钟 | 得等人去改 Key，短了会疯狂重试 |
| **网络超时（`AZURE_NET`）** | **30 秒** | **最致命的一种** —— 每条白等 20 秒超时，密集弹幕直接雪崩 |
| 音频异常（`AZURE_BAD_AUDIO`） | 60 秒 | 疑似服务端抽风 |

**铁律：冷却时间取「最大剩余」，绝不累加** —— 否则密集失败会把恢复时间无限往后推，永远恢复不了。

熔断期间直接走 edge 免费通道，日志只打一次（60 秒节流）说明还剩多少秒，到点自动恢复。用户改 Key / 改区域 / 切引擎时**自动复位熔断**（否则「Key 填错触发 5 分钟冷却，改对了还要干等」纯属冤枉）。

`state.lastEngine` 记录**实际**用的引擎，日志如实显示 `Azure` / `Edge(降级)` / `Edge(冷却)` / `Edge(分级)` / `晓晓`，不再出现"降级了却还打 Azure 合成完成"的误导日志。

### 三、额度分级：把免费额度留给付费互动

新增开关「**仅礼物/SC/上舰用 Azure**」（默认关 = 全部走 Azure）：

- 开启后 `gift` / `sc` / `guard` 三类高价值事件才用 Azure 合成，普通弹幕走 edge —— 复用「打赏插队」同一套 `kind` 判定，不新增判定逻辑
- **`kind === 'test'` 永远尝试 Azure**：否则开了分级再点「测试」，听到的是 edge 声音，会误判成「Azure 失效了」
- 体检里新增「Azure 额度分配」一项，直接显示当前是全部走还是仅高价值

### 四、修 bug：方言音色选了没反应、自己跳回晓晓

**用户报的现象**：「音色选择不了四川这些方言，切换没反应」。

根因是硬 bug：`sanitizeVoiceConfig()` 里写死了 `Object.keys(edge.VOICES)`（14 个）做白名单，**Azure 独占的 34 个音色（含全部方言）全被判非法**，每次收到配置都重置回晓晓。复现证据：面板发 `音色=云希·四川话(男)`，服务端回 `[cfg] voice=晓晓(女·普通话)`。

修复：按当前引擎选表 —— `azure` → 48 个、`edge` → 14 个、`sapi` → **直接 return 跳过校验**（系统内置无音色概念，跳过才能让用户切回在线引擎时不丢选择）。

> 教训：接新引擎时，凡是「校验音色是否存在」的地方都得跟着换表，只改 `/api/voices` 是不够的。第二个教训是**测试盲区** —— 上一版只验了「接口返回 48 个」和降级链，从没真的把方言设进去看保不保得住，所以没发现。

### 五、缺 Key 时的提示条（防空欢喜）

选了 Azure 却忘填 Key 时，面板橙色提示条会明说：

> ⚠️ 还没填 Azure Key：现在所有播报都会走 edge 免费通道。Azure 独有音色（四川 / 河南 / 山东 / 广西话、吴语、粤语简体）不会生效，测试和播报听起来都还是普通话音色 —— **不是没切成功，是缺 Key**。

### 六、gethistory 轮询 1.5 秒 → 3 秒

`xlive/web-room/v1/dM/gethistory` 是 B 站**非官方接口**，1.5 秒轮询 = 2400 次/小时、挂整天 5.76 万次，有被风控的风险。而它只是「补漏」通道（实测对热门房间也返回空，主通道是 WebSocket）。

改为 3 秒 = 1200 次/小时（减半），补漏延迟从约 2 秒变 3.5 秒，感知上几乎无差别。

### 七、清理 2 处死代码

- `public/index.html` 的 `removeBlockWord()`（9 行）—— 全文件零调用，屏蔽词删除早已由 `btnRemoveBlockWord` 的批量删除接管
- `lib/azure-tts.js` 导出里的 `isAvailable` —— 只在本模块内部被 `synthesize()` 当双保险用，上层一律走 `circuitState().open`

### 八、验证记录

| 层 | 内容 | 结果 |
|---|---|---|
| lib 单测（mock fetch） | 20 次成功 → 第 21 次 `AZURE_RATE_LIMIT` → 第 22/23 次 `AZURE_CIRCUIT_OPEN`（连函数都不进）→ 冷却精确 60 秒 | ✅ |
| 真值表 | 6 种 kind × 分级开/关 两种模式 | ✅ 全过 |
| 端到端（真起 server + WS 客户端） | 降级链、三种切换文案、字段落盘、方言音色保留、脏值兜底、体检 9 项 | ✅ 16/16 |
| 方言 bug 回归 | `云希·四川话(男)` / `云登·河南话(男)` 在 azure 引擎下不再被重置；edge 引擎下仍正确拒绝 Azure 独有音色 | ✅ |

> **未验证项（诚实记录）**：Azure **真实合成成功**这条路径尚未实机跑通 —— 手上没有 Key。熔断、分级、降级、配置链路都是代码层验证过的，但「Key 正确时能否真的出声」要等拿到 Key 后跑 `node tools/test-azure-tts.js <Key> eastasia` 才算闭环。

---

## v4.0（2026-11-11）

> 主题：**音色翻倍 + 链路健康度**。起因是排查「直播间 1766744358 一条弹幕都没捕捉到」，结论是**代码无问题、该房间确实冷清**（见下方排查记录），顺手补上让用户不再误判的显示。

### 一、音色从 5 个扩到 14 个（全部免费、零依赖）

- 直接调 `edge_tts.list_voices()` 拉微软线上真实列表：中文音色共 **14 个**，项目原来只配了 5 个
- 逐个实测合成（不是看列表就写进去）：14 个**全部可用**。中间 4 个报 `429 rate limit` 是连续请求打太快，退避重试后全部成功 —— 证明确实是音色可用，不是端点不支持
- 新增 9 个：云夏(男·童声)、晓北(女·东北话)、晓妮(女·陕西话)、晓佳/晓曼(粤语女)、云龙(粤语男)、晓臻/晓宇(台湾女)、云哲(台湾男)
- **老 key 一个没改**，只追加 → 用户已保存的 `config.json` 音色配置不会被 `sanitizeVoiceConfig` 重置
- 前端无需改动：`/api/voices` 读的就是 `Object.keys(VOICES)`，下拉框自动从 5 项变 14 项
- 新增 `tools/test-edge-voices.py`：一键回归测试全部音色（微软再改端点时可快速复验）

### 二、链路健康度显示（解决"连上了却一条弹幕都没有"的误判）

- **痛点**：用户看到"已连接"但事件日志空白，无法区分「房间太冷清没人说话」和「程序坏了」
- 服务端：`state.dmStats` 在 **handleEvent 最开头、所有过滤之前**统计 `{danmaku, total, lastTs, lastType}`，每 5 秒推 `{type:'dmStats'}`（换房间/断开时清零并停表）
  - 关键设计：统计点在过滤之前 —— 它反映的是"协议层真实收到的东西"，与朗读开关、屏蔽词、粉丝牌过滤全无关，才能作为通道是否存活的硬证据
- 前端：播报状态卡片下新增一行 `#dmHealth`，翻译成人话：
  - 有弹幕 → 绿色「已监听 X 分钟 · 本场收到 N 条弹幕（最后一条 N 秒前）」
  - 有其他事件无弹幕 → 黄色「通道正常（收到 N 条其他事件），但还没人发弹幕」
  - 30 秒内零事件 → 灰色「正在监听…」
  - 超 30 秒零事件 → 黄色「协议层一条消息都没收到 —— 多半是直播间没人说话或未开播；若确定有人发言，把导出日志发给作者」
- 断开/异常/停止时清空该行，避免残留上一次的"已监听 x 分钟"

### 三、排查记录：房间 1766744358「捕捉不到弹幕」结论

层层验证，结论明确 —— **不是 bug**：

| 步骤 | 结果 |
|---|---|
| 房间解析 | ✅ 成功，标题「回归！天才中单法王…」，`live_status=1` 直播中 |
| WS 认证 | ✅ `{"code":0}` 成功，游客 uid=0 |
| 原始协议抓包 45s | 只有认证回复 + 心跳（心跳人气=1） |
| 原始协议抓包 100s | 收到 1 条 `DANMU_MSG`（"甄姬多好玩吧[大笑]"）+ 1 条 `INTERACT_WORD_V2` + `ONLINE_RANK_COUNT=6` |
| 对照热门房间 7734200 | 25s 内收到 `DANMU_MSG`/`WATCHED_CHANGE`/`LIKE_INFO_V3_*` |
| 端到端（server.js + 面板广播） | ✅ 无 Cookie、游客身份，7734200 弹幕正常送达面板 |

**结论：该房间实时在线仅 6 人，100 秒才 1 条弹幕。代码与协议均正常，无 Cookie 也不影响收弹幕**（只是 5 分钟后昵称会被匿名化成 `X***`）。

### 四、新增诊断工具

- **`tools/dump-raw-cmds.js`**：原始协议抓包，dump 每个 cmd 名 + 样例 + ver/op 分布。定位"连上了但没消息"是一次性分清「没消息」还是「消息来了代码不认识」
- **`tools/diagnose-room.js`**：房间级诊断，输出房间状态、认证结果、事件分类统计和自动判定
- **`tools/test-e2e-room.js`**：端到端集成测试，真起 server.js + 模拟面板 WS，验证「房间 → server → 面板广播」全链路
  - 踩坑记录：server 广播格式是 `{type:'event', ev:{...}}`（嵌套传，避免 `ev.type` 覆盖外层 `type`），测试脚本一开始读成 `m.event` 导致误判"零事件"

### 五、验证

- `node --check server.js` 通过；index.html 全部内联脚本 `new Function` 语法校验通过
- 端到端实测：热门房间 40s 收到 2 条弹幕，`dmStats` 每 5 秒正确递增（`弹幕=2 其他事件=11 已监听=35s`）
- 冷清房间实测：45s 零事件 → 面板显示"协议层一条消息都没收到"提示，符合预期

### 六、在线人数语义纠正（「152 人在看怎么一条弹幕都没有」的真凶）

排查结束后发现**真正的误导源是我们自己的面板**，跟程序功能无关：

| 字段 | 来源 | 房间 1766744358 | 房间 7734200 | 性质 |
|---|---|---|---|---|
| 旧面板显示的「在线」 | `get_info` 的 `data.online` | **150** | **712257** | **人气值**（按观看时长/互动加权的累计热度） |
| 真实在线人数 | 高能榜 `getOnlineGoldRank` 的 `onlineNum` | **5** | **4044** | 真实时在看人数 |
| 差距 | — | 30 倍 | **176 倍** | — |

用户看着"152 人在线"却零弹幕，自然判定程序坏了 —— 实际那 152 是人气值，真实在看只有 5 个人。

修复三处：

1. **`lib/bilibili.js` 补 `ONLINE_RANK_COUNT` 解析**：这是 ws 推送的真实时人数（老代码只认 `ONLINE_RANK_V2`/`ONLINE_RANK`/`ROOM_REAL_TIME_MESSAGE_UPDATE`，`ONLINE_RANK_COUNT` 直接当垃圾丢弃）
2. **`fetchRoomStats` 拆成 `online` + `popularity` 两个字段**：`online` 改走高能榜接口 `getOnlineGoldRank` 的 `onlineNum`（ws 的 `ONLINE_RANK_COUNT` **推送时机不规则**，实测 80 秒可能一次都不推，只能当补充；高能榜接口随时可查，30 秒轮询稳定拿到），`popularity` 才是 `get_info` 的人气值
3. **前端「在线」「人气」分开显示**：在线=红字（真实时）、人气=橙字（加权热度），两个都带 `title` 悬停解释，避免再被当成同一个数

连带修掉一个老 bug：`ONLINE_RANK_V2` 的数据结构是 `{list:[...], rank_type:"gold"}`，**根本没有人数段**，老代码 `|| 0` 无条件 `return {count: 0}` → 把面板「在线」打成 **0**（实测 7734200 真实在线 4037 时被这条打成 0，假数据比没数据更误导）。现改为三种 cmd 统一取值、取不到就 `return null` 不推送。

验证：`fetchRoomStats` 实测双房间返回 `{online:5, popularity:150}` / `{online:4037, popularity:712257}`；端到端面板收到 `[roomStats] 在线=4057 人气=714689 (176.2x)` 且每 30 秒刷新递增正常；60 秒 ws 观察不再出现 0 值假数据。

---

## v3.9（2026-10-29）

> 主题：**中文路径 / 编码全链路加固**（起因：朋友反馈「中文路径下捕捉不到弹幕」）。v3.8 只堵了 player.py 的 stdin 一个口子，这次把从启动器到 Python 子进程的每一处编码边界全过了一遍。

### 一、根因澄清：为什么开发机永远测不出来

- 实测本机 `locale.getpreferredencoding()` = **utf-8**（Win11 开了「Beta: 使用 UTF-8 提供全球语言支持」），而标准中文 Windows 是 **cp936(GBK)**。同一份代码在两种机器上行为完全不同：
  - 本机：Python 的 stdin/stdout/stderr 全是 utf-8 → 与 Node 端的 UTF-8 读写天然对齐 → 一切正常
  - 朋友机：全部是 gbk → 中文路径/中文文本在管道上传一次就变形
- **验证中文兼容的正确姿势**：`PYTHONUTF8=0 PYTHONIOENCODING=gbk` 强制模拟 cp936，不能靠开发机"看着没问题"下结论
- 实证结论（`tools/ab-test-encoding.js`）：**Python 3 的 argv 用宽字符命令行传递，中文路径 + 中文弹幕文本经 argv 传参是安全的**；出问题的永远是 **stdio 管道**（v3.8 已修 stdin，这次补齐其余）

### 二、修复（按风险排序）

1. **Python 子进程统一强制 UTF-8**（`server.js` 新增 `pyEnv()`；`lib/edge-tts.js` 同款）
   - 所有 spawn 都带 `PYTHONUTF8=1` + `PYTHONIOENCODING=utf-8` + `PYTHONLEGACYWINDOWSFSENCODING=0`
   - 意义：不再依赖「系统 locale 恰好是 UTF-8」，也不再依赖每个脚本自己 reconfigure —— 从进程环境层面一次性掐断整类问题
2. **`lib/sapi.js`：弹幕原文改走 Base64 传参**（SAPI 兜底引擎）
   - 旧写法把弹幕原文直接拼进 `powershell -Command "...$s.Speak('原文')..."`：中文/emoji/全角符号要经 locale 转换，含换行或引号还可能撑坏整条命令
   - 新写法：`UTF-8 → Base64 → PowerShell 侧 [Encoding]::UTF8.GetString()` 还原，**命令行全程纯 ASCII**
   - 实测 6/6 通过（中文 / emoji / 全角 / 引号 / `$()&|<>%` 危险符号 / 混合）
3. **`launcher/DanmujiLauncher.cs`：命令行里彻底移除项目路径**
   - 旧：`cmd /c cd /d "<中文路径>" && "<中文路径>\runtime\node\node.exe" server.js > log.txt`
   - 两个雷：① `cmd /c` 的引号剥离规则（MSDN）在「引号数≠2 且首个字符是引号」时会剥首引号+删末引号，路径含空格/中文会让判定漂移，轻则 cd 失败重则整条命令被吞；② 中文还要过 system 代码页
   - 新：`WorkingDirectory` 已指向项目根，命令行改为 `cmd /c ""runtime\node\node.exe" server.js > log.txt 2> log-err.txt"` —— 纯 ASCII 相对路径 + 外层引号包住整条命令
   - **改完必须双击 `recompile-launcher.bat` 重新编译 exe，否则 exe 里还是旧命令**
4. **`start-hidden.vbs` / `start-overlay.vbs`：同样去中文化**
   - 改用 `sh.CurrentDirectory = dir` 设定工作目录，命令行只保留 `runtime\node\node.exe` / `runtime\electron\electron.exe` / `overlay` 等纯 ASCII 相对路径
5. **`一键卸载.bat`：修掉硬编码文件夹名**（真 bug）
   - 旧：`$_.CommandLine -like '*bilibili-danmuji*'` —— 项目一旦改名（如改成 `哔哩哔哩弹幕机`，或朋友解压到 `D:\弹幕姬\`），**一个进程都杀不掉** → `runtime\` 里的 exe 被占用 → 文件夹删不干净留残骸
   - 新：`set "BOTDIR=%~dp0"` 经环境变量传入，用 `Win32_Process.ExecutablePath` 前缀匹配（最可靠，node 常以相对路径启动，CommandLine 里看不到全路径）+ CommandLine 兜底
   - 自删逻辑同样从 `'%~dp0'` 改为 `$env:BOTDIR`
6. **`server.js` findPython：修正系统 Python 路径乱码**
   - 旧：`r.stdout.toString().trim()` —— 系统 Python 装在中文路径时 `print(sys.executable)` 按 cp936 输出，按 UTF-8 解会得到乱码路径 → 后续 spawn 必 ENOENT
   - 新：加 `-X utf8` 参数强制 Python 输出 UTF-8，并保留 GBK 解码兜底
7. **`server.js` 启动透明窗时剔除 `ELECTRON_RUN_AS_NODE`**（实测发现的新坑）
   - 部分开发环境 / 工具链会把 `ELECTRON_RUN_AS_NODE=1` 写进环境变量，一旦存在，`electron.exe` 会以**纯 Node 模式**启动 → `overlay/main.js` 的 `require('electron')` 直接抛 `Cannot find module 'electron'`
   - 症状极具迷惑性：透明窗**静默打不开，连 `save/overlay.log` 都不生成**，日志里毫无线索
   - 修复：spawn 前拷贝 env 并 `delete eEnv.ELECTRON_RUN_AS_NODE`

### 三、新增工具

- **`中文自检.bat` + `tools/cn-check.js`**：朋友机器出问题 → 双击 → 生成 `中文自检报告.txt` 发回
  - 覆盖 8 项：项目路径 / 系统与运行时(含代码页) / Python 编码三件套+UTF8模式+依赖 / 中文文件名读写 / **player.py stdin 中文路径回环探针** / 关键文件齐全性 / 端口占用 / B站 API 连通性
  - 第 5 项是核心：故意发一个「不存在的中文路径」给播放进程，看回显是否原样带中文 —— 一旦变成 `寮瑰箷濮` 这类乱码，就说明 stdin 被 locale 接管（= 没声音的根因）
  - 报告结尾会提醒两种**非路径问题**同样表现为「捕捉不到弹幕」：① 直播间没开播（B站只推系统消息，互动事件一个不推）② Cookie 失效（状态栏会显示「Cookie 失效，请重新扫码」）
- **`tools/ab-test-encoding.js`**：A/B 对照实验，验证强制 UTF-8 前后 stdin 中文路径的传递差异
- **`tools/test-sapi-path.js`**：SAPI Base64 传参回归测试（6 类字符全覆盖）
- **`tools/test-overlay-relative.js`**：透明窗加载路径三种写法（绝对 / `overlay` / `./overlay`）A/B/C 对照

### 四、脚本编码铁律（本次自己踩到，重新确认）

- **`.bat` / `.vbs` 内容必须 100% ASCII，注释也不例外**
  - 原因：cmd / wscript 无 BOM 时按**系统 ANSI 代码页**读取脚本。UTF-8 中文按 GBK 解码时，
    第 3 个字节（0x81–0xBF 区间的续字节）会被当成 GBK 前导字节，**吃掉行尾的 CR/LF** →
    下一行代码被并进注释 → 脚本直接坏掉
  - 本次误在 `一键卸载.bat` / `start-hidden.vbs` / `start-overlay.vbs` 里写了中文注释，已全部改回英文
  - 现全项目 bat/vbs 非 ASCII 行数 = 0（`grep -cP '[^\x00-\x7F]'` 验证）
- 需要给用户看的中文提示，一律交给 Node/Python 输出或写进 .txt，不要写在脚本里

### 五、验证记录

- 中文路径 `D:\workbudd\2026-08-27-05-54-11\哔哩哔哩弹幕机\` 下：自检 8 项全通过
- 新版 vbs/cmd 命令行实测启动成功（`环境诊断` → `系统播放器已就绪` → `B站语音弹幕姬 已启动`，端口 3000）
- 透明窗三种路径写法 A/B/C 对照（绝对路径 / `overlay` / `./overlay`）**全部 `app ready` + 页面加载成功**，
  确认 `sh.CurrentDirectory` + 相对路径方案可靠
- `node --check` 全部改动文件语法通过

---

## v3.8（2026-10-27）

- 【真凶修复】**中文路径导致整条播放链路静默失效**（朋友机器「没声音」的根因）：
  - player.py 原来只把 stderr/stdout 设成 UTF-8，**唯独漏了 stdin**。server.js 往管道写的是 UTF-8 字节，而 Windows 中文系统的 Python 默认按 locale(cp936/GBK) 解码：
    - 中文路径 `D:\弹幕姬\bilibili-danmuji\save\tmp\tts_x.wav` 被解成 `D:\寮瑰箷濮琝bilibili-danmuji\...` 这种乱码 → `os.path.isfile()` 返回 False → 任务被当成"文件不存在"**静默丢弃**
    - 字节无法配对时更狠：直接 `UnicodeDecodeError` 让播放进程崩溃
  - 现象特征：**播放进程不崩、日志干干净净、设备正常、就是一声不响**；而独立自检工具（不经 stdin 传路径、在自身进程内用 Unicode 字符串直接播）全部正常 —— 这就是长时间定位不到的关键迷惑点
  - 触发条件是路径含中文（朋友的 `D:\弹幕姬\`），英文路径（如 `D:\workbudd\`）不会触发，所以开发机一直复现不出来
  - 修复：新增 `_iter_stdin()`，**绕过文本层、直接拿原始字节按 UTF-8 解码**，不依赖系统 locale；同时把 stdin 也纳入 reconfigure 作双保险。实测强制 `PYTHONIOENCODING=gbk` 模拟中文 Win10，中文路径从「静默丢弃」变为正常播放（`收到任务 → play: backend=WASAPI → play 完成 1.253s`）
- tts.py 的 stderr 也强制 UTF-8：以前报错里的路径显示成 `D:\��Ļ��\`，远程排查连错误信息都读不通

---

## v3.7（2026-10-27）

- 【架构重构】播放层整体换成 **miniaudio**（MIT 开源，纯预编译 wheel 274KB，cffi 已在 runtime 内 → 分享包零额外依赖），替掉手搓的 PyAudio 方案：
  - `stream_file()` 在解码阶段就按目标采样率/声道转换，**重采样和 mono→stereo 通道错配全由库处理**（v3.5 手搓的 `np.repeat` 声道适配、`_resample_to` 线性插值、`frames_per_buffer` 那套调试全部删除，代码量减半）
  - `PlaybackDevice(backends=[WASAPI, DSOUND, WINMM])` 自动降级，不再手写三层 try 兜底
  - 后端初始化失败会明确 `raise MiniaudioError`，**不再有"静默退回 winsound 假成功"的盲区**（这是「日志全绿却没声」的根源）
  - `dev.stop()` 直接映射 `ma_device_stop`，PURGE 打断比 winsound 干净
- 【播放完成判定】`callback_generator` 变 None 只代表数据喂完，音频还压在后端缓冲里，直接 close 会截尾（实测 2.0s 音频只播 1.86s）→ 改为按「WAV 总时长 − 已耗时」补齐再留 50ms 排空余量，实测 2.0s 音频播 2.053s
- 【重要修复】负语速导致晓晓合成全线失败：`lib/edge-tts.js` 拼语速时无条件加 `+`，语速为负时生成 `+-5%`，微软端按 `^[+-]\d+%$` 校验直接 `ValueError: Invalid rate` → 整条弹幕降级到系统 SAPI 音色（日志里成片 `晓晓合成失败`）。改为负数不加 `+`、正数才加；实测 rate=50/20/0/-5/-50 全部合成成功
- 【可排查性】播放链路全程留痕：`收到任务` / `开始播放(队列剩N)` / `play: backend=... rate=... ch=...` / `play 完成 X.XXXs` / `play 被打断` / `丢弃(断开窗口内)` / `忽略(文件不存在)` —— 原来 `player.stdin.write` 返回 true 只代表 Node 写进了管道缓冲、不代表 Python 收到了，没法区分"路径没送到"和"送到了播不出声"
- 启动自检改为打印 miniaudio 版本 + 枚举到的全部输出设备名（`输出设备(N个): [...]`），一眼看出播放器能看到哪些设备

---

## v3.6（2026-10-27）

- 【重要修复】「日志全绿却没声音」根因收口：主线程能查到 WASAPI 默认设备、但播放所在的 **worker 子线程查不到**时，`dev is None` 会**静默**返回 False 并降级到 winsound（winsound 在蓝牙/USB 声卡上是假成功不发声）→ 表现为日志干干净净、一点声都没有。本版加**设备缓存兜底**：main 线程启动自检预热各接口默认设备写入缓存，worker 实时查不到时用缓存顶上并留痕日志 `实时查询无设备，回退启动时缓存的 dev[x]`，不再静默哑火
- player.py 的 stderr/stdout 强制 UTF-8：以前 Windows 管道下按 GBK 输出、server.js 按 UTF-8 解码，日志里设备名变成 `������` 乱码；极端情况下无法按 locale 编码的字符会让整条日志被 `except` 静默吞掉（排查时"明明打了却看不到"）
- server.js 日志转发改**逐行**处理（原来整块 `slice(0,200)`，多行合并到达时后面的行会被截掉）；stdout 也改逐行判定 `DONE`（原来几条 DONE 合并成 `"DONE\nDONE"` 时 `speakEnd` 会漏发，前端播报状态卡住）
- audio_check.py 新增**跨线程设备枚举测试**：分别用「主线程共享实例 / 子线程共享实例 / 子线程新建实例」查默认设备，三者不一致即锁定跨线程问题
- audio_check.py 版本判定改为按代码特征识别（声道修复 / 播放参数日志 / 三层兜底 / 设备缓存），不再写死文件字节数，避免改代码后被误判为"非标准版"

---

## v3.5（2026-10-27）

- 【重要修复】换用 WASAPI 后爆音：PortAudio 的 WASAPI 共享模式下，向**双声道设备**送**单声道流**会通道错配——`is_format_supported()` 仍返回 True，但实际输出时采样点被错误塞进左右声道，听感即「吱啦爆音、断断续续」。改为输出声道向设备对齐：设备支持双声道就统一按 2 声道输出，单声道源复制成双份；缓冲改由 PortAudio 按设备周期自行决定
- 【重要修复】DirectSound 兜底会截断音频：不同 host api 的 write 语义不同——WASAPI 会阻塞到数据真的播完，而 DirectSound 只塞进内缓冲就返回（实测 1.5s 音频 0.06s 就返回），随后 close() 把音频截断。改为写入后补等到实际播完（PURGE 仍可立即打断）
- 放音链路改**三层兜底**：WASAPI → DirectSound → winsound(MME)，前一道走不通自动降级，兼容更多声卡/耳机/蓝牙设备
- 修掉静默失败盲区：设备查找失败、winsound 兜底等关键分支以前**完全不打日志**（WASAPI 静默退回 winsound 时日志全绿却没声音，无法排查）→ 现在每条播放都留一行完整参数（通道/设备名/采样率/声道/帧数），一眼看出卡在哪一步
- UI 标题旁新增版本号徽标（悬停显示构建信息）：一眼确认客户端是不是最新包
- 新增独立音频环境自检工具 `audio-check.bat`：列出所有音频接口与输出设备、校验 player.py 版本、四段试音对照（WASAPI 双声道/单声道、DirectSound、MME），生成 `audio-report.txt` 便于远程排查

---

## v3.4（2026-10-13）

- 【重要修复】线上晓晓无声：微软 10 月把 Edge TTS 从 v1 端点（speech.platform.bing.com）迁移到 v2 端点（api.msedgeservices.com），旧端点 WebSocket 握手返回 403 导致全线无声 → 已切换到新端点（鉴权 token 不变），晓晓恢复
- Edge TTS 限流重试：v2 新端点对连发请求限流更狠（弹幕连发易触发 429），tts.py 加 429 退避重试（0.8s/1.6s 两次），避免部分弹幕被降级成系统音
- 合成队列加最小间隔节流（400ms）：连发弹幕时自动拉开晓晓请求间隔到约 1 秒，从源头减少 429 触发（正常弹幕间隔大、不等待、不增延迟）
- 透明窗按钮改双向开关：点「打开透明窗」变「关闭透明窗」，再点关闭
- 弹幕随机颜色改循环颜色：按固定顺序循环取色（11 色），相邻弹幕颜色不再撞车
- B站 Cookie 失效检测：登录态连接认证前被异常断开时，明确提示「Cookie 失效，请重新扫码」，不再无限重连
- Cookie / 房间号输入框失焦自动保存：手填或手改不再一刷新就丢
- 断开连接后保留房间号（不再清空）；未填 Cookie 提示游客模式、Cookie 缺字段提示无效

---

## v3.3（2026-09-28）

- 弹幕字体支持自定义：字体下拉新增「＋添加字体」按钮，上传自己下载的 .ttf/.otf 字体文件（存进项目 fonts/ 文件夹），透明窗和 OBS 浏览器源同时生效，无需安装系统字体
- 「系统字体」下拉改为动态读取 Windows 已装字体（含中文名清理），双击安装的字体自动出现在列表里
- 上传新字体后自动广播刷新，已打开的透明窗 / OBS 无需重开即生效
- 「叉掉页面自动关闭」倒计时 15 秒 → 7 秒
- 优化上传接口大文件 body 收集（Buffer 数组）+ 超限响应规范

---

## v3.2（2026-09-28）

- 新增桌面透明弹幕窗（Electron 壳）：透明无边框置顶窗口加载弹幕显示页，可拖动 / 边缘缩放 / 锁定穿透（不挡 OBS、游戏）
- 未锁定显示白色定位边框 + 顶部居中 🔒 锁定按钮；锁定后鼠标穿透，鼠标悬停窗口顶部居中显示 🔓 解锁按钮一键解锁；右键菜单可切换锁定 / 退出
- 拖动/缩放改「主进程轮询绝对坐标」，修复多显示器不同 DPI 缩放下「中间拖动会变大」的问题
- 快捷键 Ctrl+Shift+L 锁定/解锁、Ctrl+Shift+Q 退出
- 弹幕小窗外观设置：字号 / 颜色 / 字体 / 随机颜色（含 OBS 浏览器源同步）
- 透明窗显示尾词

---

## v3.1（2026-09-28）

- 弹幕小窗卡片新增「📋 复制浏览器源链接」按钮：一键复制 OBS「浏览器源」地址到剪贴板（自动拼当前端口 + 所选显示模式），复制成功按钮短暂变「✅ 已复制」；含老浏览器 `execCommand` 兜底
- 卡片 tip 文案简化（无需再手拼 localhost:端口）

---

## v3（2026-09-18）

- 弹幕小窗「列表显示」模式每条加时间戳（HH:MM:SS 灰色小字，跟随字号等比缩放；飘动显示不加）
- 弹幕小窗按钮从「朗读设置」卡片移出，在右栏「屏蔽设置」下方新建独立「弹幕小窗」卡片
- 弹幕小窗卡片新增「显示模式」下拉：列表显示（底部堆叠）/ 飘动显示（横向滚动），选择持久化到 localStorage（`dmj_danmakuMode`），打开小窗时按所选模式拼 `?mode=` 参数
- 「朗读设置」卡片恢复原样（移除弹幕小窗按钮）
- 建立版本记录机制（本文件），`index.html` / `danmaku.html` 的 console.info 版本标记统一为 v3

---
