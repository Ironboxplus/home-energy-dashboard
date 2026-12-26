# migrate-to-nvenc.ps1 -- 把 .11 的 go2rtc.yaml 从「子进程 ffmpeg 编码」迁到
# 「进程内 nvenc 编码」。PLAN_ENCODER_REBUILD.MD WP-C，硬约束 7/8。
#
# 为什么是脚本而不是手改：这几处替换必须和「换二进制」是同一次原子操作。
# 新二进制里 internal/exec 对任何 ffmpeg 子进程直接 panic，所以
#   - 只换二进制不改配置 -> 画质档一被访问就把进程打崩；
#   - 只改配置不换二进制 -> 旧二进制不认识 nvenc: 档（stub 返回错误）。
# 两个方向都是坏的，所以必须一起做。
#
# ⚠ 为什么是**按位置**改而不是按内容替换 —— 这里连踩两次：
#   `cam158` 的 H.264 兜底 producer 那一行，和 `cam158_720` 那一行
#   **字节完全相同**（都是 ...#width=1280#height=720#bitrate=1500k）。
#   PowerShell 的 .Replace() 是全局替换，于是：
#     - 先删兜底行 -> 连 cam158_720 的 producer 一起删了，留下空档位；
#     - 先替换档位 -> 兜底行也被换成 nvenc:，而它引用 cam158 自己的 loopback，
#       正好制造出本该避免的递归。
#   两个顺序都错。**内容不唯一时，只能按结构定位。**
#
# 幂等：重复运行时找不到 ffmpeg: producer，直接报 NO-CHANGE。

$ErrorActionPreference = 'Stop'

$ConfigPath = 'D:\tools\camera-go2rtc\go2rtc.yaml'
$BackupPath = 'D:\tools\camera-go2rtc\go2rtc.yaml.bak-20260910-preencoder'

if (-not (Test-Path $ConfigPath)) { throw "config not found: $ConfigPath" }
if (-not (Test-Path $BackupPath)) { Copy-Item $ConfigPath $BackupPath }

$lines = [System.Collections.Generic.List[string]]::new()
[System.IO.File]::ReadAllLines($ConfigPath) | ForEach-Object { [void]$lines.Add($_) }
$changed = $false

# 每个画质档要变成的 producer 行（都从 cam158 的 loopback 取源，所以摄像头
# 始终只有一路 RTSP 会话）。码率单位从 ffmpeg 的 `3000k` 变成 nvenc: 要求的
# bps 正整数（internal/nvenc/url.go），数值等价。#width/#height 必须成对出现。
#
# `#fps=15` 是实测值，不是默认值。2026-09-10 在 `.11` 上量的：10 秒内
# stats.access_units 增加 150，即摄像头真实 15fps；同一天直通档独立复核为
# 15.07fps。而 url.go 的默认是 25——那是个占位数字，从来没人对着这台摄像头
# 核过。fps 会进 NVENC 的 framerate（码率控制的每帧预算提示），所以给它真值
# 有意义。
#
# **`#gop` 故意不写**，尽管「默认 50 帧在真实 15fps 下是 3.33 秒而不是注释
# 承诺的 2 秒」这件事是真的。原因是我先改成了 `#gop=30`，随后一次对比里
# 编码帧率从 13.9/13.8 掉到 9.9/5.5，我据此写下「gop=30 让情况变坏」——
# **那是把噪声读成了信号**。再测两轮之后，三次运行的编码帧率分别是
# 13.9/13.8/7.1、9.9/5.5/5.1、9.8/11.6/14.7：**run-to-run 的方差比任何配置
# 差异都大**，丢帧由 BUG-2（从 GOP 中间接入、解码器重同步）主导。
# 在能看穿这个噪声的测量出现之前，不动 gop。
# 见 PLAN_ENCODER_REBUILD.MD 状态表的 BUG-6 / BUG-7 两行（该文件已改为单状态
# 文档，原来的 §6 编号不再存在；BUG-6/BUG-7 这两个标签仍可 grep）。
#
# （编码时间戳本身已经不再依赖 fps——见 media.c 的 media_encoder_pts。）
$TierProducer = @{
    'cam158_1080' = '    - "nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=3000000#codec=h264#fps=15#width=1920#height=1080"'
    'cam158_720'  = '    - "nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=1500000#codec=h264#fps=15#width=1280#height=720"'
    'cam158_480'  = '    - "nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=800000#codec=h264#fps=15#width=854#height=480"'
}

function Get-ProducerIndexes([System.Collections.Generic.List[string]]$L, [int]$HeaderIndex) {
    # 返回该流名下所有 producer 行的下标（跳过注释与空行，遇到下一个流名或
    # 顶层键就停）。
    $out = @()
    for ($j = $HeaderIndex + 1; $j -lt $L.Count; $j++) {
        $line = $L[$j]
        if ($line -match '^\s*(#.*)?$') { continue }
        if ($line -match '^\s{0,2}\S') { break }   # 下一个流名或顶层键
        if ($line -match '^\s+-\s') { $out += $j } else { break }
    }
    return $out
}

# --- 1) 三个画质档：把它们唯一的 producer 行整行替换（按位置） ----------------
foreach ($name in @('cam158_1080', 'cam158_720', 'cam158_480')) {
    $hdr = -1
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match ("^\s{2}" + [regex]::Escape($name) + ":\s*$")) { $hdr = $i; break }
    }
    if ($hdr -lt 0) { throw "stream not found in config: $name" }
    $idx = Get-ProducerIndexes $lines $hdr
    if ($idx.Count -ne 1) { throw "$name expected exactly 1 producer, found $($idx.Count)" }
    if ($lines[$idx[0]] -ne $TierProducer[$name]) {
        $lines[$idx[0]] = $TierProducer[$name]
        $changed = $true
    }
}

