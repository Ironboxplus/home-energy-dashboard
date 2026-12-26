"use client";
import * as React from "react";
import {
  Cloud,
  CloudDrizzle,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSnow,
  CloudSun,
  Droplets,
  Sun,
  Sunrise,
  Sunset,
  Wind,
  Eye,
  ChevronDown,
} from "lucide-react";
import { AnimatedNumber } from "@/components/motion/animated-number";
import { Button } from "@/components/ui/button";
import {
  DetailSection,
  SectionPlaceholder,
} from "@/components/ui/detail-section";
import { EnergyChart } from "@/components/charts/echart";
import type { SolarForecastDetail } from "@/contracts/solar-forecast";
import {
  type WeatherIconTag,
  weatherCodeToIconTag,
  weatherCodeToLabel,
} from "@/domain/presentation/weather-code";
import {
  summarizeFogWindows,
  summarizeRainWindows,
  summarizeSkyPeriods,
} from "@/domain/presentation/weather-hours";
import { windDirectionLabel } from "@/domain/presentation/weather-wind";
import { showsPredictedKwh } from "@/features/solar-forecast/forecast-mode";
import { buildForecastHourlyOption } from "@/features/energy/energy-chart-options";
import {
  buildRainfallHourlyOption,
  buildTemperatureHourlyOption,
  buildSolarHourlyOption,
  solarPointsForDate,
} from "@/features/solar-forecast/weather-chart-options";
import {
  WeatherControls,
  WeatherVerification,
} from "@/features/solar-forecast/weather-controls";

const WEATHER_ICON_BY_TAG: Record<
  WeatherIconTag,
  React.ComponentType<{ className?: string }>
> = {
  clear: Sun,
  "partly-cloudy": CloudSun,
  cloudy: Cloud,
  fog: CloudFog,
  drizzle: CloudDrizzle,
  rain: CloudRain,
  snow: CloudSnow,
  showers: CloudRain,
  "snow-showers": CloudSnow,
  thunderstorm: CloudLightning,
  unknown: Cloud,
};
function WeatherIcon({
  code,
  className,
}: {
  code: number | null;
  className?: string;
}) {
  const Icon = WEATHER_ICON_BY_TAG[weatherCodeToIconTag(code)];
  return <Icon className={className} aria-hidden="true" />;
}
const number = (value: number | null, unit: string, decimals = 0) =>
  value === null ? "—" : `${value.toFixed(decimals)}${unit}`;

