# join-latency.test.ps1 -- 量「新接入一个画质档，多久出第一帧」。
#
# 为什么单独一个脚本，而不是并进 tier-encode.test.ps1：那个脚本的时间轴断言
# **刻意跳过**起播段（它等到 stats.access_units > 0 才开始计时），因为把起播
# 算进帧率窗口会把「起播慢」误报成「时钟错」。跳过之后，起播延迟这个量就在
# 那个脚本里彻底看不见了。它需要自己的测量。
#
# 判据来自实测的两个数：
#   - 摄像头 GOP = 60 帧 @ 15fps = **4.0 秒**（ffprobe 数 I 帧间隔，2026-09-11，
#     11 个间隔里 8 个是 60 帧；另有 90/12/29 三个不规则值，是摄像头自己的
#     行为，不是我们请求的——go2rtc 的 pkg/rtsp 里零个 PLI/关键帧机制，
#     没有任何通路能向摄像头要 IDR）。
#   - 所以冷启动等待的**理论上限是 4 秒，均值约 2 秒**，且这个下限我们消不掉。
#
# 这个脚本要回答的是：实际延迟是否就等于这个下限。
#   实测 ≈ 0~4 秒且均值 ≈ 2 秒  -> BUG-2 已经是硬件下限，没有可修的东西，
#                                  只能改交互（先出一帧占位/加载态）。
#   实测明显 > 4 秒             -> 除了等 IDR 还有别的成本，那才是可修的部分。
#
# 只读：接一个消费者到画质档，和看板上一个观众做的事完全一样。

param(
    [string]$BaseUrl = 'http://192.168.4.100:1984',
    [string[]]$Streams = @('cam158_1080', 'cam158_720', 'cam158_480'),
    # 每档重复几次。GOP 是 4 秒，单次测量落在这 4 秒里的哪个相位是随机的，
    # 所以单次结果没有意义，必须看分布。
    [int]$Repeats = 5,
    # 单次最多等多久就判定为失败。取 15 秒 = 3.75 个 GOP，足够宽松：
    # 如果连这个都超了，问题就不是「等 IDR」。
    [int]$TimeoutSec = 15,
    # 两次之间的间隔。要够长，让上一次的 producer 真的被拆掉，否则第二次
    # 测到的是「复用已有 producer」，那是另一个量。
    [int]$CooldownSec = 6
)

$ErrorActionPreference = 'Stop'

function Get-ProducerStats {
    param([string]$BaseUrl, [string]$Name)
    try {
        $raw = (Invoke-WebRequest -UseBasicParsing "$BaseUrl/api/streams" -TimeoutSec 5).Content
        $all = $raw | ConvertFrom-Json
        $s = $all.$Name
        if (-not $s -or -not $s.producers) { return $null }
        foreach ($p in $s.producers) { if ($p.PSObject.Properties.Name -contains 'stats') { return $p.stats } }
        return $null
    } catch { return $null }
}

function Measure-Join {
    param([string]$BaseUrl, [string]$Name, [int]$TimeoutSec)

    # 先确认这一档现在是空闲的（没有 stats = 没有消费者）。不确认的话，
    # 测到的可能是「搭上别人已经开好的 producer」，那个延迟接近 0，
    # 会把结论污染成「起播很快」。
    if (Get-ProducerStats -BaseUrl $BaseUrl -Name $Name) {
        return @{ Ok = $false; Reason = 'busy'; Seconds = -1 }
    }

    $job = Start-Job -ScriptBlock {
        param($url, $secs)
        try {
            $r = [System.Net.HttpWebRequest]::Create($url)
            $r.Timeout = 20000
            $r.ReadWriteTimeout = 20000
            $resp = $r.GetResponse()
            $s = $resp.GetResponseStream()
            $b = New-Object byte[] 65536
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            while ($sw.Elapsed.TotalSeconds -lt $secs) { if ($s.Read($b, 0, $b.Length) -le 0) { break } }
            $s.Close(); $resp.Close()
        } catch { }
    } -ArgumentList "$BaseUrl/api/stream.mp4?src=$Name", ($TimeoutSec + 3)

    # 计时起点放在这里而不是 Start-Job 之前：Start-Job 要拉起一个新的
    # PowerShell 进程，1~2 秒，那段时间与被测对象无关，算进去就是虚高。
    # 代价是这里少算了「进程起来到 HTTP 连上」的那一小段，所以本测量是
    # 起播延迟的**下界**——用来判断「是不是就等于 GOP」足够了。
    Start-Sleep -Milliseconds 900
    $sw = [System.Diagnostics.Stopwatch]::StartNew()

    $seconds = -1.0
    while ($sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
        $st = Get-ProducerStats -BaseUrl $BaseUrl -Name $Name
        if ($st -and $st.access_units -gt 0) { $seconds = $sw.Elapsed.TotalSeconds; break }
        Start-Sleep -Milliseconds 150
    }

    Stop-Job $job -ErrorAction SilentlyContinue | Out-Null
    Remove-Job $job -Force -ErrorAction SilentlyContinue | Out-Null

    if ($seconds -lt 0) { return @{ Ok = $false; Reason = 'timeout'; Seconds = -1 } }
    return @{ Ok = $true; Reason = ''; Seconds = $seconds }
}

Write-Output "=== join-latency: $BaseUrl，每档 $Repeats 次 ==="
Write-Output "    摄像头 GOP 实测 4.0s @15fps -> 冷启动理论上限 4s、均值约 2s"
Write-Output ''

$verdicts = @()
foreach ($name in $Streams) {
    $samples = @()
    for ($i = 1; $i -le $Repeats; $i++) {
        $r = Measure-Join -BaseUrl $BaseUrl -Name $name -TimeoutSec $TimeoutSec
        if ($r.Ok) {
            $samples += $r.Seconds
            Write-Output ("  {0,-12} #{1}  {2,6:N2}s" -f $name, $i, $r.Seconds)
        } else {
            Write-Output ("  {0,-12} #{1}  ---  ({2})" -f $name, $i, $r.Reason)
        }
        Start-Sleep -Seconds $CooldownSec
    }
    if ($samples.Count -eq 0) {
        Write-Output ("  {0,-12} 一次都没测到" -f $name)
        $verdicts += "$name : 无样本"
        continue
    }
    $min = ($samples | Measure-Object -Minimum).Minimum
    $max = ($samples | Measure-Object -Maximum).Maximum
    $avg = ($samples | Measure-Object -Average).Average
    Write-Output ("  {0,-12} min {1:N2}  avg {2:N2}  max {3:N2}   (n={4})" -f $name, $min, $avg, $max, $samples.Count)
    Write-Output ''

    # 判读，不是断言。阈值 5.5s = 4s GOP + 1.5s 余量（Start-Job 的进程启动
    # 已经在计时外，余量留给 HTTP 建连与首个 AU 编码）。
    if ($max -le 5.5) {
        $verdicts += "$name : 上限 $([math]::Round($max,2))s，落在 GOP 界内 -> 没有可修的额外成本"
    } else {
        $verdicts += "$name : 上限 $([math]::Round($max,2))s，超出 GOP 界 -> 除了等 IDR 还有别的成本"
    }
}

Write-Output '--- 判读 ---'
$verdicts | ForEach-Object { Write-Output "  $_" }
