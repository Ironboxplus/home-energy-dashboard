// PLAN_REF.MD §7.2 point 3 ("流量统计 + 流量图表；延迟图表 + 延迟分析") and
// point 2 ("系统工作状态 -- 是否用了 ICE、是否用了 TURN") consumed from
// domain/camera/webrtc-stats.ts (commit cabf890), NOT rebuilt: this module
// only SUMMARIZES a WebrtcStatsSeries for the observability panel. Every
// number it produces is either read straight off a WebrtcStatsSeries entry
// or derived by folding over the "sample" entries already in it --
// extraction, diffing and series-keying all stay in webrtc-stats.ts, exactly
// once, per the user's standing "不要写重复代码，要把项目逻辑分层"
// instruction.
//
// Why this is a SEPARATE file rather than more exports on webrtc-stats.ts:
// §7.5 point 1's split ("视觉摘要和原始样本严格分开，在数据结构层面，不在
// 渲染时临时判断") applies one level up here too. webrtc-stats.ts's own
// WebrtcStatsSnapshot/WebrtcRawStatsSample are the per-sample raw shape; the
// types below are the panel's own SERIES-level summary shape (an average, a
// count, "did this session ever downgrade") -- a different kind of object
// with a different audience (a debug panel deciding what headline to show),
// not a third normalization of the same per-sample facts. Keeping it out of
// webrtc-stats.ts also means this file can change how the panel presents
// data without touching the module every other camera surface (rung
// selection's own stats poll, the raw-sample debug table) depends on.
//
// Pure and framework-free, like every module it builds on: no DOM, no
// timers, no React.

import { toRawStatsSample, type TransportPath, type WebrtcRawStatsSample, type WebrtcStatsSeries, type WebrtcStatsSeriesEvent } from "@/domain/camera/webrtc-stats";

type SampleEvent = Extract<WebrtcStatsSeriesEvent, { kind: "sample" }>;
type IceReselectedEvent = Extract<WebrtcStatsSeriesEvent, { kind: "ice-reselected" }>;

function sampleEntries(series: WebrtcStatsSeries): readonly SampleEvent[] {
  return series.entries.filter((entry): entry is SampleEvent => entry.kind === "sample");
}

function reselectionEntries(series: WebrtcStatsSeries): readonly IceReselectedEvent[] {
  return series.entries.filter((entry): entry is IceReselectedEvent => entry.kind === "ice-reselected");
}

/**
 * §7.2 point 2's "以及是不是降级来的" (and whether it got there by
 * downgrading), as a single reusable classification -- shared by
 * summarizeTransportNow below AND features/camera/observability/
 * camera-observability-store.ts's debug-log synthesis, so the two never
 * independently reinvent what counts as a downgrade. A re-selection that
 * touches relay on neither end (e.g. one non-relay pair replaced by another,
 * such as the real ICE restart in tests/fixtures/webrtc-stats-real-capture.json)
 * is "lateral" -- worth marking on a chart (reselectionMarks below already
 * does), but not a downgrade or an upgrade.
 */
export type ReselectionTransition = "downgrade" | "upgrade" | "lateral";

export function classifyReselectionTransition(previousPath: TransportPath, nextPath: TransportPath): ReselectionTransition {
  if (previousPath !== "relay" && nextPath === "relay") return "downgrade";
  if (previousPath === "relay" && nextPath !== "relay") return "upgrade";
  return "lateral";
}

// --- §7.2 point 2: "系统工作状态" -- is ICE using a direct or relayed path right now, and did it get there by downgrading? -----

export type TransportNowSummary = {
  readonly transportPath: TransportPath;
  readonly localCandidateType: string | null;
  readonly remoteCandidateType: string | null;
  readonly sampledAt: number;
  /** True when this session's series recorded at least one re-selection
   * whose PREVIOUS path was not "relay" and whose NEXT path was "relay" --
   * i.e. a real downgrade happened inside this same session (hard
   * constraint 3: once relay, stays relay for the session, no toggle back).
   * Never inferred from the current path alone -- a session that started
   * relay (e.g. after a page reload that resumed a policy the server had
   * already set) is relay but was not observed to downgrade HERE. */
  readonly downgradedThisSession: boolean;
  /** True when a re-selection went the other way (relay -> non-relay) --
   * only possible for a session the server never marked sticky-relay, kept
   * distinct from downgradedThisSession rather than collapsed into one
   * "changed" boolean because the two mean opposite things to a reader. */
  readonly upgradedThisSession: boolean;
  readonly reselectionCount: number;
};