export function SolarForecastDetailView({
  detail,
  reducedMotion,
}: {
  detail: SolarForecastDetail;
  reducedMotion: boolean;
}): React.ReactElement {
  const showKwh = showsPredictedKwh(detail);
  const [pickedDate, setPickedDate] = React.useState<string | null>(
    detail.daily_forecast[0]?.date ?? detail.tomorrow.date,
  );
  const day =
    pickedDate === null
      ? undefined
      : (detail.daily_forecast.find((row) => row.date === pickedDate) ??
        detail.daily_forecast[0]);
  const date = day?.date ?? "";
  const hours =
    detail.hourly_by_date.find((group) => group.date === date)?.hours ?? [];
  const [kind, setKind] = React.useState<"temperature" | "rain" | "solar">(
    "temperature",
  );
  const solar = solarPointsForDate(detail.intelligence, date);
  const hasSolar = showKwh && solar.some((point) => point.energy_kwh !== null);
  const chartTitle =
    kind === "temperature"
      ? "逐小时温度"
      : kind === "rain"
        ? "逐小时降水量与概率"
        : hasSolar
          ? "逐小时预计发电"
          : "逐小时辐照与云量";
  const option = React.useMemo(
    () =>
      kind === "temperature"
        ? buildTemperatureHourlyOption(
            hours,
            detail.intelligence,
            reducedMotion,
          )
        : kind === "rain"
          ? buildRainfallHourlyOption(
              hours.map((point) => ({
                time: point.time,
                precipitationMm: point.precipitation_mm,
                precipitationProbabilityPct:
                  point.precipitation_probability_pct,
              })),
              reducedMotion,
            )
          : hasSolar
            ? buildSolarHourlyOption(solar, reducedMotion)
            : buildForecastHourlyOption(
                hours.map((point) => ({
                  time: point.time,
                  ghi: point.ghi,
                  dni: point.dni,
                  cloudCover: point.cloud_cover,
                })),
                reducedMotion,
              ),
    [kind, hours, detail.intelligence, reducedMotion, hasSolar, solar],
  );
  const todayDate = detail.daily_forecast[0]?.date;
  const dayLabel = (value: string) =>
    value === todayDate
      ? "今天"
      : value === detail.tomorrow.date
        ? "明天"
        : `${Number(value.slice(5, 7))}/${Number(value.slice(8))}`;
  const weatherPoints = hours.map((point) => ({
    time: point.time,
    weatherCode: point.weather_code,
    precipitationMm: point.precipitation_mm,
    precipitationProbabilityPct: point.precipitation_probability_pct,
    visibilityM: point.visibility_m,
  }));
  const rain = summarizeRainWindows(weatherPoints),
    fog = summarizeFogWindows(weatherPoints),
    sky = summarizeSkyPeriods(weatherPoints);
  return (
    <div data-testid="solar-forecast-detail" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-bold">未来16天</h3>
        {detail.intelligence ? (
          <WeatherControls data={detail.intelligence} />
        ) : null}
      </div>
      <div data-testid="weather-days" className="space-y-3">
        {detail.daily_forecast.map((row) => {
          const selected = row.date === date;
          const value = showKwh
            ? row.predicted_kwh === null
              ? null
              : Number(row.predicted_kwh)
            : row.ghi_kwh_m2;
          return (
            <DetailSection
              key={row.date}
              data-testid={`weather-day-${row.date}`}
              className={`min-w-0 p-4 sm:p-5 ${selected ? "border-[var(--forecast-ink)]" : ""}`}
            >
              <button
                type="button"
                aria-expanded={selected}
                aria-controls={`weather-hours-${row.date}`}
                aria-label={`查看${dayLabel(row.date)}天气详情，${weatherCodeToLabel(row.weather_code)}`}
                onClick={() => setPickedDate(selected ? null : row.date)}
                className="block w-full rounded-lg text-left outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]"
              >
                <div className="mb-3 flex items-center justify-between gap-3">
                  <span className="text-lg font-bold">
                    {dayLabel(row.date)}
                    {row.date === todayDate ||
                    row.date === detail.tomorrow.date ? (
                      <span className="ml-2 text-xs font-medium tabular-nums text-[var(--muted)]">
                        {row.date.slice(5).replace("-", "/")}
                      </span>
                    ) : null}
                  </span>
                  <ChevronDown
                    className={`size-4 text-[var(--muted)] transition-transform ${selected ? "rotate-180" : ""}`}
                  />
                </div>
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-lg font-bold">
                      <span className="text-sm font-medium text-[var(--muted)]">
                        {weatherCodeToLabel(row.weather_code)}
                      </span>
                    </h3>
                    <div className="mt-3 flex items-center gap-3">
                      <WeatherIcon
                        code={row.weather_code}
                        className="size-9 text-[var(--forecast-ink)]"
                      />
                      <span className="text-3xl font-bold tabular-nums">
                        {number(row.temperature_max_c, "°")}
                        <span className="ml-1 text-xl font-medium text-[var(--muted)]">
                          / {number(row.temperature_min_c, "°")}
                        </span>
                      </span>
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <span className="text-sm text-[var(--muted)]">
                      {showKwh ? "发电" : "辐照"}
                    </span>
                    <p className="mt-1 text-xl font-bold tabular-nums text-[var(--forecast-ink)]">
                      {number(value, showKwh ? "度" : "", 1)}
                    </p>
                    {!showKwh ? (
                      <span className="text-xs text-[var(--muted)]">
                        kWh/m²
                      </span>
                    ) : null}
                  </div>
                </div>
                <dl className="mt-4 grid grid-cols-2 gap-3 border-t border-[var(--border)] pt-3 text-sm">
                  <div className="flex items-start gap-1.5">
                    <dt>
                      <Droplets className="size-4 text-[var(--forecast-ink)]" />
                      <span className="sr-only">降水</span>
                    </dt>
                    <dd className="flex flex-col tabular-nums">
                      <span>{number(row.precipitation_sum_mm, "mm", 1)}</span>
                      <span className="text-xs text-[var(--muted)]">
                        {number(row.precipitation_probability_max_pct, "%")}
                      </span>
                    </dd>
                  </div>
                  <div className="flex items-start gap-1.5">
                    <dt>
                      <Wind className="size-4 text-[var(--forecast-ink)]" />
                      <span className="sr-only">风</span>
                    </dt>
                    <dd className="flex flex-col tabular-nums">
                      <span>{number(row.wind_speed_max_kmh, "km/h")}</span>
                      <span className="text-xs text-[var(--muted)]">
                        {windDirectionLabel(row.wind_direction_dominant_deg) ??
                          "—"}
                      </span>
                    </dd>
                  </div>
                </dl>
              </button>
              {selected ? (
                <div
                  id={`weather-hours-${row.date}`}
                  data-testid="weather-selected-day"
                  data-date={date}
                >
                  <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-sm sm:grid-cols-4">
                    <div>
                      <dt className="flex items-center gap-1 text-[var(--muted)]">
                        <Sunrise className="size-4" />
                        日出
                      </dt>
                      <dd className="mt-1 tabular-nums">
                        {row.sunrise?.slice(11, 16) ?? "—"}
                      </dd>
                    </div>
                    <div>
                      <dt className="flex items-center gap-1 text-[var(--muted)]">
                        <Sunset className="size-4" />
                        日落
                      </dt>
                      <dd className="mt-1 tabular-nums">
                        {row.sunset?.slice(11, 16) ?? "—"}
                      </dd>
                    </div>
                    <div>
                      <dt className="flex items-center gap-1 text-[var(--muted)]">
                        <Sun className="size-4" />
                        日照
                      </dt>
                      <dd className="mt-1 tabular-nums">
                        {number(row.sunshine_hours, "小时", 1)}
                      </dd>
                    </div>
                    <div>
                      <dt className="flex items-center gap-1 text-[var(--muted)]">
                        <Sun className="size-4" />
                        紫外线
                      </dt>
                      <dd className="mt-1 tabular-nums">
                        {number(row.uv_index_max, "")}
                      </dd>
                    </div>
                  </dl>
                  <div
                    role="group"
                    aria-label="逐小时预报类型"
                    className="mt-5 flex gap-2 border-t border-[var(--border)] pt-4"
                  >
                    {(
                      [
                        ["temperature", "温度"],
                        ["rain", "降水"],
                        ["solar", hasSolar ? "发电" : "光照"],
                      ] as const
                    ).map(([key, label]) => (
                      <Button
                        key={key}
                        type="button"
                        size="badge"
                        variant={kind === key ? "default" : "outline"}
                        aria-pressed={kind === key}
                        onClick={() => setKind(key)}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                  <div
                    data-testid="weather-hourly-chart"
                    data-date={date}
                    data-kind={kind}
                    className="mt-2"
                  >
                    {hours.length > 1 ? (
                      <EnergyChart
                        key={`${kind}:${hasSolar}`}
                        title={chartTitle}
                        option={option}
                        className="h-56 sm:h-64"
                      />
                    ) : (
                      <SectionPlaceholder className="h-40">
                        暂无逐小时预报
                      </SectionPlaceholder>
                    )}
                  </div>
                  <details className="mt-3 border-t border-[var(--border)] pt-3 text-sm">
                    <summary className="cursor-pointer font-semibold">
                      天气时段
                    </summary>
                    <div className="mt-3 space-y-2">
                      {sky.map((period, i) => (
                        <p key={`sky-${i}`}>
                          {period.startLabel}–{period.endLabel} ·{" "}
                          {period.category}
                        </p>
                      ))}
                      {rain.map((window, i) => (
                        <p key={`rain-${i}`}>
                          <Droplets className="mr-1 inline size-4" />
                          {window.startLabel}–{window.endLabel} ·{" "}
                          {number(window.peakMm, "mm", 1)}
                        </p>
                      ))}
                      {fog.map((window, i) => (
                        <p key={`fog-${i}`}>
                          <Eye className="mr-1 inline size-4" />
                          {window.startLabel}–{window.endLabel} · 能见度{" "}
                          {window.minVisibilityM === null
                            ? "—"
                            : `${(window.minVisibilityM / 1000).toFixed(1)}km`}
                        </p>
                      ))}
                      {day?.wind_gusts_max_kmh !== null &&
                      day?.wind_gusts_max_kmh !== undefined ? (
                        <p>阵风 {number(day.wind_gusts_max_kmh, "km/h")}</p>
                      ) : null}
                    </div>
                  </details>
                </div>
              ) : null}
            </DetailSection>
          );
        })}
      </div>
      {detail.intelligence?.nowcast.status === "ok" ? (
        <details className="mt-3 border-t border-[var(--border)] pt-3 text-sm">
          <summary className="cursor-pointer font-semibold">
            {detail.intelligence.nowcast.summary ?? "两小时降水"}
          </summary>
          <div
            className="mt-3 flex h-12 items-end gap-1"
            aria-label="未来两小时每五分钟降水量"
          >
            {detail.intelligence.nowcast.points.map((point) => (
              <div
                key={point.time}
                className="min-w-0 flex-1 rounded-t bg-[var(--forecast-ink)]"
                title={`${new Date(point.time).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit" })} · ${point.precip_mm}mm / 5分钟`}
                style={{
                  height: `${Math.max(2, (100 * point.precip_mm) / Math.max(0.1, ...detail.intelligence!.nowcast.points.map((p) => p.precip_mm)))}%`,
                }}
              />
            ))}
          </div>
        </details>
      ) : null}
      <details
        className="rounded-[20px] border border-[var(--border)] bg-[var(--surface)] p-3 sm:p-5"
        data-testid="weather-verification"
      >
        <summary className="cursor-pointer text-sm font-semibold text-[var(--muted)]">
          数据与核验
        </summary>
        <div className="mt-4 space-y-4">
          {showKwh ? (
            <dl className="flex flex-wrap gap-4 text-sm">
              <div>
                <dt className="text-[var(--muted)]">发电模型</dt>
                <dd>{detail.calibration.model ?? "linear"}</dd>
              </div>
              <div>
                <dt className="text-[var(--muted)]">记录</dt>
                <dd>{detail.calibration.sample_count} 天</dd>
              </div>
              <div>
                <dt className="text-[var(--muted)]">拟合</dt>
                <dd>{detail.calibration.r2?.toFixed(2) ?? "—"}</dd>
              </div>
            </dl>
          ) : null}
          {detail.intelligence ? (
            <WeatherVerification data={detail.intelligence} />
          ) : null}
          {showKwh && detail.backtest.length > 0 ? (
            <BacktestTable rows={detail.backtest} />
          ) : null}
          {detail.seasonal ? (
            <SeasonalEstimates seasonal={detail.seasonal} />
          ) : null}
        </div>
      </details>
    </div>
  );
}

function BacktestTable({ rows }: { rows: SolarForecastDetail["backtest"] }) {
  return (
    <DetailSection
      aria-labelledby="solar-forecast-backtest-title"
      data-testid="solar-forecast-backtest"
      className="p-4 sm:p-5"
    >
      <h3 id="solar-forecast-backtest-title" className="text-xl font-bold">
        预测 vs 实测（近期）
      </h3>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[420px] border-collapse text-left text-sm">
          <thead>
            <tr className="text-[var(--muted)]">
              <th className="py-2 pr-3 font-semibold">日期</th>
              <th className="py-2 pr-3 font-semibold">预测</th>
              <th className="py-2 pr-3 font-semibold">实测</th>
              <th className="py-2 pr-3 font-semibold">误差</th>
              <th className="py-2 font-semibold">误差率</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.date} className="border-t border-[var(--border)]">
                <td className="py-2 pr-3 tabular-nums">{row.date.slice(5)}</td>
                <td className="py-2 pr-3 tabular-nums">
                  {row.predicted_kwh} 度
                </td>
                <td className="py-2 pr-3 tabular-nums">
                  {row.measured_kwh} 度
                </td>
                <td className="py-2 pr-3 tabular-nums">{row.error_kwh} 度</td>
                <td className="py-2 tabular-nums">
                  {row.error_pct !== null ? `${row.error_pct}%` : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </DetailSection>
  );
}

function SeasonalEstimates({
  seasonal,
}: {
  seasonal: NonNullable<SolarForecastDetail["seasonal"]>;
}) {
  return (
    <DetailSection
      aria-labelledby="solar-forecast-seasonal-title"
      data-testid="solar-forecast-seasonal"
      className="p-4 sm:p-5"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 id="solar-forecast-seasonal-title" className="text-xl font-bold">
          按月与全年估算
        </h3>
        <p className="text-lg font-bold">
          全年约{" "}
          <AnimatedNumber
            value={seasonal.annual_estimate_kwh}
            decimals={0}
            unit="度"
          />
        </p>
      </div>
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
        {seasonal.monthly.map((row) => (
          <div
            key={row.month}
            className="rounded-[12px] bg-[var(--surface-muted)] p-2 text-center"
          >
            <p className="text-xs text-[var(--muted)]">
              {row.month}月{row.source === "modeled" ? " ·模型" : ""}
            </p>
            <p className="mt-1 text-base font-bold tabular-nums">
              {row.predicted_kwh}
            </p>
          </div>
        ))}
      </div>
    </DetailSection>
  );
}
