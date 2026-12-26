# EasyTier watchdog（`.11`）

保住 `.11` 上的 EasyTier。**不是产品的一部分**——生产的摄像头信令走 FRP（PLAN_REF 硬约束 1），家里人看摄像头完全不经过 EasyTier。这里修的是**管理通道**：`10.10.10.11` 一断，从外地就只能绕跳板 `10.10.10.1` 进来。

## 它修的是什么

2026-09-11 13:06:03，`.11` 上的 EasyTier 死了，并且**再也没有回来**——那台机器当时已经连续开机 14 天，而 EasyTier 唯一的启动点是登录时的 `HKCU\...\Run`，所以「下次开机就好了」实际意味着「两周后才好」。

死因躺在 `C:\Windows\System32\easytier-panic.log`（System32 正是 Run 键拉起的进程继承的工作目录，这也是判定它就是自启那个实例的依据）：

```
thread: tokio-runtime-worker
location: easytier\src\tunnel\wireguard.rs:632:43
panic info: called `Result::unwrap()` on an `Err` value:
            Os { code: 10022, kind: InvalidInput, "提供了一个无效的参数" }
```

WireGuard 监听器上的 WSAEINVAL，被 `unwrap()` 直接 panic 掉 tokio worker，进程 abort。这不是孤例：`D:\tools\easytier-windows-x86_64-v1.2.1\...\easytier-panic.log` 里有 2026-08-21 同样形状的一次，那次是 DNS 失败（11001）在 `easytier-core.rs:668`。**同一类写法反复要命，所以该配一个监工，而不是提 issue 等修。**

死得无声无息是有原因的：Rust panic 走 abort，而这台机器 WER 是关的（`HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting` `Disabled=1`，`WerSvc` Stopped/Disabled），所以事件日志里没有崩溃记录；GUI 自己的文件日志也是关的（`%LOCALAPPDATA%\com.kkrainbow.easytier\logs` 下每个文件都是 0 字节），而 2.3.2 不接受 `--file-log-level`（给它 `--help` 它不打印帮助，而是试图开窗然后在托盘图标上 panic）。**这台机器能产出的唯一「T 时刻还活着、T+1 就没了」的记录，就是 watchdog 自己写的那份日志。**

## 为什么不是 NSSM 服务

`easytier` 这个 NSSM 服务是**被故意删掉的**。我自己的 `~/.ssh/config` 在 2026-08-29 记下了原因：*"10.10.10.11 is blackholed by a routing conflict on pc's own dual EasyTier instances"*——服务和 GUI 同时在跑，抢同一张虚拟网。重新注册回去就是重演当初删它才解决的冲突。NSSM 本身还在，还在跑 `alist` 和 `sync`，所以这里不用它是选择，不是疏漏。

## 已知边界

- **只在 `cyk` 登录着 console 时有效。** Tauri 程序在 session 0 起不来（实测 `WebView2Error 无效的窗口句柄`）。这不是退步——它兜底的那个 Run 键自启本来就是同一个前提。
- 健康判据是「`10.10.10.11` 这个地址在不在」，不是「有没有叫 easytier-gui 的进程」：进程可以活着而隧道已经死了，而全网拨的是那个地址。
- 进程还活着但地址没了，会先容忍 5 次检查（5 分钟）再重启，避免把一次重连抖动变成一次真停机；进程整个没了则立即拉起。
- 每次拉起前先把遗留的 panic 日志按其自身时间戳归档进 `panics\`。EasyTier 每次 panic 会**覆盖** `easytier-panic.log`，不归档的话下一次死亡就把上一次的死因抹掉了——2026-09-11 这次差点就是这个结局。

## 安装 / 卸载

上传 `watchdog.ps1` 与 `install-watchdog.ps1` 到 `D:\tools\easytier-watchdog\`，然后在 `.11` 上以 `cyk` 身份（**不需要提权**）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\tools\easytier-watchdog\install-watchdog.ps1 -StartNow
powershell -NoProfile -ExecutionPolicy Bypass -File D:\tools\easytier-watchdog\install-watchdog.ps1 -Uninstall
```

单跑一轮（用于验证，不进循环）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\tools\easytier-watchdog\watchdog.ps1 -Once
```

## 产出物

| 路径 | 内容 |
|---|---|
| `D:\tools\easytier-watchdog\watchdog.log` | 每小时一条心跳 + 每次状态变化与每次拉起；超过 2 MB 截到最后 5000 行 |
| `D:\tools\easytier-watchdog\state.json` | 连续不健康计数与心跳去重用的小时戳 |
| `D:\tools\easytier-watchdog\panics\` | 按 panic 自身时间戳归档的历次死因 |
| `D:\tools\easytier-watchdog\easytier-panic.log` | 由 watchdog 拉起的实例将来 panic 时写这里（工作目录指到这儿就是为了这个） |