/**
 * Reads the LATEST sample in the series plus every re-selection event that
 * preceded it. Returns null only when the series has no sample at all yet
 * (nothing has been polled) -- §7.6 ⑤'s "missing is null, never a guessed
 * default" applied at the summary level: a caller must not be able to
 * mistake "no data yet" for "unknown transport", which summarizeTransportNow
 * would otherwise have to fabricate from nothing.
 */
export function summarizeTransportNow(series: WebrtcStatsSeries): TransportNowSummary | null {
  const samples = sampleEntries(series);
  const last = samples[samples.length - 1];
  if (!last) return null;

  let downgradedThisSession = false;
  let upgradedThisSession = false;
  for (const event of reselectionEntries(series)) {
    const transition = classifyReselectionTransition(event.previousPath, event.nextPath);
    if (transition === "downgrade") downgradedThisSession = true;
    if (transition === "upgrade") upgradedThisSession = true;
  }

  return {
    transportPath: last.snapshot.transportPath,
    localCandidateType: last.snapshot.localCandidateType,
    remoteCandidateType: last.snapshot.remoteCandidateType,
    sampledAt: last.snapshot.sampleAt,
    downgradedThisSession,
    upgradedThisSession,
    reselectionCount: reselectionEntries(series).length,
  };
}

// --- §7.2 point 3: "延迟图表 + 延迟分析" -----------------------------------

export type LatencyAnalysis = {
  readonly totalSampleCount: number;
  /** How many of those samples had a real currentRoundTripTime reading.
   * §7.6 ③: for a receive-only viewer this is the ONLY RTT source that
   * exists at all -- a sample with none is not a zero, it contributes
   * nothing to min/max/avg below and is counted here, not silently folded
   * into totalSampleCount as if it had a value. */
  readonly measuredCount: number;
  readonly minMs: number | null;
  readonly maxMs: number | null;
  readonly avgMs: number | null;
  readonly lastMs: number | null;
  readonly lastSampleAt: number | null;
};

/** null when the series has no sample at all -- see summarizeTransportNow's
 * own reasoning for why this is not a zeroed-out object instead. */
export function summarizeLatency(series: WebrtcStatsSeries): LatencyAnalysis | null {
  const samples = sampleEntries(series);
  if (samples.length === 0) return null;
  const values = samples.map((entry) => entry.snapshot.roundTripTimeMs).filter((value): value is number => value !== null);
  const last = samples[samples.length - 1]!;
  return {
    totalSampleCount: samples.length,
    measuredCount: values.length,
    minMs: values.length > 0 ? Math.min(...values) : null,
    maxMs: values.length > 0 ? Math.max(...values) : null,
    avgMs: values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
    lastMs: last.snapshot.roundTripTimeMs,
    lastSampleAt: last.snapshot.sampleAt,
  };
}

// --- §7.2 point 3: "流量统计 + 流量图表" ------------------------------------

export type TrafficAnalysis = {
  readonly totalSampleCount: number;
  /** Rate-derived metrics need TWO consecutive samples (diffWebrtcStatsSnapshots),
   * so this is <= totalSampleCount - 1, never equal to it for a series with
   * more than zero re-selections collapsing a rate to null, and always 0 for
   * a series with exactly one sample so far. */
  readonly measuredReceiveCount: number;
  readonly measuredSendCount: number;
  readonly avgReceiveBps: number | null;
  readonly avgSendBps: number | null;
  readonly lastReceiveBps: number | null;
  readonly lastSendBps: number | null;
};

export function summarizeTraffic(series: WebrtcStatsSeries): TrafficAnalysis | null {
  const samples = sampleEntries(series);
  if (samples.length === 0) return null;
  const receiveValues = samples.map((entry) => entry.rates?.videoReceiveBitrateBps ?? null).filter((value): value is number => value !== null);
  const sendValues = samples.map((entry) => entry.rates?.videoSendBitrateBps ?? null).filter((value): value is number => value !== null);
  const last = samples[samples.length - 1]!;
  return {
    totalSampleCount: samples.length,
    measuredReceiveCount: receiveValues.length,
    measuredSendCount: sendValues.length,
    avgReceiveBps: receiveValues.length > 0 ? receiveValues.reduce((sum, value) => sum + value, 0) / receiveValues.length : null,
    avgSendBps: sendValues.length > 0 ? sendValues.reduce((sum, value) => sum + value, 0) / sendValues.length : null,
    lastReceiveBps: last.rates?.videoReceiveBitrateBps ?? null,
    lastSendBps: last.rates?.videoSendBitrateBps ?? null,
  };
}

