// Bili Danmu Bot - exe 启动器（绿色版门把手，2026-09-18 v2）
// v2 变更：启动链从「exe → wscript → vbs → cmd → node」缩为「exe → cmd → node」
//   原因：实测 wscript 调 vbs 静默无执行（log.txt 未被覆盖），四层链任一环节被拦都静默死亡
//   新增 log-launcher.txt 启动日志 + 失败弹窗，不再静默死亡
// 行为：双击 → 防双开(端口已听则只开浏览器) → cmd 隐藏起 node(日志落 log.txt/log-err.txt)
//       → 每 500ms 重读 port.txt+试连(最多15s) → 开浏览器 → exe 退出(自身不留后台)
// 编译（项目根目录执行）：
//   C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe /platform:anycpu /r:System.Windows.Forms.dll /win32icon:icon.ico "/out:Bili Danmu Bot.exe" launcher\DanmujiLauncher.cs
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Threading;
using System.Windows.Forms;

static class DanmujiLauncher
{
    static string LogPath = "";

    static void Main()
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        LogPath = Path.Combine(dir, "log-launcher.txt");
        Log("=== launcher start, dir=" + dir);

        int port = ReadPort(dir);

        // ★★v3（2026-12-12 关键修复）：防双开之前先判断「代码是不是比进程新」★★
        // 老逻辑是"端口在监听就直接开浏览器 return"，看起来是合理的防双开，
        // 实际造成一个**死锁**：
        //   改完服务端代码 → 双击快捷方式 → 只开浏览器、不起新进程 →
        //   页面（静态文件每次从磁盘读，天然是新的）生效了，**node 却永远是旧代码**。
        //   表现成"前端改了有用、后端改了没用"，极难排查 ——
        //   实测代价：少爷为此折腾了近一小时，以为修复没生效，实际是旧进程一直没换。
        // 现在的判据：服务端关键代码文件的最大修改时间 > 进程启动时间 → 代码更新过 → 重启。
        // 为什么只算服务端文件：public/ 下的前端文件改了不用重启（刷新页面即可），
        //   算进来会造成无意义的重启（每次改个 HTML 都把 B站连接断开）。
        if (IsPortOpen(port))
        {
            DateTime codeTime = LastCodeWrite(dir);
            List<Process> own = GetOwnProcesses(dir);
            DateTime procStart = DateTime.MinValue;
            foreach (Process p in own)
            {
                try { if (p.StartTime > procStart) procStart = p.StartTime; } catch { }
            }
            // 2 秒容差：文件系统时间戳精度 + 进程启动耗时，避免边界上反复横跳
            if (own.Count > 0 && codeTime > procStart.AddSeconds(2))
            {
                Log("code newer than process (code=" + codeTime.ToString("MM-dd HH:mm:ss")
                    + " proc=" + procStart.ToString("HH:mm:ss") + ") -> restart");
                // ★node 和 python 必须一起杀★ 只杀 node 会把 player.py / music_player.py
                // 留成孤儿进程：继续出声 + 占着音频设备（v6.3 之前踩过的真实坑）。
                foreach (Process p in own)
                {
                    try { Log("  kill " + p.ProcessName + " PID " + p.Id); p.Kill(); } catch { }
                }
                // 等端口真正释放再往下走，否则新实例会以为 3000 被占而自动换端口
                for (int i = 0; i < 25 && IsPortOpen(port); i++) Thread.Sleep(200);
                Log("old instance cleared, continue to spawn");
            }
            else
            {
                Log("port " + port + " already listening, code not newer -> open browser only");
                OpenBrowser(port);
                return;
            }
        }

        string nodeExe = Path.Combine(dir, "runtime", "node", "node.exe");
        if (!File.Exists(nodeExe))
        {
            Fail("runtime\\node\\node.exe not found");
            return;
        }

