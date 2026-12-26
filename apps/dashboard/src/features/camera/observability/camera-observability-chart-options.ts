// Turns domain/camera/camera-observability-presentation.ts's plain
// ChartPoint[]/ReselectionMark[] into an EnergyChartOption -- the SAME chart
// option type and the SAME echarts-rendering component
// (components/charts/echart.tsx) every other detail view already uses
// (dashboard-overview.tsx's power chart, EnergyCalendar's own charts), so
// this panel introduces no second charting stack.
//
// Kept separate from the domain layer on purpose: EnergyChartOption's shape
// is echarts' own vocabulary (markLine, areaStyle, tooltip formatter), which
// has nothing to do with what a "real sample" or "a gap" means -- that
// meaning lives entirely in domain/camera/camera-observability-presentation.ts
// and is unit-tested there with no chart library involved at all. This file
// is presentation-only glue and is not expected to carry its own test suite
// beyond what a Playwright spec exercises through the rendered chart.

import type { EnergyChartOption } from "@/features/energy/energy-chart-options";
import { shanghaiShortDateTimeLabel } from "@/domain/presentation/time-presentation";
import type { ChartPoint, ReselectionMark } from "@/domain/camera/camera-observability-presentation";

const RESELECTION_MARK_LINE = {
  symbol: "none",
  silent: false,
  lineStyle: { color: "#b8752c", width: 2, type: "dashed" as const },
  label: { formatter: "{b}", fontSize: 11, position: "insideEndTop" as const },
};

function markLineFor(marks: readonly ReselectionMark[]) {
  if (marks.length === 0) return {};
  return { markLine: { ...RESELECTION_MARK_LINE, data: marks.map((mark) => ({ xAxis: mark.at, name: mark.label })) } };
}

/**
 * §7.2 point 3's "延迟图表". `connectNulls: false` (matching
 * energy-chart-options.ts's own buildPowerLineOption precedent) is what
 * turns §7.6 ⑤'s "missing is null, never 0" into a visible GAP on the line
 * rather than an interpolated or zeroed reading. Every ICE re-selection
 * (§7.6 ⑥) is drawn as a vertical dashed markLine, not a gap and not a
 * silent reset -- the chart's whole reason for existing is to survive
 * exactly that moment.
 */
export function buildLatencyChartOption(points: readonly ChartPoint[], marks: readonly ReselectionMark[], reducedMotion: boolean): EnergyChartOption {
  return {
    animation: !reducedMotion,
    animationDurationUpdate: reducedMotion ? 0 : 200,
    aria: { enabled: true, label: { description: "摄像头连接延迟（RTT）时间序列，来自 candidate-pair.currentRoundTripTime。" } },
    tooltip: {
      trigger: "axis",
      formatter: (parameters: Array<{ value: [number, number | null] }>) => {
        const point = parameters[0];
        if (!point || point.value[1] === null) return "无实测延迟";
        return `${shanghaiShortDateTimeLabel(point.value[0])}<br/><strong>${Math.round(point.value[1])} ms</strong>`;
      },
    },
    grid: { left: 46, right: 18, top: 30, bottom: 40 },
    xAxis: { type: "time", axisLabel: { hideOverlap: true } },
    yAxis: { type: "value", name: "ms", min: 0 },
    series: [{
      id: "camera-rtt",
      type: "line",
      data: points.map((point) => [point.at, point.value]),
      showSymbol: false,
      smooth: 0.1,
      connectNulls: false,
      lineStyle: { color: "#2c6fb8", width: 2 },
      areaStyle: { color: "rgba(44,111,184,0.10)" },
      ...markLineFor(marks),
    }],
  };
}

/**
 * §7.2 point 3's "流量统计 + 流量图表". Two series (receive/send) on one
 * chart, both `connectNulls: false` for the same reason the latency chart
 * is. Send bitrate is legitimately null for the whole series for a
 * receive-only viewer (no outbound-rtp report exists at all -- §7.6's own
 * real-capture evidence) -- that series simply never draws anything rather
 * than being hidden outright, so a reader can see "this session sent
 * nothing" as an empty line rather than a chart that silently dropped a
 * whole series.
 */
export function buildTrafficChartOption(
  receivePoints: readonly ChartPoint[],
  sendPoints: readonly ChartPoint[],
  marks: readonly ReselectionMark[],
  reducedMotion: boolean,
): EnergyChartOption {
  return {
    animation: !reducedMotion,
    animationDurationUpdate: reducedMotion ? 0 : 200,
    aria: { enabled: true, label: { description: "摄像头视频收发码率时间序列，来自 inbound-rtp/outbound-rtp 字节计数差分。" } },
    tooltip: {
      trigger: "axis",
      formatter: (parameters: Array<{ seriesName: string; value: [number, number | null] }>) => {
        const at = parameters[0]?.value[0];
        if (at === undefined) return "";
        const lines = parameters
          .filter((p) => p.value[1] !== null)
          .map((p) => `${p.seriesName}：<strong>${Math.round((p.value[1] as number) / 1000)} kbps</strong>`);
        if (lines.length === 0) return "无实测码率";
        return `${shanghaiShortDateTimeLabel(at)}<br/>${lines.join("<br/>")}`;
      },
    },
    legend: { data: ["接收", "发送"] },
    grid: { left: 52, right: 18, top: 46, bottom: 40 },
    xAxis: { type: "time", axisLabel: { hideOverlap: true } },
    yAxis: { type: "value", name: "bps" },
    series: [
      {
        id: "camera-receive-bitrate",
        name: "接收",
        type: "line",
        data: receivePoints.map((point) => [point.at, point.value]),
        showSymbol: false,
        smooth: 0.1,
        connectNulls: false,
        lineStyle: { color: "#2c6fb8", width: 2 },
        ...markLineFor(marks),
      },
      {
        id: "camera-send-bitrate",
        name: "发送",
        type: "line",
        data: sendPoints.map((point) => [point.at, point.value]),
        showSymbol: false,
        smooth: 0.1,
        connectNulls: false,
        lineStyle: { color: "#b8752c", width: 2 },
      },
    ],
  };
}
