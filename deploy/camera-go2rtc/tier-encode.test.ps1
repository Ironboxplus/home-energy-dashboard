# tier-encode.test.ps1 -- 三个编码档位的黑盒测试：真的连上去，真的拉字节，
# 真的用 ffprobe 验分辨率，并且用两个互相独立的来源交叉验证时间戳。
#
# 为什么写这个：2026-09-10 一个「buffersrc 先 init 再设参数」的 bug 直接上了
# 生产，而 `.11` 上当时已有的黑盒测试（passthrough.test.ps1、
# ws-signaling-shape.test.ps1）**一个字节都没从编码档位上拉过** —— 它们只覆盖
# 直通和信令。于是「三个档位全部不出数据」这件事，是靠人在手机上点开才发现的。
#
# 教训一般化：**一条链路没有黑盒测试拉过它的输出，就等于这条链路没被测过**，
# 无论单元测试多绿、日志多干净、进程活得多好。
#
# 三条断言，各自抓一类错，不要合并：
#
#   1. 字节数    —— 抓「这一档完全不出数据」。
#   2. 分辨率    —— 抓「缩放没生效」。这是 scale_cuda 滤镜图真的跑通的唯一
#                   直接证据；只断言「有字节」的话，一个原样透传的实现也能过，
#                   而那恰好是出 bug 前半年的真实状态（out_width=0，滤镜图是
#                   死代码）。
#   3. 帧率交叉  —— 抓「时间戳错了」。见下面 Assert-TimelineMatchesReality。
#
# 第 3 条的设计值得单独说，因为第一版写错了：
# 最初写的是「拉 N 秒真实时间，产出时长应约等于 N 秒」。它确实抓到了 BUG-1，
# 但同时也被 BUG-2（每档从 GOP 中间接入，要等摄像头下一个 IDR 才出第一帧）
# 干扰，两类错误混在一个数字里。
# 而「和配置的 #fps 比」更糟：BUG-1 的症状恰好是**时间轴严格等于配置的 fps**
# （实测 avg_frame_rate=25.06，配置 25），这种断言会放它过去。
# 所以正确的判据是两个**互不依赖**的来源：
#   - 真实帧率：/api/streams 的 stats.access_units 增量 ÷ 墙上时钟。
#     纯计数器与时间，完全不经过任何时间戳代码。
#   - 时间轴帧率：ffprobe 从产出文件里读的 avg_frame_rate。
#     完全由时间戳决定。
# 两者必须一致。BUG-1 下它们是 25 vs 15，差 67%，一眼就炸。

param(
    [string]$BaseUrl = 'http://127.0.0.1:1984',
    # 至少 12 秒：中间要留出一段稳定的窗口来量真实帧率（见
    # Assert-TimelineMatchesReality 的 3 秒预热与 3 秒收尾）。
    [int]$Seconds = 14,
    # `.11` 上唯一一份 ffprobe 在 D:\uD\，不在 go2rtc 自带的 ffmpeg-bin\ 里
    # （那个目录只有 ffmpeg.exe）。第一版默认值指到了 ffmpeg-bin\ffprobe.exe，
    # 结果 Test-Path 为假、函数返回 $null，报出来的却是「输出不是可解的
    # H.264」—— 一个夹具缺失被说成了被测对象的缺陷。
    [string]$FfprobePath = 'D:\uD\ffprobe.exe',
    # 每档至少要拉到的字节数。取得很松，只用来把「完全不出数据」和「出了数据」
    # 分开；画质对不对交给分辨率断言，时间对不对交给帧率交叉断言。
    [int]$MinBytes = 150000,
    # 时间轴帧率对摄像头真实帧率允许的偏差。±15%：实测这个量的抖动在 2% 以内
    # （15.05~15.35），而要抓的故障是比例级的（25.08 对 15.0，差 67%）。
    [double]$TimelineTolerance = 0.15,
    # 直通档的流名。参考帧率从它现量，因为它不经过编码器，是本次测量里唯一
    # 与被测对象无关的真值来源。
    [string]$PassthroughStream = 'cam158',
    # 到哪个实例去取那个参考。空 = 用 $BaseUrl，即生产上的行为不变。
    #
    # 影子实例必须显式指到生产（http://127.0.0.1:1984）：影子的配置里**根本
    # 没有 cam158**——它的三个档位的源是生产的本地回环
    # rtsp://127.0.0.1:8554/cam158，这是故意的，为的是不让摄像头多出一路 RTSP
    # 会话。所以在影子上按 $BaseUrl 取 cam158 会 404，ffprobe 拿到一个不存在的
    # 文件，报出来的却是「量不到直通档帧率」。
    #
    # 这是夹具缺陷，不是被测对象的缺陷——和第一版把 ffprobe 默认路径写错、
    # 结果报成「输出不是可解的 H.264」是同一类错误：**测量装置自己坏了的时候，
    # 它报出来的症状会指向被测对象。**参考真值本来就该从「不经过被测编码器」
    # 的地方取，而影子实例整个就是被测对象，取值点在生产才是对的。
    [string]$PassthroughBaseUrl = ''
)

