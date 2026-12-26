// Pure solar-forecast domain logic: daily aggregation of Open-Meteo hourly
// irradiance, least-squares calibration of that irradiance against real
// measured generation, and the honest degrade-by-sample-count ladder. No I/O,
// no server-only import, so this is fully unit-testable and reusable by both
// the server aggregation service and any presentation helpers.

export type HourlyRadiationPoint = {
  /** Open-Meteo returns naive local timestamps already in Asia/Shanghai, e.g. "2026-09-01T13:00". */
  time: string;
  ghi: number | null;
  cloudCover: number | null;
};

export type DailyRadiationAggregate = {
  date: string;
  ghiKwhM2: number;
  cloudCoverAvg: number | null;
  hoursCounted: number;
};

// Ports the API-gap filter from the reference script: a day only counts once
// it has at least 20 hourly samples (protects against a partial upstream
// response) and a positive total (protects against an all-null/zero gap).
const MIN_HOURS_FOR_VALID_DAY = 20;

export function aggregateHourlyGhiToDaily(points: HourlyRadiationPoint[]): DailyRadiationAggregate[] {
  const byDate = new Map<string, { ghiSum: number; cloudSum: number; count: number; cloudCount: number }>();
  const seen = new Set<string>();
  for (const point of points) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:00$/.test(point.time) || seen.has(point.time)) continue;
    seen.add(point.time);
    const date = point.time.slice(0, 10);
    const bucket = byDate.get(date) ?? { ghiSum: 0, cloudSum: 0, count: 0, cloudCount: 0 };
    if (point.ghi !== null && Number.isFinite(point.ghi) && point.ghi >= 0) {
      bucket.ghiSum += point.ghi;
      bucket.count += 1;
    }
    if (point.cloudCover !== null && Number.isFinite(point.cloudCover) && point.cloudCover >= 0 && point.cloudCover <= 100) {
      bucket.cloudSum += point.cloudCover;
      bucket.cloudCount += 1;
    }
    byDate.set(date, bucket);
  }
  const result: DailyRadiationAggregate[] = [];
  for (const [date, bucket] of byDate) {
    if (bucket.count >= MIN_HOURS_FOR_VALID_DAY && bucket.ghiSum > 0) {
      result.push({
        date,
        ghiKwhM2: bucket.ghiSum / 1_000,
        cloudCoverAvg: bucket.cloudCount >= MIN_HOURS_FOR_VALID_DAY ? bucket.cloudSum / bucket.cloudCount : null,
        hoursCounted: bucket.count,
      });
    }
  }
  return result.sort((left, right) => left.date.localeCompare(right.date));
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export type CalibrationSample = { date: string; ghiKwhM2: number; measuredKwh: number };

export type LinearRegressionResult = {
  slope: number;
  intercept: number;
  r2: number;
  sampleCount: number;
};

// Ordinary least squares of measured kWh against forecast GHI (kWh/m^2),
// replacing the reference script's single-point `panel_factor = actual/predicted`.
// Returns null rather than a fabricated factor when there are not enough
// completed days to define a line.
export function fitLinearRegression(samples: CalibrationSample[]): LinearRegressionResult | null {
  const n = samples.length;
  if (n < 2) return null;
  const xs = samples.map((sample) => sample.ghiKwhM2);
  const ys = samples.map((sample) => sample.measuredKwh);
  const xMean = mean(xs);
  const yMean = mean(ys);
  let sumXY = 0;
  let sumXX = 0;
  for (let index = 0; index < n; index += 1) {
    sumXY += (xs[index]! - xMean) * (ys[index]! - yMean);
    sumXX += (xs[index]! - xMean) ** 2;
  }
  if (sumXX === 0) {
    // No variance in observed radiation (degenerate); report a flat model
    // centred on the mean rather than dividing by zero.
    return { slope: 0, intercept: yMean, r2: 0, sampleCount: n };
  }
  const slope = sumXY / sumXX;
  const intercept = yMean - slope * xMean;
  const ssTot = ys.reduce((sum, y) => sum + (y - yMean) ** 2, 0);
  const ssRes = samples.reduce((sum, sample) => sum + (sample.measuredKwh - (intercept + slope * sample.ghiKwhM2)) ** 2, 0);
  const r2 = ssTot === 0 ? (ssRes === 0 ? 1 : 0) : 1 - ssRes / ssTot;
  return { slope, intercept, r2, sampleCount: n };
}

// Generation can never be negative; a low-radiation day predicted below zero
// by the fitted intercept is clamped rather than shown as negative kWh.
export function predictKwh(regression: Pick<LinearRegressionResult, "slope" | "intercept">, ghiKwhM2: number): number {
  return Math.max(0, regression.intercept + regression.slope * ghiKwhM2);
}

export type CalibrationTier = "conditions" | "measured" | "seasonal";

const MEASURED_MODE_SAMPLE_THRESHOLD = 7;
const SEASONAL_MODE_SAMPLE_THRESHOLD = 30;

export function calibrationTierFor(sampleCount: number): CalibrationTier {
  if (sampleCount >= SEASONAL_MODE_SAMPLE_THRESHOLD) return "seasonal";
  if (sampleCount >= MEASURED_MODE_SAMPLE_THRESHOLD) return "measured";
  return "conditions";
}

