@echo off
REM shadow-run.cmd -- launch the shadow go2rtc instance detached from any SSH
REM session. Start-Process over SSH is NOT enough: the child dies with the exec
REM channel and leaves an empty stderr, which reads exactly like "the encoder
REM produced nothing" and sent me chasing the wrong bug once already.
REM Launch this via WMI Win32_Process.Create so it has no console parent.
cd /d D:\tools\camera-go2rtc
go2rtc.shadow.exe -config go2rtc.shadow.yaml 1> shadow.out.log 2> shadow.err.log