// --- Chart data, kept as plain points rather than an ECharts option so this
// stays testable with no chart library / no DOM involved. The React chart
// component (features/camera/observability/camera-observability-chart-options.ts)
// turns these into an EnergyChartOption. -----------------------------------

export type ChartPoint = { readonly at: number; readonly value: number | null };

/**
 * §7.5 point 3 / §7.6 ⑤: a sample with no real reading becomes an explicit
 * `null` point, never a 0 -- the chart layer is expected to render this as a
 * GAP (connectNulls: false, matching this codebase's own
 * buildPowerLineOption precedent), not an interpolated or zeroed value.
 */
export function latencyChartPoints(series: WebrtcStatsSeries): readonly ChartPoint[] {
  return sampleEntries(series).map((entry) => ({ at: entry.snapshot.sampleAt, value: entry.snapshot.roundTripTimeMs }));
}

export function receiveBitrateChartPoints(series: WebrtcStatsSeries): readonly ChartPoint[] {
  return sampleEntries(series).map((entry) => ({ at: entry.snapshot.sampleAt, value: entry.rates?.videoReceiveBitrateBps ?? null }));
}

export function sendBitrateChartPoints(series: WebrtcStatsSeries): readonly ChartPoint[] {
  return sampleEntries(series).map((entry) => ({ at: entry.snapshot.sampleAt, value: entry.rates?.videoSendBitrateBps ?? null }));
}

/**
 * §7.5 point 3's "图表无真实样本完全不占位": true only when at least one
 * point carries a real (non-null) value. A series that has been polling for
 * a while but never once got a real reading (e.g. every sample landed before
 * the first rate could be diffed) must render as "no chart", not as a chart
 * full of gaps -- this is the predicate the panel component checks before
 * deciding whether to render a chart block at all.
 */
export function hasAnyMeasuredPoint(points: readonly ChartPoint[]): boolean {
  return points.some((point) => point.value !== null);
}

/**
 * §7.6 ⑥ / §7.5 point 2: every ICE re-selection as a markable chart event
 * ("图表可回看并与事件相连"), keyed on wall-clock time so the SAME array
 * drives a vertical marker on both the latency and the traffic charts
 * without either one re-deriving it from the series independently.
 */
export type ReselectionMark = {
  readonly at: number;
  readonly label: string;
  readonly previousPath: TransportPath;
  readonly nextPath: TransportPath;
};

const PATH_LABEL: Record<TransportPath, string> = { direct: "直连", relay: "中转", unknown: "未知" };

export function reselectionMarks(series: WebrtcStatsSeries): readonly ReselectionMark[] {
  return reselectionEntries(series).map((event) => ({
    at: event.at,
    label: `ICE 重选：${PATH_LABEL[event.previousPath]} → ${PATH_LABEL[event.nextPath]}`,
    previousPath: event.previousPath,
    nextPath: event.nextPath,
  }));
}

// --- §7.2 point 4: "大量观测指标" -- the latest single sample, wrapped ------

/**
 * The most recent sample turned into webrtc-stats.ts's own §7.5-point-1
 * shape (value/unit/sampleAt/freshness per metric) -- the "原始样本" half of
 * the split this panel exists to honour, reusing toRawStatsSample rather
 * than re-wrapping the same numbers a second way. `null` when the series has
 * no sample yet.
 */
export function latestRawSample(series: WebrtcStatsSeries): WebrtcRawStatsSample | null {
  const samples = sampleEntries(series);
  const last = samples[samples.length - 1];
  if (!last) return null;
  return toRawStatsSample(last.snapshot, last.rates);
}

// --- §7.6 ②: "两路应当一致；不一致本身就是一个高价值的 debug 信号" ----------

/**
 * Compares this client's own transport classification against the
 * server-side view (server/services/camera-go2rtc-ice.ts, read through the
 * new GET /api/v1/camera/observability route). `null` whenever either side
 * has not resolved to a definite direct/relay reading yet -- an "unknown" on
 * either side is not a disagreement, it is one side having nothing to
 * compare, and reporting it as a mismatch would manufacture exactly the kind
 * of false debug signal this comparison exists to avoid.
 */
export function transportViewsAgree(clientPath: TransportPath | null, serverPath: TransportPath | null): boolean | null {
  if (clientPath === null || serverPath === null) return null;
  if (clientPath === "unknown" || serverPath === "unknown") return null;
  return clientPath === serverPath;
}
