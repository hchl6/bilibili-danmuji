# -*- coding: utf-8 -*-
# C5 回归测试：连续切歌 / STOP 之后，队列里已被取代的曲目不能再被播出来。
#
# 背景（v5.6 C5）：只用共享的 _stop_evt 时，连续发 PLAY B、PLAY C 会出现
#   worker 打断 A → 取出 B → _stop_evt.clear() 把 C 的打断意图一起抹掉
#   → B 完整播完才轮到 C。用户连切两次却必须听完中间那首。
# 修法：PLAY / STOP 都推进「播放代次」_play_gen，worker 取到比当前代数旧的项一律跳过。
#
# 手法：一次性往 stdin 灌命令即可 —— 「跳过」判定发生在打开文件之前，
# 所以用不存在的路径就能验证，不需要真音频、也不会出声。
# 注意：本测试必须真启动 music_player.py 子进程。只做 py_compile 是没用的 ——
#      C5 当初就曾因 main() 漏了 global _play_gen 而启动即崩，编译照样通过。
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_CAND = os.path.join(ROOT, 'runtime', 'python', 'python.exe')
PY = _CAND if os.path.isfile(_CAND) else sys.executable
SCRIPT = os.path.join(ROOT, 'music_player.py')
SKIP_MARK = '跳过已被新切歌取代'


def _spawn():
    env = dict(os.environ)
    env['PYTHONUTF8'] = '1'
    env['PYTHONIOENCODING'] = 'utf-8'
    env['PYTHONLEGACYWINDOWSFSENCODING'] = '0'
    return subprocess.Popen(
        [PY, '-X', 'utf8', '-u', SCRIPT],
        cwd=ROOT, env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
    )


def _finish(p, wait):
    time.sleep(wait)
    try:
        p.stdin.write(b'__QUIT__\n')
        p.stdin.flush()
    except Exception:
        pass
    try:
        out, err = p.communicate(timeout=8)
    except subprocess.TimeoutExpired:
        p.kill()
        out, err = p.communicate()
    return (out or b'').decode('utf-8', 'replace'), (err or b'').decode('utf-8', 'replace')


def run_case(lines, wait=2.5):
    """灌入多行命令（不含换行），等 wait 秒后退出，返回 (stdout, stderr)。"""
    p = _spawn()
    time.sleep(0.6)   # 等 miniaudio 初始化 + worker 线程起好
    payload = ''.join(x + '\n' for x in lines).encode('utf-8')
    p.stdin.write(payload)
    p.stdin.flush()
    return _finish(p, wait)


def main():
    passed = 0
    failed = 0

    def ok(name, cond, extra=''):
        nonlocal passed, failed
        if cond:
            passed += 1
            print('  PASS  %s   %s' % (name, extra))
        else:
            failed += 1
            print('  FAIL  %s   %s' % (name, extra))

    # ---------- 场景 1：连续三条 PLAY，只应尝试播最后一条 ----------
    out, err = run_case(['PLAY /fake/A.mp3', 'PLAY /fake/B.mp3', 'PLAY /fake/C.mp3'])
    if not out.strip():
        print('  [诊断] stdout 为空，stderr 如下：')
        print('  ' + (err.strip().replace('\n', '\n  ')[:800] if err.strip() else '(stderr 也为空)'))
    skipped = err.count(SKIP_MARK)
    ok('C5-1 连续切歌产生跳过（应 >= 2 条）', skipped >= 2, '跳过 %d 条' % skipped)
    ok('C5-1 只尝试播放最后一条（C）', 'C.mp3' in out,
       'stdout: ' + out.strip().replace('\n', ' | ')[:120])
    ok('C5-1 前两条没有进入播放',
       ('A.mp3' not in out) and ('B.mp3' not in out),
       'stdout: ' + out.strip().replace('\n', ' | ')[:120])

    # ---------- 场景 2：单条 PLAY 不应被误跳过 ----------
    out2, err2 = run_case(['PLAY /fake/only.mp3'], wait=1.5)
    ok('C5-2 单条 PLAY 不被误跳过',
       err2.count(SKIP_MARK) == 0 and 'only.mp3' in out2,
       'out=' + out2.strip()[:60])

    # ---------- 场景 3：STOP 之后队列残留项不应再播 ----------
    # 两首连塞后立刻 STOP：X 被 Y 取代、Y 被 STOP 取代，stdout 里不该出现任何一首。
    out3, err3 = run_case(['PLAY /fake/X.mp3', 'PLAY /fake/Y.mp3', 'STOP'], wait=1.8)
    ok('C5-3 STOP 后残留项不再被播放',
       'Y.mp3' not in out3,
       'stdout: ' + out3.strip().replace('\n', ' | ')[:120])

    print('\n结果: PASS %d / FAIL %d' % (passed, failed))
    return 0 if failed == 0 else 1


if __name__ == '__main__':
    sys.exit(main())