export function daysUntilMeasuredMode(sampleCount: number): number | null {
  return sampleCount >= MEASURED_MODE_SAMPLE_THRESHOLD ? null : MEASURED_MODE_SAMPLE_THRESHOLD - sampleCount;
}

export function daysUntilSeasonalMode(sampleCount: number): number | null {
  return sampleCount >= SEASONAL_MODE_SAMPLE_THRESHOLD ? null : SEASONAL_MODE_SAMPLE_THRESHOLD - sampleCount;
}

export type MonthlyMean = { month: number; value: number };
export type SeasonalModel = { rAvg: number; rAmp: number; phase: 6; fitted: boolean };

function seasonalBasis(month: number, phase: number): number {
  return Math.cos((2 * Math.PI * (month - phase)) / 12);
}

// Ports the reference script's seasonal model R_avg + R_amp*cos(2pi(month-6)/12)
// with the peak phase fixed at June (month 6, Northern-hemisphere summer).
// Fitting two linear parameters against a fixed basis is solvable in closed
// form (2x2 normal equations); no scipy/curve_fit dependency is required.
export function fitSeasonalModel(monthlyMeans: MonthlyMean[]): SeasonalModel {
  if (monthlyMeans.length === 0) return { rAvg: 0, rAmp: 0, phase: 6, fitted: false };
  const distinctMonths = new Set(monthlyMeans.map((row) => row.month));
  if (distinctMonths.size < 2) {
    const rAvg = mean(monthlyMeans.map((row) => row.value));
    return { rAvg, rAmp: rAvg * 0.55, phase: 6, fitted: false };
  }
  const n = monthlyMeans.length;
  let sumB = 0;
  let sumBB = 0;
  let sumY = 0;
  let sumBY = 0;
  for (const { month, value } of monthlyMeans) {
    const basis = seasonalBasis(month, 6);
    sumB += basis;
    sumBB += basis * basis;
    sumY += value;
    sumBY += basis * value;
  }
  const determinant = n * sumBB - sumB * sumB;
  if (Math.abs(determinant) < 1e-9) {
    const rAvg = mean(monthlyMeans.map((row) => row.value));
    return { rAvg, rAmp: rAvg * 0.55, phase: 6, fitted: false };
  }
  const rAvg = (sumY * sumBB - sumB * sumBY) / determinant;
  const rAmp = (n * sumBY - sumB * sumY) / determinant;
  return { rAvg, rAmp, phase: 6, fitted: true };
}

export function seasonalGhiForMonth(model: SeasonalModel, month: number): number {
  return Math.max(0, model.rAvg + model.rAmp * seasonalBasis(month, model.phase));
}

export type MonthlyEstimate = { month: number; ghiKwhM2: number; source: "observed" | "modeled"; predictedKwh: number };

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export function buildMonthlyEstimates(
  observedMonthly: MonthlyMean[],
  seasonal: SeasonalModel,
  regression: Pick<LinearRegressionResult, "slope" | "intercept">,
): MonthlyEstimate[] {
  const observedByMonth = new Map(observedMonthly.map((row) => [row.month, row.value]));
  const months: MonthlyEstimate[] = [];
  for (let month = 1; month <= 12; month += 1) {
    const observed = observedByMonth.get(month);
    const ghiKwhM2 = observed ?? seasonalGhiForMonth(seasonal, month);
    months.push({ month, ghiKwhM2, source: observed !== undefined ? "observed" : "modeled", predictedKwh: predictKwh(regression, ghiKwhM2) });
  }
  return months;
}

export function estimateAnnualKwh(monthly: MonthlyEstimate[]): number {
  return monthly.reduce((sum, row) => sum + row.predictedKwh * (MONTH_DAYS[row.month - 1] ?? 30), 0);
}

// Formats a floating-point kWh estimate as a two-decimal display string,
// trimming trailing zeros (matching the rest of the app's decimal-string
// convention for money/energy, e.g. domain/units.ts's formatScaledInteger).
export function formatKwh(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

export type RadiationBand = "high" | "mid" | "low";

// Bands pair with height/value labels in the UI rather than standing alone,
// so colour is never the only signal (elderly-first: never colour alone).
export function radiationBand(value: number, max: number): RadiationBand {
  if (max <= 0) return "low";
  const ratio = value / max;
  if (ratio >= 0.7) return "high";
  if (ratio >= 0.4) return "mid";
  return "low";
}

// Clear-sky index: actual GHI vs the theoretical extraterrestrial ceiling.
// Refuses tiny denominators (near sunrise/sunset) rather than reporting a
// meaningless spike.
export function clearSkyEfficiencyPercent(ghi: number, terrestrial: number): number | null {
  if (terrestrial <= 10) return null;
  return Math.min(100, (ghi / terrestrial) * 100);
}

// Approximate WMO-style cloud-cover banding for a plain-language label. These
// are the same everyday Chinese terms already used for weather apps, not a
// scientific classification.
export function conditionLabel(cloudCoverAvgPercent: number): string {
  if (cloudCoverAvgPercent < 20) return "晴";
  if (cloudCoverAvgPercent < 50) return "少云";
  if (cloudCoverAvgPercent < 80) return "多云";
  return "阴";
}