# --- 2) cam158 的 H.264 兜底 producer：删掉第 2 条（按位置） -------------------
#
# 它必须消失，但**不能**原地换成 nvenc:——`cam158` 的 producer 若引用
# `cam158` 自己的 loopback，会真的递归：go2rtc 的自环保护
# （add_consumer.go:25）是靠 `ffmpeg:` 重定向附加的 `source=` 查询参数触发的，
# `nvenc:` 不带那个参数。
#
# 删掉是安全的，因为看板从来不靠它：passthrough 档用 `cam158`，且只在浏览器
# 确实支持 H.265 时才选（domain/camera/hevc-receive-capability.ts）；不支持的
# 浏览器走上面三个显式画质档，本来就不碰 producer 1。
$hdr = -1
for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^\s{2}cam158:\s*$') { $hdr = $i; break }
}
if ($hdr -lt 0) { throw 'stream not found in config: cam158' }
$idx = Get-ProducerIndexes $lines $hdr
if ($lines[$idx[0]] -notmatch 'onvif://') { throw "cam158 producer 0 is not the onvif:// camera source: $($lines[$idx[0]])" }
if ($idx.Count -gt 1) {
    for ($k = $idx.Count - 1; $k -ge 1; $k--) { $lines.RemoveAt($idx[$k]) }
    $changed = $true
}

if (-not $changed) {
    Write-Output 'NO-CHANGE: 配置已经是迁移后的样子'
} else {
    [System.IO.File]::WriteAllLines($ConfigPath, $lines, (New-Object System.Text.UTF8Encoding($false)))
    Write-Output "MIGRATED: $ConfigPath (backup: $BackupPath)"
}

# --- 3) 自检 A：不许再有任何做编码的 ffmpeg source ---------------------------
#
# 判据是「ffmpeg: 且带转码参数」，不是「出现 ffmpeg 字样」——`bin:` 指向的
# `ffmpeg-bin/ffmpeg.exe` 和 `#raw=-ss` 的纯封装转换都不是编码，不该被误伤。
$offenders = Select-String -Path $ConfigPath -Pattern 'ffmpeg:[^\r\n]*#(video|hardware|width|height|bitrate)=' |
    ForEach-Object { "{0}: {1}" -f $_.LineNumber, $_.Line.Trim() }
if ($offenders) {
    Write-Output 'FAIL: 仍存在做编码的 ffmpeg source ->'
    $offenders | ForEach-Object { Write-Output "  $_" }
    exit 1
}
Write-Output 'OK: 无任何做编码的 ffmpeg source'

# --- 4) 自检 B：每个流至少一个 producer --------------------------------------
#
# 补于第一次踩坑之后：那次 .Replace() 把 cam158_720 的 producer 删空了，
# 而当时只有自检 A，它**报了 OK**。
# 教训一般化：只检查「坏东西没了」的自检，查不出「好东西也没了」。
$verify = [System.IO.File]::ReadAllLines($ConfigPath)
$vlist = [System.Collections.Generic.List[string]]::new()
$verify | ForEach-Object { [void]$vlist.Add($_) }
$bad = @()
for ($i = 0; $i -lt $vlist.Count; $i++) {
    if ($vlist[$i] -match '^\s{2}(cam158[a-z0-9_]*):\s*$') {
        $n = $Matches[1]
        if ((Get-ProducerIndexes $vlist $i).Count -lt 1) { $bad += "{0} (line {1})" -f $n, ($i + 1) }
    }
}
if ($bad) {
    Write-Output 'FAIL: 以下流没有任何 producer ->'
    $bad | ForEach-Object { Write-Output "  $_" }
    exit 1
}
Write-Output 'OK: 每个 cam158* 流都至少有一个 producer'

# --- 5) 自检 C：没有任何流的 producer 引用它自己（递归） ---------------------
#
# nvenc: 不参与 go2rtc 的自环保护，所以 `cam158` 的 producer 指向
# `rtsp://127.0.0.1:8554/cam158` 会真的递归。这条自检就是为它加的。
$bad2 = @()
for ($i = 0; $i -lt $vlist.Count; $i++) {
    if ($vlist[$i] -match '^\s{2}(cam158[a-z0-9_]*):\s*$') {
        $n = $Matches[1]
        foreach ($j in (Get-ProducerIndexes $vlist $i)) {
            if ($vlist[$j] -match ('/' + [regex]::Escape($n) + '(["#\s]|$)')) {
                $bad2 += "{0} (line {1}): {2}" -f $n, ($j + 1), $vlist[$j].Trim()
            }
        }
    }
}
if ($bad2) {
    Write-Output 'FAIL: 以下 producer 引用了自己所属的流（会递归）->'
    $bad2 | ForEach-Object { Write-Output "  $_" }
    exit 1
}
Write-Output 'OK: 没有自引用的 producer'

Write-Output '--- 迁移后的 streams 块 ---'
Select-String -Path $ConfigPath -Pattern '^\s{2}cam158[a-z0-9_]*:|^\s+-\s*"?(nvenc:|onvif:|ffmpeg:)' |
    ForEach-Object { "{0,4}: {1}" -f $_.LineNumber, $_.Line }