        // exe → cmd → node：cmd /c 做日志重定向(> 覆盖，与 vbs 时代行为一致)并常驻持有文件句柄
        // CreateNoWindow 隐藏控制台（exe 本身 winexe 无窗口，cmd 也不再新建）
        //
        // ★★ 中文路径兼容（v3.9 关键修复）★★
        // 原写法把绝对路径拼进命令行：
        //     /c cd /d "D:\弹幕姬\bilibili-danmuji\" && "D:\弹幕姬\...\node.exe" server.js > log.txt
        // 两个致命点：
        //   ① cmd /c 的引号剥离规则（MSDN「cmd 的 /C 引号处理」）：命令行首个字符是引号且引号数≠2 时，
        //      cmd 会剥掉首引号 + 删掉最后一个引号 —— 路径里的空格/中文让规则判定漂移，
        //      cd 与 node 的参数会被吞掉，表现为"双击没反应 / 页面开了但功能全无"。
        //   ② 路径本身含中文，还要经过 system 代码页(cp936) 与 UTF-8 的来回转换，属于不可控环节。
        // 现在：WorkingDirectory 已指向项目目录，命令行改用【纯 ASCII 相对路径】，
        // 并用外层再加一对引号把整条命令包住，让 cmd 走"剥首尾引号"的正确规则。
        string args = "/c \"\"runtime\\node\\node.exe\" server.js > log.txt 2> log-err.txt\"";
        try
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = "cmd.exe",
                Arguments = args,
                WorkingDirectory = dir,
                CreateNoWindow = true,
                UseShellExecute = false,
                WindowStyle = ProcessWindowStyle.Hidden
            });
            Log("spawned cmd -> node");
        }
        catch (Exception ex)
        {
            Fail("spawn failed: " + ex.Message);
            return;
        }

        // 等服务就绪：每 500ms 重读 port.txt（端口自动规避可能改口）+ 试连，最多 15 秒
        for (int i = 0; i < 30; i++)
        {
            Thread.Sleep(500);
            port = ReadPort(dir);
            if (IsPortOpen(port))
            {
                Log("port " + port + " ready after " + (i + 1) + " polls -> open browser");
                OpenBrowser(port);
                return;
            }
        }

        Log("TIMEOUT 15s: node never listened");
        MessageBox.Show("启动超时：服务 15 秒内未就绪。\n请把项目目录里的 log-launcher.txt 和 log-err.txt 发给作者排查。",
            "Bili Danmu Bot", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        OpenBrowser(port); // 仍兜底开一次（慢机器随后就绪可刷新）
    }

    static void Log(string msg)
    {
        try { File.AppendAllText(LogPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + msg + "\r\n"); } catch { }
    }

    static void Fail(string msg)
    {
        Log("FAIL: " + msg);
        MessageBox.Show("启动失败：" + msg + "\n详见项目目录 log-launcher.txt", "Bili Danmu Bot", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }

    /// <summary>
    /// 服务端关键代码文件的最大修改时间。
    /// 只统计**服务端**文件：server.js / lib/*.js / 两个 py 播放器。
    /// ★不统计 public/ 与 overlay/★ 前端改了不用重启（浏览器刷新就够），
    /// 算进来会导致"改个 HTML 就把直播中的 B站连接断掉"这种多余重启。
    /// 任何异常都吞掉返回 MinValue —— 判断失败时宁可"不重启"（保守），
    /// 也好过因为读不到文件时间就在用户直播时把服务杀了。
    /// </summary>
    static DateTime LastCodeWrite(string dir)
    {
        DateTime max = DateTime.MinValue;
        string[] files = new string[] {
            Path.Combine(dir, "server.js"),
            Path.Combine(dir, "player.py"),
            Path.Combine(dir, "music_player.py")
        };
        foreach (string f in files)
        {
            try
            {
                if (File.Exists(f))
                {
                    DateTime w = File.GetLastWriteTime(f);
                    if (w > max) max = w;
                }
            }
            catch { }
        }
        try
        {
            string lib = Path.Combine(dir, "lib");
            if (Directory.Exists(lib))
            {
                foreach (string f in Directory.GetFiles(lib, "*.js"))
                {
                    DateTime w = File.GetLastWriteTime(f);
                    if (w > max) max = w;
                }
            }
        }
        catch { }
        return max;
    }

    /// <summary>
    /// 找出属于**本项目目录**的 node / python 进程。
    /// ★必须按可执行文件路径过滤，不能只按进程名★
    /// 这台机器上还跑着别的 node（编辑器、其它工具的），按名字杀会把别人的程序干掉。
    /// MainModule 对跨权限进程会抛异常 → 一律 catch 跳过，绝不能因此崩（崩了就是"双击没反应"）。
    /// </summary>
    static List<Process> GetOwnProcesses(string dir)
    {
        List<Process> list = new List<Process>();
        string nodeExe = Path.Combine(dir, "runtime", "node", "node.exe");
        string pyExe = Path.Combine(dir, "runtime", "python", "python.exe");
        string[] names = new string[] { "node", "python" };
        foreach (string n in names)
        {
            Process[] all;
            try { all = Process.GetProcessesByName(n); }
            catch { continue; }
            foreach (Process p in all)
            {
                try
                {
                    string exe = p.MainModule.FileName;
                    if (string.Equals(exe, nodeExe, StringComparison.OrdinalIgnoreCase)
                        || string.Equals(exe, pyExe, StringComparison.OrdinalIgnoreCase))
                        list.Add(p);
                }
                catch { }
            }
        }
        return list;
    }

    // 读取 server.js 写入的实际端口（save/port.txt），缺省 3000
    static int ReadPort(string dir)
    {
        try
        {
            string p = Path.Combine(dir, "save", "port.txt");
            if (File.Exists(p))
            {
                int v;
                if (int.TryParse(File.ReadAllText(p).Trim(), out v) && v > 0 && v < 65536)
                    return v;
            }
        }
        catch { }
        return 3000;
    }

    static bool IsPortOpen(int port)
    {
        try
        {
            using (TcpClient c = new TcpClient())
            {
                IAsyncResult ar = c.BeginConnect("127.0.0.1", port, null, null);
                bool ok = ar.AsyncWaitHandle.WaitOne(500);
                if (ok) c.EndConnect(ar);
                return ok;
            }
        }
        catch { return false; }
    }

    static void OpenBrowser(int port)
    {
        try { Process.Start("http://localhost:" + port); } catch { }
    }
}
