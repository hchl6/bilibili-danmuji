# -*- coding: utf-8 -*-
"""
弹幕姬 · 分享包打包脚本

用途：把项目打成可直接发给别人解压即用的 zip。
      不修改本机任何文件，所有裁剪都在临时 staging 副本里做。

用法（在项目根目录）：
    runtime\\python\\python.exe tools\\pack-share.py            # 默认按 CHANGELOG 最新版本号命名
    runtime\\python\\python.exe tools\\pack-share.py 4.0        # 指定版本号

设计要点：
  1. 顶层目录名固定 bilibili-danmuji（纯 ASCII）——旧 exe 含绝对路径拼接问题，
     中文顶层目录会让「双击没反应」，所以分享包一律英文目录名。
  2. 排除 save/（含 port.txt / config.json 等本机个人数据）、.git/、日志、__pycache__。
  3. Azure 通道未实机验证 → 分享包裁剪 public/index.html 里的 Azure 引擎选项。
     注意：lib/azure-tts.js / voices.azure.json 必须保留，因为 server.js 顶部 require 它们是硬依赖，
     删掉会导致服务端直接起不来。能裁的只有面板入口。
  4. Python zipfile 对非 ASCII 文件名会自动置 UTF-8 标志位(bit 11)，
     Windows 资源管理器解压中文文件名不乱码（PowerShell Compress-Archive 不保证）。
"""
import os
import re
import sys
import time
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.dirname(ROOT)
TOP_NAME = 'bilibili-danmuji'

# ---- 排除规则 ----
# save/ 整个排掉，歌库 save/music 就在它下面 —— 主播的歌动辄几百 MB 甚至几 GB，
# 打进分享包既没版权也传不动。收包人拿到程序后 save/music 是空的，丢自己的歌进去重启即可。
# music/ 这条是兜底（历史版本曾把歌库放在程序根目录），留着以防有人手动搬过去。
EXCLUDE_DIRS = {'.git', 'save', '__pycache__', '.workbuddy', '.idea', '.vscode', 'music'}
EXCLUDE_FILE_RE = [
    re.compile(r'\.log$', re.I),
    re.compile(r'^log.*\.txt$', re.I),
    # 中文自检.bat 跑完会生成这份报告，里面写着**本机绝对路径、用户名、代码页**，
    # 属于「自己看可以、发出去不行」的东西（实测里面是 D:\workbudd\... 和 C:\Users\hhcl\...），
    # 而且内容是某一次跑的快照，跟着版本走必然会过期误导收包人。跟日志同类处理。
    re.compile(r'^中文自检报告.*\.txt$', re.I),
    re.compile(r'\.pyc$', re.I),
    # ★2026-12-13 少爷拍板★ 歌库路径可自定义 + "程序目录内非 save"那条路径拦截已去掉。
    # 原来的防线是"不让你把歌放在程序目录下"；按少爷的意思去掉了（那是作者打包才操心的事，
    # 为几乎遇不到的场景限制用户放歌是本末倒置）。但"打包"这件事本身的真实风险还在：
    # 如果用户把歌放在 .\我的歌、.\Songs 这类**自定义目录名**下，
    # EXCLUDE_DIRS 里的 'save' / 'music' 都盖不住 → 歌会被卷进分享包（没版权 + 包体爆炸）。
    # 排除**目录名**不可靠（用户随便起名），所以这里改成按**扩展名**兜底：任何音频文件都不进包。
    # 谁在意分享包，谁在这里守着 —— 责任归位。
    # 已核实：程序目录内（save/、node_modules/ 之外）当前没有任何音频文件，不会误伤要打包的资源。
    re.compile(r'\.(mp3|flac|wav|ogg|m4a|aac|wma|ape|opus)$', re.I),
    re.compile(r'\.zip$', re.I),
    re.compile(r'^pack-share\.py$', re.I),
    re.compile(r'^\.DS_Store$', re.I),
]

# ---- 分享包里必须存在的关键文件（打包后校验） ----
# 打包循环里若遇文件被占用/OSError 会只打印跳过（不中止），全靠这里的清单兜底判失败。
# A档收尾补：public/app.js（P4-1 外链 JS，漏了面板白屏）+ server.js 及 music-service.js 硬 require 的全部 lib 模块。
MUST_HAVE = [
    'server.js', 'player.py', 'music_player.py', 'tts.py', 'package.json', 'start.bat',
    'Bili Danmu Bot.exe', 'icon.ico',
    'lib/bilibili.js', 'lib/edge-tts.js', 'lib/azure-tts.js',
    'lib/sapi.js', 'lib/music-service.js', 'lib/music-command.js', 'lib/music-search.js',
    'lib/lx-host.js', 'lib/lx-worker.js', 'lib/online-music.js', 'lib/bili-music.js', 'lib/panel-auth.js',
    'lib/process-supervisor.js', 'lib/connection-registry.js', 'lib/session.js',
    'lib/ws-gateway.js', 'lib/event-normalizer.js', 'lib/bili-auth.js', 'lib/text-utils.js',
    'lib/config-rules.js', 'lib/music-perm.js', 'lib/history-poller.js',
    'lib/music-library.js', 'lib/music-queue.js',
    'public/index.html', 'public/app.js', 'public/danmaku.html',
    'voices.json', 'voices.azure.json',
    'runtime/node/node.exe',
    'runtime/python/python.exe',
]

