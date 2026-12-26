#!/usr/bin/env bash
# Negative test: from a host on the 10.10.10.x EasyTier overlay, the go2rtc
# API/RTSP/WebRTC ports bound to .11's physical LAN address must be
# unreachable. This has to run FROM a separate overlay host — passthrough.test.ps1
# runs on .11 itself and cannot observe this from the far side.
#
# Real network call, no mock. A refusal/timeout is success; any HTTP
# response is a hard failure.
set -euo pipefail

TARGET_HOST="192.168.4.100"
PORTS=(1984 8554 8555)
FAILED=0

for port in "${PORTS[@]}"; do
  # curl itself writes the %{http_code} format (usually "000" on a failed
  # connect) before returning a non-zero exit status; do not also append a
  # shell-level "000" fallback on top of that or the two concatenate.
  status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 4 "http://${TARGET_HOST}:${port}/" 2>/dev/null || true)
  status=${status:-000}
  if [ "$status" != "000" ]; then
    echo "FAIL: got HTTP $status from ${TARGET_HOST}:${port} — should be unreachable from the 10.10.10.x overlay"
    FAILED=1
  else
    echo "ok: ${TARGET_HOST}:${port} unreachable (as required)"
  fi
done

if [ "$FAILED" -ne 0 ]; then
  echo "negative-overlay-reach: FAILED"
  exit 1
fi
echo "negative-overlay-reach: PASSED"
