import { shanghaiHourLabel, shanghaiShortDateTimeLabel } from "@/domain/presentation/time-presentation";

export type PowerPoint = { observedAt: string; valueInteger: number };
export type EnergyChartOption = {
  animation?: boolean;
  animationDurationUpdate?: number;
  animationDuration?: number;
  animationEasing?: string;
  aria?: { enabled: boolean; label?: { description: string } };
  tooltip?: Record<string, unknown>;
  legend?: Record<string, unknown>;
  grid?: Record<string, unknown>;
  // Widened to arrays (not just a single object) so dual-axis charts (e.g.
  // the solar-forecast hourly irradiance + cloud-cover overlay) can express
  // yAxis: [leftAxis, rightAxis].
  xAxis?: Record<string, unknown> | Record<string, unknown>[];
  yAxis?: Record<string, unknown> | Record<string, unknown>[];
  series: Array<{ id: string; type: "line" | "bar"; data: Array<unknown>; [key: string]: unknown }>;
};

// #6b7688 is styles/tokens.css's --muted (light theme), already duplicated as
// a literal for the same reason echart-themes.ts's whole palette is: canvas
// cannot resolve a CSS variable. Reused here rather than inventing a new hue
// -- like the rest of this file's series colours (line/area fills below), it
// is not swapped per theme.
//
// PLAN_UI_FIX_5 §2.4 follow-up: shipped at 0.14 alpha, which a household
// reported as invisible in practice -- sitting under the power line's own
// rgba(184,117,36,0.12) area fill, two overlapping low-alpha layers read as
// barely more than the page background. Raised well past that (0.32, plus an
// explicit border) specifically because this is an elderly-facing surface
// where "the household reported it as invisible" is the whole bug, not a
// borderline call -- an under-correction here just reproduces the same
// report. Still capped under 0.5 so an opaque 3px line drawn over or under it
// stays legible either way. The border repeats the same colour at higher
// alpha with no fill, giving the dusk/dawn boundary a crisp edge that does
// not depend on the fill alone reading as different from the background.
const NIGHT_AREA_COLOR = "rgba(107,118,136,0.32)";
const NIGHT_AREA_BORDER_COLOR = "rgba(107,118,136,0.7)";

// Shared by both the full detail chart and the card's mini chart so they can
// never end up with two different opinions on what "night" looks like.
// PLAN_UI_FIX_5 §2.4 no key at all when there is nothing to shade -- an empty
// `data: []` markArea still allocates the feature in ECharts for no visible
// effect, so this is the same "don't render a feature with nothing to say"
// discipline as the rest of this file's optional sections.
function nightMarkArea(nightSegments: ReadonlyArray<[string, string]>): Record<string, unknown> {
  if (nightSegments.length === 0) return {};
  return {
    markArea: {
      silent: true,
      itemStyle: { color: NIGHT_AREA_COLOR, borderColor: NIGHT_AREA_BORDER_COLOR, borderWidth: 1, borderType: "dashed" },
      data: nightSegments.map(([start, end]) => [{ xAxis: start }, { xAxis: end }]),
    },
  };
}

export function buildPowerLineOption(points: PowerPoint[], reducedMotion: boolean, nightSegments: ReadonlyArray<[string, string]> = []): EnergyChartOption {
  return {
    animation: !reducedMotion,
    animationDurationUpdate: reducedMotion ? 0 : 240,
    aria: { enabled: true, label: { description: "逆变器功率近24小时变化曲线，含昼夜背景。" } },
    tooltip: {
      trigger: "axis",
      // PLAN_UI_FIX_3 §2.2: drops seconds (the user's "不精确到分和秒" applies
      // to the tooltip's precision too) but keeps the date and minute -- a
      // hovered reading still has to be locatable to one real sample.
      formatter: (parameters: Array<{ value: [string, number] }>) => {
        const point = parameters[0];
        if (!point) return "";
        return `${shanghaiShortDateTimeLabel(point.value[0])}<br/><strong>${point.value[1]} W</strong>`;
      },
    },
    grid: { left: 50, right: 18, top: 38, bottom: 50 },
    xAxis: {
      type: "time",
      axisLabel: {
        hideOverlap: true,
        // PLAN_UI_FIX_3 §2.1: 上午/下午 + 12-hour hour only -- no date, no
        // minutes/seconds. shanghaiHourLabel is the one shared definition
        // (time-presentation.ts) every surface that prints this vocabulary
        // uses, so the axis, the tooltip and the power-extremes timestamps
        // can never independently drift into three different renderings of
        // the same instant.
        formatter: (value: number) => shanghaiHourLabel(value),
      },
    },
    yAxis: { type: "value", name: "W", min: 0 },
    series: [{
      id: "solar-power-samples",
      type: "line",
      data: points.map((point) => [point.observedAt, point.valueInteger]),
      showSymbol: false,
      smooth: 0.15,
      connectNulls: false,
      lineStyle: { color: "#b87524", width: 3 },
      areaStyle: { color: "rgba(184,117,36,0.12)" },
      markPoint: {
        symbolSize: 44,
        label: { fontSize: 12, fontWeight: "bold" },
        data: [{ type: "max", name: "峰值" }, { type: "min", name: "低点" }],
      },
      ...nightMarkArea(nightSegments),
    }],
  };
}

