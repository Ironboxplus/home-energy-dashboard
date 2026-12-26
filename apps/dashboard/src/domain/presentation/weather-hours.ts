// Groups an already-sorted (ascending) run of hourly weather points into the
// human-readable time windows the day-weather dialog shows (PLAN_UI_FIX_3
// §9.5): "几点到几点有雨", continuous 晴/多云/阴/雨 stretches, and low-
// visibility/fog stretches. Pure, no React/I/O, callable from a test or a
// client component alike.

import { weatherCodeIsFog, weatherCodeIsPrecipitation } from "@/domain/presentation/weather-code";

export type WeatherHourPoint = {
  /** Open-Meteo hourly `time`: a naive Asia/Shanghai wall-clock string, e.g. "2026-09-02T13:00". */
  time: string;
  weatherCode: number | null;
  precipitationMm: number | null;
  precipitationProbabilityPct: number | null;
  visibilityM: number | null;
};

// Open-Meteo's hourly `time` has no UTC offset — re-parsing it through
// `Date`/`Intl.DateTimeFormat` (as time-presentation.ts's shanghaiHourLabel
// correctly does for real timestamped instants) would silently shift the
// hour whenever the process's own local timezone is not Asia/Shanghai,
// exactly the trap energy-chart-options.ts's buildForecastHourlyOption
// already documents and avoids by slicing the string directly. The hour is
// already sitting in the string, so this reads it directly and reuses the
// same 上午/下午 12-hour wording as the rest of the app's clock labels
// instead of a second, incompatible formatter.
function naiveShanghaiHourLabel(time: string): string {
  if (time.slice(11, 16) === "00:00") return "0时";
  const hour = Number(time.slice(11, 13));
  const meridiem = hour < 12 ? "上午" : "下午";
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  return `${meridiem}${twelve}时`;
}
function endLabel(time:string):string {
  const end=endOfHour(time);
  return end.slice(0,10)!==time.slice(0,10)?"次日0时":naiveShanghaiHourLabel(end);
}
function rainStartLabel(time:string):string {
  const previous=new Date(Date.parse(`${time}:00Z`)-3_600_000).toISOString().slice(0,16);
  return previous.slice(0,10)!==time.slice(0,10)?"前日23时":naiveShanghaiHourLabel(previous);
}

function endOfHour(time: string): string {
  return new Date(Date.parse(`${time}:00Z`) + 3_600_000).toISOString().slice(0, 16);
}

function adjacent(previous: string, next: string): boolean {
  return Date.parse(`${next}:00Z`) - Date.parse(`${previous}:00Z`) === 3_600_000;
}

function isRainingHour(point: WeatherHourPoint): boolean {
  if (point.precipitationMm !== null) return point.precipitationMm > 0;
  return weatherCodeIsPrecipitation(point.weatherCode);
}

export type RainWindow = {
  startLabel: string;
  endLabel: string;
  /** null only when every hour in the window is missing a precipitation reading. */
  peakMm: number | null;
  maxProbabilityPct: number | null;
};

export function summarizeRainWindows(points: readonly WeatherHourPoint[]): RainWindow[] {
  const windows: RainWindow[] = [];
  let current: WeatherHourPoint[] = [];
  const flush = () => {
    if (current.length === 0) return;
    const amounts = current.map((point) => point.precipitationMm).filter((value): value is number => value !== null);
    const probabilities = current.map((point) => point.precipitationProbabilityPct).filter((value): value is number => value !== null);
    windows.push({
      startLabel: rainStartLabel(current[0]!.time),
      endLabel: naiveShanghaiHourLabel(current.at(-1)!.time),
      peakMm: amounts.length > 0 ? Math.max(...amounts) : null,
      maxProbabilityPct: probabilities.length > 0 ? Math.max(...probabilities) : null,
    });
    current = [];
  };
  for (const point of points) {
    if (current.length && !adjacent(current.at(-1)!.time, point.time)) flush();
    if (isRainingHour(point)) current.push(point);
    else flush();
  }
  flush();
  return windows;
}

export type SkyCategory = "晴" | "多云" | "阴" | "雨";

// Four everyday buckets, coarser than weatherCodeToIconTag's finer WMO
// grouping (which separately distinguishes fog/snow/thunderstorm) because
// this section is specifically the plan's "晴/多云/阴/雨" phrasing. Fog and
// overcast both read as 阴 here; the dedicated 能见度/雾 section below is
// where fog gets its own honest treatment. Returns null for a null/unrecognised
// code so a run breaks rather than guessing which of the four it belongs to.
function skyCategoryForCode(code: number | null): SkyCategory | null {
  if (code === null) return null;
  if (code === 0) return "晴";
  if (code === 1 || code === 2) return "多云";
  if (code === 3 || code === 45 || code === 48) return "阴";
  if (
    (code >= 51 && code <= 57) || (code >= 61 && code <= 67) || (code >= 71 && code <= 77) ||
    (code >= 80 && code <= 82) || code === 85 || code === 86 || code === 95 || code === 96 || code === 99
  ) return "雨";
  return null;
}

export type SkyPeriod = { category: SkyCategory; startLabel: string; endLabel: string };

export function summarizeSkyPeriods(points: readonly WeatherHourPoint[]): SkyPeriod[] {
  const periods: SkyPeriod[] = [];
  let currentCategory: SkyCategory | null = null;
  let currentStart: string | null = null;
  let currentEnd: string | null = null;
  const flush = () => {
    if (currentCategory !== null && currentStart !== null && currentEnd !== null) {
      periods.push({ category: currentCategory, startLabel: naiveShanghaiHourLabel(currentStart), endLabel: endLabel(currentEnd) });
    }
    currentCategory = null;
    currentStart = null;
    currentEnd = null;
  };
  for (const point of points) {
    if (currentEnd && !adjacent(currentEnd, point.time)) flush();
    const category = skyCategoryForCode(point.weatherCode);
    if (category === null) {
      flush();
      continue;
    }
    if (category !== currentCategory) {
      flush();
      currentCategory = category;
      currentStart = point.time;
    }
    currentEnd = point.time;
  }
  flush();
  return periods;
}

// The standard meteorological visibility threshold for fog (WMO/METAR
// convention: fog is diagnosed below 1000m) — a documented definition, not
// an invented alarm level like the temperature thresholds §4 explicitly
// forbids. Used only to group hours for display, never to raise a warning.
const FOG_VISIBILITY_METERS = 1_000;

function isLowVisibilityHour(point: WeatherHourPoint): boolean {
  if (weatherCodeIsFog(point.weatherCode)) return true;
  return point.visibilityM !== null && point.visibilityM < FOG_VISIBILITY_METERS;
}

export type FogWindow = { startLabel: string; endLabel: string; minVisibilityM: number | null };

export function summarizeFogWindows(points: readonly WeatherHourPoint[]): FogWindow[] {
  const windows: FogWindow[] = [];
  let current: WeatherHourPoint[] = [];
  const flush = () => {
    if (current.length === 0) return;
    const visibilities = current.map((point) => point.visibilityM).filter((value): value is number => value !== null);
    windows.push({
      startLabel: naiveShanghaiHourLabel(current[0]!.time),
      endLabel: endLabel(current.at(-1)!.time),
      minVisibilityM: visibilities.length > 0 ? Math.min(...visibilities) : null,
    });
    current = [];
  };
  for (const point of points) {
    if (current.length && !adjacent(current.at(-1)!.time, point.time)) flush();
    if (isLowVisibilityHour(point)) current.push(point);
    else flush();
  }
  flush();
  return windows;
}
