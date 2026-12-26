"use client";

import * as React from "react";
import { DetailSection } from "@/components/ui/detail-section";
import { EnergyChart } from "@/components/charts/echart";
import { StaggerReveal } from "@/components/motion/stagger-reveal";
import { shanghaiClockLabel } from "@/domain/presentation/time-presentation";
import { allEntriesNewestFirst, operationEntries, type CameraDebugEventKind } from "@/domain/camera/camera-debug-log";
import { summarizeTransportPathForElder } from "@/domain/camera/webrtc-stats";
import {
  hasAnyMeasuredPoint,
  latencyChartPoints,
  latestRawSample,
  receiveBitrateChartPoints,
  reselectionMarks,
  sendBitrateChartPoints,
  summarizeLatency,
  summarizeTraffic,
  summarizeTransportNow,
  transportViewsAgree,
} from "@/domain/camera/camera-observability-presentation";
import { buildLatencyChartOption, buildTrafficChartOption } from "@/features/camera/observability/camera-observability-chart-options";
import {
  UNSTARTED_SESSION_KEY,
  getCameraObservabilitySnapshot,
  subscribeCameraObservability,
} from "@/features/camera/observability/camera-observability-store";
import { useCameraObservabilityServerView } from "@/features/camera/observability/use-camera-observability-server-view";
import { CameraMediaChain } from "@/features/camera/components/camera-media-chain";
import { CameraDeviceInfoSection } from "@/features/camera/components/camera-device-info-section";
import { CameraThumbnailStatsLine } from "@/features/camera/components/camera-thumbnail-stats-line";
import { CameraEventLogSection } from "@/features/camera/observability/camera-event-log-section";

// PLAN_REF.MD §7.2's four numbered items, one DetailSection each, in order:
//   1. 切换与操作记录   2. 系统工作状态（ICE/TURN）   3. 流量统计 + 延迟
//   4. 观测指标与 log 记录
// A fifth section (PLAN_CAM_NEXT.md WP-5, #10) follows: the media chain
// diagram. It is a separate deliverable from the four above (user item #10,
// not #2/#3/#4b) but belongs in this SAME badge panel per its own placement
// rule ("放在详情页 badge 面板内...不是主页") -- the whole panel is already
// debug-layer, and CameraMediaChain reads the identical two sources
// (serverView's encoder facts, rawSample) this file already computes below,
// no new fetch.
//
// This component is ENTIRELY debug-layer content (§0's badge/panel split):
// every technical term below (ICE/TURN/candidateType/RTT/bps) is fine here
// precisely because it lives behind the badge, never on the elder-facing
// main screen. It only ever READS from the two stores this feature already
// maintains (the client debug/stats singleton, and the server's own ICE
// decision via the polling hook) -- no WebRTC session state, no polling
// loop, no RTCPeerConnection of its own.

const EVENT_KIND_LABEL: Record<CameraDebugEventKind, string> = {
  "session-start": "会话开始",
  "session-stop": "会话结束",
  "quality-change": "画质切换",
  "route-change": "连接线路切换",
  "manual-reconnect": "手动重新连接",
  "fullscreen-toggle": "全屏操作",
  "fullscreen-result": "全屏结果",
  "orientation-lock": "屏幕方向锁",
  "fullscreen-error": "全屏错误",
  connecting: "连接中",
  playing: "开始播放",
  "awaiting-approval": "等待授权",
  revoked: "授权已撤销",
  unavailable: "不可用",
  "retrying-without-hevc": "重试（已关闭 HEVC）",
  "retrying-after-no-bytes": "重试（未收到字节）",
  "ice-reselected": "ICE 重新选择",
  "downgrade-detected": "降级为中转",
  "upgrade-detected": "恢复直连",
};

function formatMs(value: number | null): string {
  return value === null ? "不可用" : `${Math.round(value)} ms`;
}

function formatBps(value: number | null): string {
  return value === null ? "不可用" : `${Math.round(value / 1_000)} kbps`;
}

function formatPx(value: number | null): string {
  return value === null ? "不可用" : `${Math.round(value)}px`;
}

function formatFps(value: number | null): string {
  return value === null ? "不可用" : `${value.toFixed(1)} fps`;
}