# app.js 里同步的引擎白名单写法（P4-1 后这段 JS 在 app.js，不在 index.html）：
# 第1条兜底引擎下拉没有 azure 选项时 localStorage 脏值不能设进去；第2条覆盖初始分支。
JS_ENGINE_WHITELIST_PAIRS = [
    ("engine === 'sapi' || engine === 'azure'", "engine === 'sapi'"),
    ("engine === 'edge' || engine === 'sapi' || engine === 'azure'",
     "engine === 'edge' || engine === 'sapi'"),
]


def strip_azure_js_engine(js):
    """从 JS 文本里去掉引擎白名单中的 azure（用于 index.html 内联片段和 public/app.js）"""
    before = len(js)
    out = js
    for old, new in JS_ENGINE_WHITELIST_PAIRS:
        out = out.replace(old, new)
    return out, before - len(out)


def latest_version():
    """从 CHANGELOG.md 读最新版本号，如 v4.0 -> 4.0"""
    p = os.path.join(ROOT, 'CHANGELOG.md')
    try:
        with open(p, encoding='utf-8') as f:
            for line in f:
                m = re.match(r'^##\s+v([\d.]+)', line)
                if m:
                    return m.group(1)
    except OSError:
        pass
    return '0.0'


def excluded(name, is_dir):
    if is_dir:
        return name in EXCLUDE_DIRS
    if name in EXCLUDE_DIRS:
        return True
    return any(r.search(name) for r in EXCLUDE_FILE_RE)


def strip_azure_option(html, ver=''):
    """裁剪分享包面板里的 Azure 引擎入口（本机 index.html 不动）"""
    before = len(html)

    # 1) 删掉下拉里的 Azure <option>（单行、独占一行）
    html2 = re.sub(r'[ \t]*<option\s+value="azure"[^>]*>.*?</option>[ \t]*\r?\n',
                   '', html, flags=re.S)

    # 2) 引擎白名单去掉 azure（防止 localStorage 脏数据把下拉设成不存在的项）
    #    P4-1 后这段主要在 public/app.js，app.js 在 main() 里单独走 strip_azure_js_engine
    html3, _ = strip_azure_js_engine(html2)

    # 3) 版本徽标的 tooltip：**只在它真的还提着 Azure 时**才换掉
    #    原本为什么要换：入口裁了但 tooltip 还写"新增 Azure 官方引擎（48 个中文音色）"，
    #    用户鼠标往版本号上一放就找不着 Azure 在哪 —— 自己给自己挖坑。
    #    为什么要加条件（2026-12-09，v6.1）：从 v5.x 起 tooltip 换成了当版更新说明，
    #    v6.1 的 445 字 tooltip 压根没提 Azure。此时再无条件替换，就把**准确的当版说明**
    #    换成一段 v4.x 时代的固定文案 —— 收包人看到的全是过期信息，比不写更误导。
    #    判据：当前 tooltip 文本里出现 "Azure" 才替换，否则原样保留。
    tip = ('v%s · 14 个免费中文音色（含东北/陕西/粤语/台湾腔）'
           '+ 链路健康度显示（区分房间冷清和程序坏了）'
           '+ 中文路径与编码加固' % ver) if ver else ''
    m_ver_tip = re.search(r'<span class="ver" title="([^"]*)"', html3)
    if tip and m_ver_tip and 'Azure' in m_ver_tip.group(1):
        html3 = re.sub(r'(<span class="ver" title=")[^"]*(">)',
                       lambda m: m.group(1) + tip + m.group(2), html3, count=1)

    return html3, before - len(html3)


