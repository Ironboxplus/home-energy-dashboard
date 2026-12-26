// PLAN_UI_FIX_3 §9.6: a 24-hour rainfall chart for the day-weather dialog --
// hourly precipitation (mm) as bars, precipitation probability (%) as a
// secondary-axis line, the same dual-Y-axis pattern already established by
// buildForecastHourlyOption in energy-chart-options.ts. That file is owned
// by the teammate covering §1-§4/§7 (they widen buildPowerLineOption there);
// this is a separate file per the plan's seam #3, importing only the
// `EnergyChartOption` TYPE from it -- a read-only dependency, not a
// modification.
import type { EnergyChartOption } from "@/features/energy/energy-chart-options";
import type { SolarForecastHourlyPoint } from "@/contracts/solar-forecast";
import type { WeatherIntelligence } from "@/contracts/weather-intelligence";

// Open-Meteo points use Shanghai wall time; consensus uses UTC instants.
const localMinute = (iso: string) =>
  new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 16);
export function buildTemperatureHourlyOption(
  hours: SolarForecastHourlyPoint[],
  intelligence: WeatherIntelligence | undefined,
  reducedMotion: boolean,
): EnergyChartOption {
  const models = new Map(
    intelligence?.hours.map((hour) => [localMinute(hour.time), hour]) ?? [],
  );
  const points = hours.map((hour) => ({
    hour,
    model: models.get(hour.time.slice(0, 16)),
  }));
  return {
    animation: !reducedMotion,
    tooltip: {
      trigger: "axis",
      valueFormatter: (value: unknown) =>
        value === null ? "—" : `${Number(value).toFixed(1)} °C`,
    },
    grid: { left: 42, right: 12, top: 32, bottom: 30 },
    xAxis: {
      type: "category",
      data: hours.map((hour) => hour.time.slice(11, 16)),
      boundaryGap: false,
      axisLabel: { interval: 3 },
    },
    yAxis: { type: "value", name: "°C", scale: true },
    series: [
      {
        id: "temperature-low",
        name: "模型最低",
        type: "line",
        data: points.map((p) => p.model?.temperature_low_c ?? null),
        symbol: "none",
        lineStyle: { opacity: 0.45, type: "dashed" },
      },
      {
        id: "temperature-high",
        name: "模型最高",
        type: "line",
        data: points.map((p) => p.model?.temperature_high_c ?? null),
        symbol: "none",
        lineStyle: { opacity: 0.45, type: "dashed" },
      },
      {
        id: "temperature",
        name: "温度",
        type: "line",
        data: points.map((p) => p.model?.temperature_c ?? p.hour.temperature_c),
        showSymbol: false,
        connectNulls: false,
        lineStyle: { width: 3 },
      },
    ],
  };
}

export function solarPointsForDate(
  data: WeatherIntelligence | undefined,
  date: string,
) {
  return (
    data?.solar.hours.filter(
      (hour) => localMinute(hour.time).slice(0, 10) === date,
    ) ?? []
  );
}

export function buildSolarHourlyOption(
  points: WeatherIntelligence["solar"]["hours"],
  reducedMotion: boolean,
): EnergyChartOption {
  return {
    animation: !reducedMotion,
    tooltip: {
      trigger: "axis",
      valueFormatter: (value: unknown) =>
        value === null ? "—" : `${Number(value).toFixed(2)} 度`,
    },
    grid: { left: 42, right: 12, top: 32, bottom: 30 },
    xAxis: {
      type: "category",
      data: points.map((hour) => localMinute(hour.time).slice(11, 16)),
      boundaryGap: false,
      axisLabel: { interval: 2 },
    },
    yAxis: { type: "value", name: "度/小时", min: 0 },
    series: [
      {
        id: "solar-low",
        name: "历史误差下界",
        type: "line",
        data: points.map((p) => p.low_kwh),
        symbol: "none",
        lineStyle: { opacity: 0.45, type: "dashed" },
      },
      {
        id: "solar-high",
        name: "历史误差上界",
        type: "line",
        data: points.map((p) => p.high_kwh),
        symbol: "none",
        lineStyle: { opacity: 0.45, type: "dashed" },
      },
      {
        id: "solar",
        name: "预计发电",
        type: "line",
        data: points.map((p) => p.energy_kwh),
        showSymbol: false,
        connectNulls: false,
        lineStyle: { width: 3 },
      },
    ],
  };
}

export type RainfallHourlyPoint = {
  /** Open-Meteo hourly `time`: a naive Asia/Shanghai wall-clock string, e.g. "2026-09-02T13:00". */
  time: string;
  precipitationMm: number | null;
  precipitationProbabilityPct: number | null;
};

// `time` is sliced directly rather than re-parsed through Date() for the
// same reason buildForecastHourlyOption's own comment gives: it is already a
// naive Asia/Shanghai wall-clock string, and re-parsing it without an offset
// risks silently shifting the hour whenever the runtime's local timezone
// isn't Asia/Shanghai.
export function buildRainfallHourlyOption(
  points: RainfallHourlyPoint[],
  reducedMotion: boolean,
): EnergyChartOption {
  return {
    animation: !reducedMotion,
    animationDuration: reducedMotion ? 0 : 700,
    animationEasing: "cubicOut",
    aria: {
      enabled: true,
      label: { description: "逐小时降水量与降水概率预测图。" },
    },
    tooltip: {
      trigger: "axis",
      formatter: (
        parameters: Array<{
          axisValueLabel: string;
          seriesName: string;
          value: number | null;
          marker: string;
        }>,
      ) => {
        if (!parameters.length) return "";
        const header = parameters[0]?.axisValueLabel ?? "";
        const lines = parameters.map(
          (item) =>
            `${item.marker}${item.seriesName}：<strong>${item.value ?? "—"}</strong>`,
        );
        return [header, ...lines].join("<br/>");
      },
    },
    legend: { top: 0, textStyle: { fontSize: 12 } },
    grid: { left: 44, right: 44, top: 42, bottom: 34 },
    xAxis: {
      type: "category",
      data: points.map((point) => point.time.slice(11, 16)),
      axisLabel: { fontSize: 11, interval: 2 },
    },
    yAxis: [
      {
        type: "value",
        name: "mm",
        position: "left",
        min: 0,
        axisLabel: { fontSize: 11 },
      },
      {
        type: "value",
        name: "概率%",
        position: "right",
        min: 0,
        max: 100,
        axisLabel: { fontSize: 11, formatter: "{value}%" },
        splitLine: { show: false },
      },
    ],
    series: [
      {
        id: "rain-amount",
        type: "bar",
        name: "降水量",
        data: points.map((point) => point.precipitationMm),
        yAxisIndex: 0,
        itemStyle: { color: "#3b82c4" },
      },
      {
        id: "rain-probability",
        type: "line",
        name: "降水概率",
        data: points.map((point) => point.precipitationProbabilityPct),
        yAxisIndex: 1,
        showSymbol: false,
        smooth: 0.2,
        lineStyle: { color: "#f59e0b", width: 2 },
        connectNulls: false,
      },
    ],
  };
}