function formatCount(value: number | null): string {
  return value === null ? "不可用" : `${value}`;
}

export function CameraObservabilityPanelContent({ open, reducedMotion = false }: { open: boolean; reducedMotion?: boolean }): React.ReactElement {
  const { log, series } = React.useSyncExternalStore(subscribeCameraObservability, getCameraObservabilitySnapshot, getCameraObservabilitySnapshot);

  const hasRealSession = series.sessionKey !== UNSTARTED_SESSION_KEY;
  const serverView = useCameraObservabilityServerView(hasRealSession ? series.sessionKey : null, open);

  const opLog = React.useMemo(() => operationEntries(log), [log]);
  const fullLog = React.useMemo(() => allEntriesNewestFirst(log), [log]);
  const transportNow = React.useMemo(() => summarizeTransportNow(series), [series]);
  const latency = React.useMemo(() => summarizeLatency(series), [series]);
  const traffic = React.useMemo(() => summarizeTraffic(series), [series]);
  const rawSample = React.useMemo(() => latestRawSample(series), [series]);
  const marks = React.useMemo(() => reselectionMarks(series), [series]);
  const latencyPoints = React.useMemo(() => latencyChartPoints(series), [series]);
  const receivePoints = React.useMemo(() => receiveBitrateChartPoints(series), [series]);
  const sendPoints = React.useMemo(() => sendBitrateChartPoints(series), [series]);

  // §7.5 point 3: a chart with no real samples renders nothing at all -- no
  // empty frame, no "--" skeleton. The option is only ever built (and the
  // <EnergyChart/> only ever mounted) once at least one real value exists.
  const latencyOption = React.useMemo(
    () => (hasAnyMeasuredPoint(latencyPoints) ? buildLatencyChartOption(latencyPoints, marks, reducedMotion) : null),
    [latencyPoints, marks, reducedMotion],
  );
  const trafficOption = React.useMemo(
    () => (hasAnyMeasuredPoint(receivePoints) || hasAnyMeasuredPoint(sendPoints) ? buildTrafficChartOption(receivePoints, sendPoints, marks, reducedMotion) : null),
    [receivePoints, sendPoints, marks, reducedMotion],
  );

  const serverTransportPath = serverView.status === "loaded" ? serverView.data.observed.transport_path : null;
  const agree = transportViewsAgree(transportNow?.transportPath ?? null, serverTransportPath);

  return (
    <div className="mt-6 space-y-4">
      {/* §7.2 point 1: 切换与操作记录 -- quality switches, fullscreen, reconnects, downgrades: who did what, when. */}
      <StaggerReveal index={0}>
        <DetailSection className="space-y-3 p-4" data-testid="camera-observability-operations-section">
          <h3 className="text-lg font-bold">切换与操作记录</h3>
          {opLog.length === 0 ? (
            <p className="text-sm text-[var(--muted)]">本次页面加载后还没有记录到任何操作。</p>
          ) : (
            <ul className="space-y-2" data-testid="camera-observability-operations-list">
              {opLog.slice(0, 30).map((entry) => (
                <li key={entry.id} className="rounded-xl bg-[var(--surface-muted)] p-3 text-sm" data-testid="camera-observability-operation-entry">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">{EVENT_KIND_LABEL[entry.kind]}</span>
                    <span className="tabular-nums text-[var(--muted)]">{shanghaiClockLabel(entry.at)}</span>
                  </div>
                  <p className="mt-1 text-[var(--muted)]">{entry.message}</p>
                </li>
              ))}
            </ul>
          )}
        </DetailSection>
      </StaggerReveal>

      {/* §7.2 point 2: 系统工作状态 -- ICE/TURN, client vs. server, side by side (§7.6 ②). */}
      <StaggerReveal index={1}>
        <DetailSection className="space-y-3 p-4" data-testid="camera-observability-transport-section">
          <h3 className="text-lg font-bold">系统工作状态（ICE / TURN）</h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-xl bg-[var(--surface-muted)] p-3">
              <p className="text-xs font-semibold text-[var(--muted)]">客户端观测（webrtc-stats.ts）</p>
              {transportNow ? (
                <>
                  <p className="mt-1 text-base font-bold" data-testid="camera-observability-client-path">
                    {summarizeTransportPathForElder(transportNow.transportPath)}（{transportNow.transportPath}）
                  </p>
                  <p className="mt-1 text-sm text-[var(--muted)]">local={transportNow.localCandidateType ?? "不可用"} · remote={transportNow.remoteCandidateType ?? "不可用"}</p>
                  <p className="mt-1 text-sm">
                    {transportNow.downgradedThisSession ? "本次会话已从直连降级为中转（无切换开关，符合硬约束 3）" : transportNow.upgradedThisSession ? "本次会话曾从中转恢复直连" : "本次会话尚未发生降级"}
                  </p>
                  <p className="mt-1 text-xs text-[var(--muted)]">ICE 重选 {transportNow.reselectionCount} 次</p>
                </>
              ) : (
                <p className="mt-1 text-sm text-[var(--muted)]">尚无实测数据</p>
              )}
            </div>
            <div className="rounded-xl bg-[var(--surface-muted)] p-3">
              <p className="text-xs font-semibold text-[var(--muted)]">服务端观测（camera-go2rtc-ice.ts）</p>
              {!hasRealSession ? (
                <p className="mt-1 text-sm text-[var(--muted)]">本次会话尚未开始连接</p>
              ) : serverView.status === "loaded" ? (
                <>
                  <p className="mt-1 text-base font-bold" data-testid="camera-observability-server-path">
                    {serverView.data.decision.policy === "relay" ? "已降级为中转（COTURN）" : "打洞优先"}
                    {serverView.data.decision.manual_direct ? " · 手动直连" : ""}
                  </p>
                  <p className="mt-1 text-sm text-[var(--muted)]">
                    {serverView.data.observed.probed
                      ? `go2rtc 报告：${serverView.data.observed.transport_path}（local=${serverView.data.observed.local_candidate_type ?? "不可用"}, remote=${serverView.data.observed.remote_candidate_type ?? "不可用"}）`
                      : "go2rtc 尚未报告本次会话的候选类型"}
                  </p>
                </>
              ) : serverView.status === "loading" ? (
                <p className="mt-1 text-sm text-[var(--muted)]">正在查询…</p>
              ) : serverView.status === "error" ? (
                <p className="mt-1 text-sm text-[var(--muted)]">查询失败</p>
              ) : (
                <p className="mt-1 text-sm text-[var(--muted)]">尚未查询</p>
              )}
            </div>
          </div>
          <p className="text-sm font-semibold" data-testid="camera-observability-agreement">
            {agree === true ? "客户端与服务端观测一致" : agree === false ? "⚠ 客户端与服务端观测不一致，值得关注（§7.6 ②）" : "暂无法比较（一方尚无定论）"}
          </p>
        </DetailSection>
      </StaggerReveal>

      {/* §7.2 point 3: 流量统计 + 图表；延迟图表 + 延迟分析。 */}
      <StaggerReveal index={2}>
        <DetailSection className="space-y-4 p-4" data-testid="camera-observability-charts-section">
          <h3 className="text-lg font-bold">流量与延迟</h3>
          <div>
            <p className="text-sm text-[var(--muted)]">
              延迟（RTT）· 来源：candidate-pair.currentRoundTripTime · 单位：ms · 窗口：本次会话
              {latency ? ` · ${latency.measuredCount}/${latency.totalSampleCount} 个样本有实测值` : ""}
            </p>
            {latency ? (
              <p className="mt-1 text-sm">
                最新 {formatMs(latency.lastMs)} · 均值 {formatMs(latency.avgMs)} · 区间 {formatMs(latency.minMs)} – {formatMs(latency.maxMs)}
              </p>
            ) : (
              <p className="mt-1 text-sm text-[var(--muted)]">尚无实测延迟数据</p>
            )}
            {latencyOption ? <EnergyChart title="延迟时间序列" option={latencyOption} className="mt-2 h-48" /> : null}
          </div>
          <div>
            <p className="text-sm text-[var(--muted)]">
              流量 · 来源：inbound-rtp / outbound-rtp 字节差分 · 单位：bps · 窗口：本次会话
              {traffic ? ` · 接收 ${traffic.measuredReceiveCount}/${traffic.totalSampleCount}、发送 ${traffic.measuredSendCount}/${traffic.totalSampleCount} 个样本有实测值` : ""}
            </p>
            {traffic ? (
              <p className="mt-1 text-sm">
                接收 最新 {formatBps(traffic.lastReceiveBps)} · 均值 {formatBps(traffic.avgReceiveBps)}；发送 最新 {formatBps(traffic.lastSendBps)} · 均值 {formatBps(traffic.avgSendBps)}
              </p>
            ) : (
              <p className="mt-1 text-sm text-[var(--muted)]">尚无实测流量数据</p>
            )}
            {trafficOption ? <EnergyChart title="流量时间序列" option={trafficOption} className="mt-2 h-48" /> : null}
          </div>
        </DetailSection>
      </StaggerReveal>

      {/* §7.2 point 4: 大量观测指标与 log 记录。 */}
      <StaggerReveal index={3}>
        <DetailSection className="space-y-3 p-4" data-testid="camera-observability-log-section">
          <h3 className="text-lg font-bold">观测指标与日志</h3>
          {rawSample ? (
            <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
              <div>
                <dt className="text-[var(--muted)]">transportPath</dt>
                <dd className="font-semibold tabular-nums">{rawSample.transportPath}</dd>
              </div>
              <div>
                <dt className="text-[var(--muted)]">candidateType</dt>
                <dd className="font-semibold tabular-nums">{rawSample.localCandidateType ?? "不可用"} / {rawSample.remoteCandidateType ?? "不可用"}</dd>
              </div>
              <div>
                <dt className="text-[var(--muted)]">RTT</dt>
                <dd className="font-semibold tabular-nums">{rawSample.roundTripTime.value === null ? "不可用" : `${rawSample.roundTripTime.value} ms`}</dd>
              </div>
              <div>
                <dt className="text-[var(--muted)]">接收码率</dt>
                <dd className="font-semibold tabular-nums">{formatBps(rawSample.videoReceiveBitrate.value)}</dd>
              </div>
              <div>
                <dt className="text-[var(--muted)]">发送码率</dt>
                <dd className="font-semibold tabular-nums">{formatBps(rawSample.videoSendBitrate.value)}</dd>
              </div>
              <div>
                <dt className="text-[var(--muted)]">抖动缓冲</dt>
                <dd className="font-semibold tabular-nums">{rawSample.jitterBufferDelayPerFrame.value === null ? "不可用" : `${rawSample.jitterBufferDelayPerFrame.value.toFixed(2)} ms/帧`}</dd>
              </div>
            </dl>
          ) : (
            <p className="text-sm text-[var(--muted)]">尚无实测样本</p>
          )}

          {/* PLAN_CAM_NEXT.md WP-4 / PLAN_REF.MD §5.4: 分辨率/编码器/码率/丢包
              这些术语与原始数值只属于这个 debug 面板，详情页的老人层只出一行
              概要（见 camera-device-info-section.tsx）。取数复用同一份
              rawSample（client-side webrtc-stats.ts）和 serverView.data.encoder
              （server-side encoder-facts.ts，走 WP-4 已经在这个面板里的同一个
              useCameraObservabilityServerView 轮询，不新增第二路取数）。 */}
          <div data-testid="camera-observability-encoder-section">
            <p className="text-sm font-semibold">画面与编码</p>
            {rawSample ? (
              <dl className="mt-1 grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
                <div>
                  <dt className="text-[var(--muted)]">分辨率</dt>
                  <dd className="font-semibold tabular-nums">
                    {rawSample.frameWidth.value === null || rawSample.frameHeight.value === null
                      ? "不可用"
                      : `${formatPx(rawSample.frameWidth.value)} x ${formatPx(rawSample.frameHeight.value)}`}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted)]">帧率</dt>
                  <dd className="font-semibold tabular-nums">{formatFps(rawSample.framesPerSecond.value)}</dd>
                </div>
              </dl>
            ) : (
              <p className="mt-1 text-sm text-[var(--muted)]">尚无实测样本</p>
            )}
            {serverView.status === "loaded" && serverView.data.encoder ? (
              <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 text-sm" data-testid="camera-observability-encoder-facts">
                <div>
                  <dt className="text-[var(--muted)]">codec</dt>
                  <dd className="font-semibold tabular-nums">{serverView.data.encoder.codec ?? "不可用"}</dd>
                </div>
                <div>
                  <dt className="text-[var(--muted)]">requested_bitrate</dt>
                  <dd className="font-semibold tabular-nums">{formatBps(serverView.data.encoder.requested_bitrate_bps)}</dd>
                </div>
                <div>
                  <dt className="text-[var(--muted)]">access_units</dt>
                  <dd className="font-semibold tabular-nums">{formatCount(serverView.data.encoder.access_units)}</dd>
                </div>
                <div>
                  <dt className="text-[var(--muted)]">bytes</dt>
                  <dd className="font-semibold tabular-nums">{formatCount(serverView.data.encoder.bytes)}</dd>
                </div>
                <div>
                  <dt className="text-[var(--muted)]">input_packets</dt>
                  {/* PLAN_CAM_NEXT.md WP-4 fact 3: null here means the deployed
                      go2rtc binary does not report this yet (pre-ccbb881) --
                      "不可用" is honest, "0" would falsely claim a measurement. */}
                  <dd className="font-semibold tabular-nums">{formatCount(serverView.data.encoder.input_packets)}</dd>
                </div>
                <div>
                  <dt className="text-[var(--muted)]">decoded_frames</dt>
                  <dd className="font-semibold tabular-nums">{formatCount(serverView.data.encoder.decoded_frames)}</dd>
                </div>
                <div>
                  <dt className="text-[var(--muted)]">dropped_packets</dt>
                  <dd className="font-semibold tabular-nums">{formatCount(serverView.data.encoder.dropped_packets)}</dd>
                </div>
              </dl>
            ) : (
              <p className="mt-2 text-sm text-[var(--muted)]">服务端尚未报告编码器数据</p>
            )}
          </div>

          <div>
            <p className="text-sm font-semibold">
              完整日志（{fullLog.length} 条{log.droppedCount > 0 ? `，另有 ${log.droppedCount} 条更早记录已被清理` : ""}）
            </p>
            {fullLog.length === 0 ? (
              <p className="mt-2 text-sm text-[var(--muted)]">暂无记录。</p>
            ) : (
              <ul className="mt-2 max-h-64 space-y-1 overflow-y-auto text-xs" data-testid="camera-observability-full-log">
                {fullLog.slice(0, 100).map((entry) => (
                  <li key={entry.id} className="rounded-lg bg-[var(--surface-muted)] px-2 py-1.5 font-mono" data-testid="camera-observability-log-entry">
                    <span className="text-[var(--muted)]">{shanghaiClockLabel(entry.at)}</span>{" "}
                    <span className="font-semibold">[{entry.kind}]</span> {entry.message}
                    {Object.keys(entry.detail).length > 0 ? <span className="text-[var(--muted)]"> {JSON.stringify(entry.detail)}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </DetailSection>
      </StaggerReveal>

      {/* PLAN_CAM_NEXT.md WP-5 (#10) / PLAN_REF.MD §5.5: 媒体全链路示意图 --
          camera-media-chain.tsx does its own encoder-rate history-keeping;
          this section only wires the two sources this file already holds. */}
      <StaggerReveal index={4}>
        <DetailSection className="space-y-3 p-4" data-testid="camera-media-chain-section">
          <h3 className="text-lg font-bold">媒体全链路</h3>
          <CameraDeviceInfoSection
            transportNow={transportNow}
            rawSample={rawSample}
            encoderWire={serverView.status === "loaded" ? serverView.data.encoder : null}
          />
          <CameraThumbnailStatsLine open={open} />
          <CameraMediaChain
            encoderWire={serverView.status === "loaded" ? serverView.data.encoder : null}
            cameraSourceWire={serverView.status === "loaded" ? serverView.data.camera_source : null}
            backendVideo={serverView.status === "loaded" ? serverView.data.backend_video : null}
            rawSample={rawSample}
            reducedMotion={reducedMotion}
          />
          <CameraEventLogSection />
        </DetailSection>
      </StaggerReveal>
    </div>
  );
}