$ErrorActionPreference = 'Stop'

# 期望的输出几何。键名就是生产里的流名，影子实例故意用同样的流名，
# 这样同一个脚本不改一个字就能同时测影子和生产。
$Expect = [ordered]@{
    'cam158_1080' = @{ W = 1920; H = 1080 }
    'cam158_720'  = @{ W = 1280; H = 720 }
    'cam158_480'  = @{ W = 854;  H = 480 }
}

function Test-ApiAlive {
    param([string]$BaseUrl)
    # 判据取 /api/streams：它不依赖任何一路编码，所以「它答不上来」只可能是
    # 进程本身没了，不会和「某一档不出画」混在一起。
    try {
        $null = Invoke-WebRequest -Uri "$BaseUrl/api/streams" -TimeoutSec 5 -UseBasicParsing
        return $true
    } catch {
        return $false
    }
}

function Get-ProducerStats {
    param([string]$BaseUrl, [string]$Name)
    try {
        $s = (Invoke-RestMethod -Uri "$BaseUrl/api/streams?src=$Name" -TimeoutSec 5).producers[0].stats
        if ($null -eq $s) { return $null }
        return $s
    } catch {
        return $null
    }
}

function Get-VideoInfo {
    param([string]$File, [string]$Ffprobe)

    if (-not (Test-Path $Ffprobe)) { throw "找不到 ffprobe：$Ffprobe（用 -FfprobePath 指定）" }
    # ffprobe 不是编码器，不受硬约束 7 约束（该约束禁的是「用子进程 ffmpeg 做
    # 编码」）；而且这是测试夹具，在 go2rtc 进程之外。
    $out = & $Ffprobe -v error -select_streams v:0 `
        -show_entries stream=codec_name,width,height,avg_frame_rate -of csv=p=0 $File 2>&1
    if ($LASTEXITCODE -ne 0) { return $null }
    $line = ($out | Where-Object { $_ -match ',' } | Select-Object -First 1)
    if (-not $line) { return $null }
    $parts = "$line".Trim().Split(',')
    if ($parts.Count -lt 4) { return $null }
    # avg_frame_rate 是 "分子/分母" 的有理数形式（例如 9750/389）。只作参考
    # 打印，不作断言 —— 见下面时间轴断言里记的 v2 教训。
    $fps = -1.0
    if ($parts[3] -match '^(\d+)/(\d+)$' -and [int]$Matches[2] -ne 0) {
        $fps = [double]$Matches[1] / [double]$Matches[2]
    }

    $dur = -1.0
    $dout = & $Ffprobe -v error -show_entries format=duration -of csv=p=0 $File 2>&1
    if ($LASTEXITCODE -eq 0) {
        $dline = ($dout | Where-Object { $_ -match '^[0-9]' } | Select-Object -First 1)
        if ($dline) { $dur = [double]$dline }
    }

    return @{ Codec = $parts[0]; W = [int]$parts[1]; H = [int]$parts[2]; TimelineFps = $fps; Duration = $dur }
}

# Invoke-TierPull 在后台拉流写文件，同时在前台用 /api/streams 的计数器量真实
# 帧率。两件事必须同时发生：计数器只在有消费者时才前进。
function Invoke-TierPull {
    param([string]$BaseUrl, [string]$Name, [int]$Seconds, [string]$OutFile)

    $url = "$BaseUrl/api/stream.mp4?src=$Name"
    $job = Start-Job -ScriptBlock {
        param($u, $secs, $path)
        $total = 0
        $resp = $null; $in = $null; $fs = $null
        try {
            $req = [System.Net.HttpWebRequest]::Create($u)
            $req.Timeout = 15000
            # ReadWriteTimeout 是终止条件：档位完全不出数据时 Read() 会一直
            # 阻塞，靠它在 15 秒后抛异常跳出，而不是把测试挂死。
            $req.ReadWriteTimeout = 15000
            $resp = $req.GetResponse()
            $in = $resp.GetResponseStream()
            $fs = [System.IO.File]::Create($path)
            $buf = New-Object byte[] 65536
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            while ($sw.Elapsed.TotalSeconds -lt $secs) {
                $n = $in.Read($buf, 0, $buf.Length)
                if ($n -le 0) { break }
                $fs.Write($buf, 0, $n)
                $total += $n
            }
        } catch {
            # 吞掉读超时/连接中断：拉到多少字节本身就是判据。
        } finally {
            if ($fs) { $fs.Close() }
            if ($in) { $in.Close() }
            if ($resp) { $resp.Close() }
        }
        return $total
    } -ArgumentList $url, $Seconds, $OutFile

    # 等到 stats 真的出现再开始计时，而不是固定 sleep 一个猜出来的预热时间。
    # 两个原因，第一个是实测踩到的：
    #   - Start-Job 会拉起一个新的 PowerShell 进程，从调用到 HTTP 连接真正
    #     建立要 1~2 秒；固定 sleep 3 秒时 $s1 还是 $null，realFps 变成 -1，
    #     整条断言直接失效（它会报「量不到真实帧率」而不是悄悄放过，但仍然
    #     什么也没验到）。
    #   - producer 的 stats 只在有消费者时才存在（Producer.MarshalJSON 在
    #     p.conn == nil 时只吐 {"url":...}），所以 stats 出现本身就是
    #     「连接已建立」的准确信号，比任何 sleep 都可靠。
    # 这段等待同时也跨过了解码器等摄像头下一个 IDR 的时间
    # （见 PLAN_ENCODER_REBUILD.MD BUG-2）——把那段算进帧率窗口会把「起播慢」
    # 误报成「时钟错」，正是第一版断言犯的错。
    $s1 = $null
    $waited = 0
    while ($waited -lt 10) {
        Start-Sleep -Milliseconds 500
        $waited += 0.5
        $probe = Get-ProducerStats -BaseUrl $BaseUrl -Name $Name
        if ($probe -and $probe.access_units -gt 0) { $s1 = $probe; break }
    }
    $t1 = Get-Date

    $window = $Seconds - $waited - 2
    if ($window -lt 5) { $window = 5 }
    Start-Sleep -Seconds $window

    $s2 = Get-ProducerStats -BaseUrl $BaseUrl -Name $Name
    $t2 = Get-Date

    $bytes = Receive-Job -Job $job -Wait
    Remove-Job $job -Force -ErrorAction SilentlyContinue

    $realFps = -1.0
    if ($s1 -and $s2) {
        $elapsed = ($t2 - $t1).TotalSeconds
        if ($elapsed -gt 0) { $realFps = ($s2.access_units - $s1.access_units) / $elapsed }
    }
    # WallSpan 是「从第一个 AU 到拉流结束」的真实秒数。产出文件的 duration
    # （末帧 pts - 首帧 pts）覆盖的正是同一段，所以两者可以直接比。
    $wallSpan = -1.0
    if ($s1) { $wallSpan = ((Get-Date) - $t1).TotalSeconds }

    # BUG-7 的判据。用的是和 realFps 完全相同的 s1/s2 窗口，所以三个速率可以
    # 直接互相比，不需要额外测量：
    #   in ≈ 真实包速率 且 dec ≈ in 且 enc « dec  -> 编码器跟不上
    #   in ≈ 真实包速率 且 dec « in               -> 解码器丢帧（BUG-2，等 IDR）
    #   in « 真实包速率                            -> 我们读 socket 就没跟上（BUG-7 假说）
    # 这三条以前从外面完全分不开，只能看到「enc 低」这一个共同症状。
    $inRate = -1.0; $decRate = -1.0; $dropDelta = -1
    if ($s1 -and $s2) {
        $elapsed = ($t2 - $t1).TotalSeconds
        if ($elapsed -gt 0 -and $null -ne $s2.input_packets) {
            $inRate = ($s2.input_packets - $s1.input_packets) / $elapsed
            $decRate = ($s2.decoded_frames - $s1.decoded_frames) / $elapsed
            $dropDelta = $s2.dropped_packets - $s1.dropped_packets
        }
    }
    return @{
        Bytes = [int64]$bytes; RealFps = $realFps; WallSpan = $wallSpan
        InRate = $inRate; DecRate = $decRate; DropDelta = $dropDelta
    }
}

$tmpDir = Join-Path $env:TEMP ("tier-encode-" + [System.Diagnostics.Process]::GetCurrentProcess().Id)
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

$failures = @()
Write-Output "=== tier-encode black-box: $BaseUrl (${Seconds}s/档) ==="

if (-not (Test-ApiAlive $BaseUrl)) {
    Write-Output "  FAIL 测试还没开始，$BaseUrl 就已经不应答了"
    exit 1
}

# 先量直通档，拿到这次运行的真值参考。直通不经过我们的编码器，所以它给出的
# 帧率是独立于被测对象的——这正是时间轴断言需要的东西。
$refUrl = if ($PassthroughBaseUrl) { $PassthroughBaseUrl } else { $BaseUrl }
if (-not (Test-ApiAlive $refUrl)) {
    # 分开报，因为这两件事的处置完全不同：参考实例不在 = 换 -PassthroughBaseUrl
    # 或先把生产起起来；被测实例不在 = 真的有故障。混成一句话就会去查错的地方。
    Write-Output "  FAIL 取参考帧率的实例不应答: $refUrl（被测实例 $BaseUrl 是好的）"
    exit 1
}
$refFile = Join-Path $tmpDir 'passthrough.mp4'
$null = Invoke-TierPull -BaseUrl $refUrl -Name $PassthroughStream -Seconds 14 -OutFile $refFile
$refInfo = Get-VideoInfo -File $refFile -Ffprobe $FfprobePath
$SourceFps = if ($refInfo) { $refInfo.TimelineFps } else { -1 }
Write-Output ("  参考   {0,-12} 摄像头真实 {1:N2}fps（直通档现量，不经过编码器，取自 {2}）" -f $PassthroughStream, $SourceFps, $refUrl)
if ($SourceFps -le 0) {
    Write-Output "  FAIL 量不到直通档帧率，后面的时间轴断言没有真值可比（参考实例: $refUrl，流名: $PassthroughStream）"
    exit 1
}

foreach ($name in $Expect.Keys) {
    $want = $Expect[$name]
    $file = Join-Path $tmpDir "$name.mp4"

    $pull = Invoke-TierPull -BaseUrl $BaseUrl -Name $name -Seconds $Seconds -OutFile $file
    $bytes = $pull.Bytes

    # 拉完就查进程还在不在。断开连接会触发 producer 停止，而那条路径上出过一次
    # 真正的空指针崩溃（Media.Close 把 ptr 置 nil 的同时 NextAU 还在跑）：
    # 当时的症状是「第一档有数据，后两档 0 字节」，看起来像后两档坏了，其实是
    # 第一档把整个进程带走了。所以这一步要在每一档之后单独查，不能只在最后查。
    if (-not (Test-ApiAlive $BaseUrl)) {
        $failures += "$name : 拉完这一档之后进程不再应答 —— 它把 go2rtc 打崩了（去看 stderr 的崩溃栈）"
        Write-Output ("  FAIL {0,-12} {1,10} bytes, 之后进程已死" -f $name, $bytes)
        break
    }

    if ($bytes -lt $MinBytes) {
        $failures += "$name : 只拉到 $bytes 字节（要求 >= $MinBytes）—— 这一档没出数据"
        Write-Output ("  FAIL {0,-12} {1,10} bytes" -f $name, $bytes)
        continue
    }

    $info = Get-VideoInfo -File $file -Ffprobe $FfprobePath
    if (-not $info) {
        $failures += "$name : 拉到 $bytes 字节但 ffprobe 读不出视频流（输出不是可解的 H.264）"
        Write-Output ("  FAIL {0,-12} {1,10} bytes, ffprobe 无法解析" -f $name, $bytes)
        continue
    }

    $bad = @()
    if ($info.Codec -ne 'h264') { $bad += "编码是 $($info.Codec)，期望 h264" }
    if ($info.W -ne $want.W -or $info.H -ne $want.H) {
        $bad += "输出 $($info.W)x$($info.H)，期望 $($want.W)x$($want.H) —— 缩放没生效"
    }

    # 时间轴断言：档位的时间戳节奏，必须与摄像头真实的帧节奏一致。
    # 参考值 $SourceFps 是本次运行里从直通档现量的，不是写死的常数，也不是
    # 配置里的 #fps。
    #
    # 这条断言改过三次，每次都是被真实测量推翻的。全部记下来，免得有人改回去：
    #
    #   v1「时长 ≈ 拉流秒数」
    #      把起播等待算进了分母。BUG-2（每档从 GOP 中间接入，要等摄像头下一个
    #      IDR）会让它假阳性。
    #   v2「时间轴 fps ≈ 编码计数器 fps」
    #      两个数字量的不是同一段区间：计数器是中间窗口的、时间轴是整个文件的。
    #      某一档中途丢帧就会让两者差 62%，而时间戳其实完全正确。
    #   v3「时长 ≈ 从第一个 AU 到结束的真实秒数」
    #      看起来无懈可击，实际不行：实测三次运行的编码帧率是
    #      13.9/13.8/7.1、9.9/5.5/5.1、9.8/11.6/14.7 —— **run-to-run 的方差
    #      比任何配置差异都大**（丢帧由 BUG-2 主导）。这条比值随之在
    #      0.48~1.06 之间乱跳，做闸门只会变成一条经常红、红了也不代表什么的
    #      断言，也就是最坏的那种断言。
    #
    #   而「时间轴 fps」在同样这些运行里是 15.05 / 15.06 / 15.11 / 15.12 /
    #   15.14 / 15.28 / 15.35——**完全不受丢帧影响**（它反映的是时间戳的瞬时
    #   节奏，不是产出总量），修复前则稳定在 25.08。信噪比是压倒性的。
    #
    # 顺带一提，「时间轴 fps ≈ 配置的 #fps」这种写法不能用：BUG-1 的症状恰好
    # 是时间轴严格等于配置值（实测 25.06 对配置 25），它会放行。参考值必须来自
    # 测量，而且必须来自另一条不经过编码器的链路。
    if ($SourceFps -le 0) {
        $bad += "量不到直通档的真实帧率，时间轴无法校验"
    } elseif ($info.TimelineFps -le 0) {
        $bad += "ffprobe 读不出 avg_frame_rate，时间轴无法校验"
    } else {
        $dev = [Math]::Abs($info.TimelineFps - $SourceFps) / $SourceFps
        if ($dev -gt $TimelineTolerance) {
            $bad += ("时间轴 {0:N2}fps 对摄像头真实 {1:N2}fps，偏差 {2:P0} —— 时间戳与真实时间不同步，直播延迟会持续累积" -f `
                $info.TimelineFps, $SourceFps, $dev)
        }
    }

    if ($bad.Count -gt 0) {
        $bad | ForEach-Object { $failures += "$name : $_" }
    }
    $ratioText = if ($pull.WallSpan -gt 0 -and $info.Duration -gt 0) {
        '{0:N2}' -f ($info.Duration / $pull.WallSpan)
    } else { 'n/a' }
    Write-Output ("  {0} {1,-12} {2,10} bytes  {3} {4}x{5}  时长 {6:N1}s/{7:N1}s (×{8})  编码 {9:N2}fps  时间轴 {10:N2}fps" -f `
        $(if ($bad.Count) { 'FAIL' } else { 'OK  ' }), $name, $bytes, $info.Codec, $info.W, $info.H, `
        $info.Duration, $pull.WallSpan, $ratioText, $pull.RealFps, $info.TimelineFps)

    # BUG-7 归因行。**只报不断言**：这三个数是拿来定位「帧到底丢在哪一段」的，
    # 现在还没有实测过的正常区间，凭想象定一条阈值就是又一次把噪声当信号
    # （见上面 v1/v2/v3 那三次）。等有了跨多次运行的实测分布再谈闸门。
    if ($pull.InRate -ge 0) {
        Write-Output ("       ↳ 归因 读包 {0,6:N2}/s  解码 {1,6:N2}/s  编码 {2,6:N2}/s  本档丢包 {3}" -f `
            $pull.InRate, $pull.DecRate, $pull.RealFps, $pull.DropDelta)
    } else {
        Write-Output '       ↳ 归因 不可用（这个二进制没有 input_packets/decoded_frames，是修复前的旧版）'
    }
}

Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue

if ($failures.Count -gt 0) {
    Write-Output '--- FAIL ---'
    $failures | ForEach-Object { Write-Output "  $_" }
    exit 1
}
Write-Output '--- PASS: 三档都出数据、分辨率与配置一致、时间轴与真实时间同步 ---'
exit 0