def main():
    ver = sys.argv[1].lstrip('vV') if len(sys.argv) > 1 else latest_version()
    out_zip = os.path.join(OUT_DIR, 'bilibili-danmuji-v%s.zip' % ver)

    print('=' * 60)
    print(' 弹幕姬分享包打包  版本 v%s' % ver)
    print(' 源目录: %s' % ROOT)
    print(' 输出  : %s' % out_zip)
    print('=' * 60)

    if os.path.exists(out_zip):
        print('[!] 目标 zip 已存在，将被覆盖')
        os.remove(out_zip)

    n_files = 0
    n_skip = 0
    total_bytes = 0
    azure_cut = 0
    azure_js_cut = 0
    t0 = time.time()

    with zipfile.ZipFile(out_zip, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for cur, dirs, files in os.walk(ROOT):
            # 原地裁剪目录列表，避免走进去
            dirs[:] = [d for d in dirs if not excluded(d, True)]
            n_skip += 1 if not dirs else 0

            for fn in files:
                if excluded(fn, False):
                    n_skip += 1
                    continue
                full = os.path.join(cur, fn)
                rel = os.path.relpath(full, ROOT)
                arc = TOP_NAME + '/' + rel.replace('\\', '/')

                if rel.replace('\\', '/') == 'public/index.html':
                    with open(full, encoding='utf-8') as f:
                        src = f.read()
                    cut_src, cut = strip_azure_option(src, ver)
                    z.writestr(arc, cut_src.encode('utf-8'))
                    azure_cut = cut
                    n_files += 1
                    total_bytes += len(src.encode('utf-8'))
                    continue

                # P4-1 后面板 JS 在 public/app.js —— 引擎白名单里的 azure 必须裁在 app.js 上，只改 index.html 会落空
                if rel.replace('\\', '/') == 'public/app.js':
                    try:
                        with open(full, encoding='utf-8') as f:
                            js_src = f.read()
                        js_cut_src, js_cut = strip_azure_js_engine(js_src)
                        z.writestr(arc, js_cut_src.encode('utf-8'))
                        azure_js_cut = js_cut
                        n_files += 1
                        total_bytes += len(js_src.encode('utf-8'))
                    except OSError as e:
                        print('[!] 跳过（被占用/无权限）: %s (%s)' % (rel, e))
                        n_skip += 1
                    continue

                try:
                    z.write(full, arc)
                    n_files += 1
                    total_bytes += os.path.getsize(full)
                except OSError as e:
                    print('[!] 跳过（被占用/无权限）: %s (%s)' % (rel, e))
                    n_skip += 1

                if n_files % 500 == 0:
                    print('    ...已写入 %d 个文件 (%.1f 秒)' % (n_files, time.time() - t0))

    size_mb = os.path.getsize(out_zip) / 1024 / 1024
    print('')
    print('-' * 60)
    print('写入 %d 个文件 | 跳过 %d 项 | 原始 %.1f MB → 压缩 %.1f MB | 耗时 %.1f 秒'
          % (n_files, n_skip, total_bytes / 1024 / 1024, size_mb, time.time() - t0))
    print('Azure 引擎入口已从分享包裁掉（index.html 减少 %d 字节，app.js 白名单减少 %d 字节）' % (azure_cut, azure_js_cut))

    # ---- 校验 ----
    print('')
    print('== 包内校验 ==')
    ok = True
    with zipfile.ZipFile(out_zip) as z:
        names = set(z.namelist())

        missing = [p for p in MUST_HAVE if (TOP_NAME + '/' + p) not in names]
        if missing:
            ok = False
            print('[X] 缺失关键文件: %s' % ', '.join(missing))
        else:
            print('[OK] 关键文件齐全 (%d 项)' % len(MUST_HAVE))

        # 个人数据泄漏检查
        leaked = [n for n in names if '/save/' in n or n.endswith('/save')]
        if leaked:
            ok = False
            print('[X] 泄漏 save/ 个人数据: %s' % leaked[:5])
        else:
            print('[OK] 无 save/ 个人数据')

        leaked_log = [n for n in names if re.search(r'/[^/]*\.log$', n, re.I)]
        if leaked_log:
            print('[!] 含日志文件: %s' % leaked_log[:5])
        else:
            print('[OK] 无日志文件')

        # Azure 入口裁剪验证
        idx = z.read(TOP_NAME + '/public/index.html').decode('utf-8')
        if 'value="azure"' in idx:
            ok = False
            print('[X] index.html 里 Azure 选项没裁掉')
        elif 'Azure 官方引擎' in idx:
            ok = False
            print('[X] 版本徽标 tooltip 里还写着 Azure（入口已裁，会让人找不着）')
        else:
            print('[OK] 面板无 Azure 入口（本机 index.html 未改动）')

        app_js = z.read(TOP_NAME + '/public/app.js').decode('utf-8')
        bad_js = [old for old, _ in JS_ENGINE_WHITELIST_PAIRS if old in app_js]
        if bad_js:
            ok = False
            print('[X] app.js 引擎白名单里还残留 azure: %s' % bad_js)
        else:
            print('[OK] app.js 引擎白名单无 azure（本机 app.js 未改动）')

        # 中文文件名 UTF-8 标志位检查
        cn = [i for i in z.infolist() if not i.filename.isascii()]
        bad = [i.filename for i in cn if not (i.flag_bits & 0x800)]
        if bad:
            print('[!] 这些中文名未置 UTF-8 标志，解压可能乱码: %s' % bad[:5])
        else:
            print('[OK] 中文文件名 %d 个，UTF-8 标志位全部正确' % len(cn))

        print('[i] 中文文件示例: %s' % ', '.join(
            os.path.basename(i.filename) for i in cn[:4]))

    print('')
    print('=' * 60)
    print(('打包成功 → ' if ok else '打包完成但有告警 → ') + out_zip)
    print('=' * 60)
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
