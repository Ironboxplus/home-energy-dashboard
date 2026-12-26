[CmdletBinding()]
param(
  [string]$Go2rtcExe = "D:\tools\camera-go2rtc\go2rtc.exe",
  [string]$ConfigPath = "D:\tools\camera-go2rtc\go2rtc.yaml",
  [int]$StartupTimeoutSeconds = 15
)

# Real-wire verification of the /api/ws signaling shape the dashboard's
# Go2rtcPreviewSession (apps/dashboard/src/features/camera/go2rtc-preview-session.ts)
# implements against go2rtc's real server -- not a mock, and not trusting
# the source read (references/go2rtc/www/video-rtc.js,
# internal/api/ws/README.md) alone. Does not require CAM158_PASS or a
# browser: this only proves go2rtc's own WS endpoint accepts a connection at
# the exact query-string shape used and answers a webrtc/offer message with
# *something* (an answer or a structured error), rather than silently
# closing the socket -- which is the one thing a source read cannot confirm
# on its own. It cannot prove a full ICE/DTLS handshake or real video frames
# (that needs a real RTCPeerConnection and the camera credential).
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Assert-True {
  param([Parameter(Mandatory = $true)][bool]$Condition, [Parameter(Mandatory = $true)][string]$Message)
  if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

if (-not (Test-Path -LiteralPath $Go2rtcExe -PathType Leaf)) { throw "go2rtc binary not found at $Go2rtcExe" }
if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) { throw "go2rtc config not found at $ConfigPath" }

$workDir = Split-Path -Parent $Go2rtcExe
$process = Start-Process -FilePath $Go2rtcExe -ArgumentList @("-config", $ConfigPath) -WorkingDirectory $workDir -WindowStyle Hidden -PassThru
try {
  $deadline = (Get-Date).AddSeconds($StartupTimeoutSeconds)
  $healthy = $false
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -Uri 'http://192.168.4.100:1984/api/streams' -UseBasicParsing -TimeoutSec 2
      if ($r.StatusCode -eq 200) { $healthy = $true; break }
    } catch {}
    Start-Sleep -Milliseconds 300
  }
  Assert-True $healthy "go2rtc did not come up in time"

  # Exact query-string shape apps/dashboard's GO2RTC_WS_URL default uses:
  # "ws://192.168.4.100:1984/api/ws?src=cam158".
  $ws = [System.Net.WebSockets.ClientWebSocket]::new()
  $uri = [Uri]"ws://192.168.4.100:1984/api/ws?src=cam158"
  $cts = [System.Threading.CancellationTokenSource]::new(5000)
  $null = $ws.ConnectAsync($uri, $cts.Token).GetAwaiter().GetResult()
  Assert-True ($ws.State -eq [System.Net.WebSockets.WebSocketState]::Open) "WS did not open at the expected src=cam158 query shape, state=$($ws.State)"

  # Exact message shape Go2rtcPreviewSession.sendOffer() sends: {"type":
  # "webrtc/offer","value":"<sdp>"}. The SDP body itself is deliberately not
  # a real negotiable offer (this script has no RTCPeerConnection to produce
  # one) -- the point is proving go2rtc's message router accepts the
  # envelope and responds, not that a full handshake completes.
  $offerJson = '{"type":"webrtc/offer","value":"v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n"}'
  $sendBytes = [System.Text.Encoding]::UTF8.GetBytes($offerJson)
  $sendCts = [System.Threading.CancellationTokenSource]::new(5000)
  $null = $ws.SendAsync([ArraySegment[byte]]::new($sendBytes), [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $sendCts.Token).GetAwaiter().GetResult()

  $buffer = [byte[]]::new(8192)
  $recvCts = [System.Threading.CancellationTokenSource]::new(5000)
  $result = $ws.ReceiveAsync([ArraySegment[byte]]::new($buffer), $recvCts.Token).GetAwaiter().GetResult()
  Assert-True ($result.Count -gt 0) "go2rtc sent no response to a webrtc/offer message -- expected either webrtc/answer or a structured error, got nothing"

  $responseText = [System.Text.Encoding]::UTF8.GetString($buffer, 0, $result.Count)
  $response = $responseText | ConvertFrom-Json
  # Either outcome proves the message router processed it for real: a
  # malformed/non-negotiable SDP is expected to come back as an error given
  # this script sent no real ICE ufrag/pwd or media sections, not a silent
  # close -- which is exactly the failure mode a source read alone cannot
  # rule out.
  Assert-True ($response.type -eq 'webrtc/answer' -or $response.type -eq 'error') "unexpected response type: $($response.type)"

  $closeCts = [System.Threading.CancellationTokenSource]::new(5000)
  $null = $ws.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, "test done", $closeCts.Token).GetAwaiter().GetResult()

  [pscustomobject]@{ wsOpened = $true; responseType = $response.type } | ConvertTo-Json -Compress
} finally {
  if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue }
}