// The overview card's mini chart, PLAN_UI_FIX_5 §2.4 follow-up: the household
// card and the detail dialog it morphs into must show the same 24h window and
// the same night shading, which buildMiniTrendOption (below) cannot do --
// it's a category axis with no time coordinate for markArea to anchor to, and
// it is shared with the grid/forecast cards, so it is not the place to grow a
// time-axis/night-shading special case just for solar. This is a dedicated
// builder instead: same line/area colour and the same nightMarkArea helper as
// buildPowerLineOption, laid out at mini-chart scale (hidden axes, small
// margins, no markPoint labels -- there is no room for them at card size).
export function buildPowerMiniOption(points: PowerPoint[], nightSegments: ReadonlyArray<[string, string]>, reducedMotion: boolean): EnergyChartOption {
  return {
    animation: !reducedMotion,
    animationDurationUpdate: reducedMotion ? 0 : 220,
    aria: { enabled: true, label: { description: "逆变器近24小时功率趋势，含昼夜背景。" } },
    grid: { left: 4, right: 4, top: 6, bottom: 6 },
    xAxis: { type: "time", show: false },
    yAxis: { type: "value", show: false },
    series: [{
      id: "solar-power-mini",
      type: "line",
      data: points.map((point) => [point.observedAt, point.valueInteger]),
      showSymbol: false,
      smooth: 0.15,
      connectNulls: false,
      lineStyle: { color: "#b87524", width: 3 },
      areaStyle: { color: "rgba(184,117,36,0.12)" },
      ...nightMarkArea(nightSegments),
    }],
  };
}

export type ForecastHourlyPoint = {
  time: string;
  ghi: number | null;
  dni: number | null;
  cloudCover: number | null;
};

// Solar-forecast "chart_48h" analog, scoped to tomorrow's hourly rows: GHI
// and DNI irradiance curves on the left axis, cloud cover on a secondary
// right-hand percentage axis. `time` is a naive Asia/Shanghai wall-clock
// string ("YYYY-MM-DDTHH:MM") straight from Open-Meteo's timezone=Asia/
// Shanghai response, so the hour label is sliced directly rather than
// re-parsed through Date() (which would reinterpret it in the runtime's
// local timezone and could shift the hour).
export function buildForecastHourlyOption(points: ForecastHourlyPoint[], reducedMotion: boolean): EnergyChartOption {
  return {
    animation: !reducedMotion,
    animationDuration: reducedMotion ? 0 : 700,
    animationEasing: "cubicOut",
    aria: { enabled: true, label: { description: "明日逐小时太阳辐照度预测曲线，并叠加云量对比。" } },
    tooltip: {
      trigger: "axis",
      formatter: (parameters: Array<{ axisValueLabel: string; seriesName: string; value: number | null; marker: string }>) => {
        if (!parameters.length) return "";
        const header = parameters[0]?.axisValueLabel ?? "";
        const lines = parameters.map((item) => `${item.marker}${item.seriesName}：<strong>${item.value ?? "—"}</strong>`);
        return [header, ...lines].join("<br/>");
      },
    },
    legend: { top: 0, textStyle: { fontSize: 12 } },
    grid: { left: 50, right: 50, top: 42, bottom: 34 },
    xAxis: {
      type: "category",
      data: points.map((point) => point.time.slice(11, 16)),
      axisLabel: { fontSize: 11, interval: 2 },
    },
    yAxis: [
      { type: "value", name: "W/m²", position: "left", min: 0, axisLabel: { fontSize: 11 } },
      { type: "value", name: "云量%", position: "right", min: 0, max: 100, axisLabel: { fontSize: 11, formatter: "{value}%" }, splitLine: { show: false } },
    ],
    series: [
      {
        id: "forecast-ghi", type: "line", name: "总辐照 GHI", data: points.map((point) => point.ghi), yAxisIndex: 0,
        showSymbol: false, smooth: 0.2, lineStyle: { color: "#7c5cbf", width: 3 }, areaStyle: { color: "rgba(124,92,191,0.14)" }, connectNulls: false,
      },
      {
        id: "forecast-dni", type: "line", name: "直射 DNI", data: points.map((point) => point.dni), yAxisIndex: 0,
        showSymbol: false, smooth: 0.2, lineStyle: { color: "#c98a3d", width: 2, type: "dashed" }, connectNulls: false,
      },
      {
        id: "forecast-cloud", type: "line", name: "云量", data: points.map((point) => point.cloudCover), yAxisIndex: 1,
        showSymbol: false, smooth: 0.2, lineStyle: { color: "#94a3b8", width: 2 }, areaStyle: { color: "rgba(148,163,184,0.10)" }, connectNulls: false,
      },
    ],
  };
}

// value is nullable so a genuine data gap (e.g. an Open-Meteo partial-response
// day that fails the >=20h aggregation guard) renders as a break in the
// sparkline, not a fabricated 0 -- never turn null into 0, the same rule the
// detail view already follows.
//
// PLAN_UI_FIX_5 §2.1/§2.4 audit follow-up: the description used to read
// `${title}近期真实数据趋势` -- every caller's own `title` already states an
// exact window ("国家用电近14天", "今明后3天预计发电（度）"), so appending the
// vague "近期" on top just contradicted the precise window the title itself
// gives, e.g. producing "国家用电近14天近期真实数据趋势". Dropped, since the
// title alone already says which window this is.
export function buildMiniTrendOption(title: string, points: Array<{ date: string; value: string | null }>, color: string, reducedMotion: boolean): EnergyChartOption {
  return {
    animation: !reducedMotion,
    animationDurationUpdate: reducedMotion ? 0 : 220,
    aria: { enabled: true, label: { description: `${title}真实数据趋势。` } },
    grid: { left: 4, right: 4, top: 6, bottom: 6 },
    xAxis: { type: "category", show: false, data: points.map((point) => point.date) },
    yAxis: { type: "value", show: false },
    series: [{ id: `${title}-mini`, type: "line", data: points.map((point) => (point.value === null ? null : Number(point.value))), showSymbol: false, smooth: 0.25, connectNulls: false, lineStyle: { color, width: 3 }, areaStyle: { color: `${color}20` } }],
  };
}
