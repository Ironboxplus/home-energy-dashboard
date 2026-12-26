// Pure assembly of the solar-forecast card + detail payloads from already
// fetched rows. No I/O: the server service (get-solar-forecast.ts) does the
// SQLite reads and hands plain data in here, which keeps the calibration
// ladder, regression, seasonal model and formatting fully unit-testable
// without a real database.

import type { SolarForecastCard, SolarForecastDetail, SolarForecastHourlyPoint } from "@/contracts/solar-forecast";
import { isRetiredSolarDailySourceEntity } from "@/domain/solar-daily-guard";
import { addShanghaiDays } from "@/domain/time";
import { weatherCodeToLabel } from "@/domain/presentation/weather-code";
import { selectSolarModel, type SolarPredictor } from "@/domain/solar-model";
import {
  buildMonthlyEstimates,
  calibrationTierFor,
  conditionLabel,
  daysUntilMeasuredMode,
  daysUntilSeasonalMode,
  estimateAnnualKwh,
  fitLinearRegression,
  fitSeasonalModel,
  formatKwh,
  radiationBand,
  type CalibrationSample,
  type CalibrationTier,
  type LinearRegressionResult,
} from "@/domain/solar-forecast";

export type ForecastDailyInput = {
  date: string;
  ghiKwhM2: number | null;
  cloudCoverAvg: number | null;
  radiationSumMj: number | null;
  sunshineDurationS: number | null;
  daylightDurationS: number | null;
  sunrise: string | null;
  sunset: string | null;
  // PLAN_UI_FIX_3 §9: real weather, not just irradiance. All nullable —
  // Open-Meteo's own daily weather fields can be absent even when GHI is
  // present, and a missing reading must never render as 0.
  weatherCode: number | null;
  temperatureMaxC: number | null;
  temperatureMinC: number | null;
  precipitationSumMm: number | null;
  precipitationProbabilityMaxPct: number | null;
  windSpeedMaxKmh: number | null;
  windGustsMaxKmh: number | null;
  windDirectionDominantDeg: number | null;
  uvIndexMax: number | null;
};

export type ForecastHourlyInput = {
  time: string;
  ghi: number | null;
  dni: number | null;
  gti: number | null;
  directRadiation: number | null;
  diffuseRadiation: number | null;
  terrestrialRadiation: number | null;
  cloudCover: number | null;
  weatherCode: number | null;
  temperatureC: number | null;
  precipitationMm: number | null;
  precipitationProbabilityPct: number | null;
  windSpeedKmh: number | null;
  windGustsKmh: number | null;
  visibilityM: number | null;
  relativeHumidityPct: number | null;
};

// One day's full hourly breakdown, keyed by date, covering the same 16-day
// forecast window as `daily_forecast` (PLAN_UI_FIX_3 §9.5: the day-weather
// dialog needs this for whichever of the 16 days a reader taps, not just
// tomorrow). Sourced from the same already-cached Open-Meteo rows as
// `hourlyTomorrow` -- see get-solar-forecast.ts -- never a second request.
export type ForecastHourlyDayGroup = { date: string; hours: ForecastHourlyInput[] };

export type MeasuredDailyInput = { date: string; valueWh: number; quality: "ok" | "estimated" | "missing" | "reset_detected"; sourceEntityId: string };
export type SolarForecastFreshness = { status: "ok" | "stale" | "missing"; fetchedAt: string | null };
export type SolarForecastLocation = { latitude: number; longitude: number; tilt: number; azimuth: number };

export type SolarForecastAssemblyInput = {
  weatherSubjectId?: string;
  energySubjectId?: string;
  physicalDailyPredictions?: Record<string, number>;
  today: string;
  generatedAt: string;
  forecastDaily: ForecastDailyInput[];
  hourlyTomorrow: ForecastHourlyInput[];
  hourlyByDate: ForecastHourlyDayGroup[];
  measuredDaily: MeasuredDailyInput[];
  freshness: SolarForecastFreshness;
  location: SolarForecastLocation;
};

type Calibration = {
  predictor: SolarPredictor;
  samples: CalibrationSample[];
  regression: LinearRegressionResult | null;
  tier: CalibrationTier;
  showKwh: boolean;
};

// Builds the least-squares calibration samples from completed natural days
// only: date strictly before today, a permanently-authoritative source
// entity (never the retired sensor -- shared with the ingestion guard via
// domain/solar-daily-guard.ts so "which source entity may speak for
// solar_energy_daily" is defined exactly once, not re-derived here), a
// persisted-quality "ok" measured row, a positive measured value (defensive:
// a genuine zero-kWh solar day is not physically plausible either), and a
// matching forecast day that passed the >=20h/positive-sum guard.
function computeCalibration(today: string, forecastByDate: Map<string, ForecastDailyInput>, measuredDaily: MeasuredDailyInput[]): Calibration {
  const samples: CalibrationSample[] = [];
  for (const row of measuredDaily) {
    if (row.date >= today) continue;
    if (isRetiredSolarDailySourceEntity(row.sourceEntityId)) continue;
    if (row.quality !== "ok") continue;
    if (row.valueWh <= 0) continue;
    const forecastRow = forecastByDate.get(row.date);
    if (!forecastRow || forecastRow.ghiKwhM2 === null) continue;
    samples.push({ date: row.date, ghiKwhM2: forecastRow.ghiKwhM2, measuredKwh: row.valueWh / 1_000 });
  }
  const regression = fitLinearRegression(samples);
  const tier = calibrationTierFor(samples.length);
  const predictor=selectSolarModel(samples.map(s=>{const row=forecastByDate.get(s.date)!;return {date:s.date,ghi:s.ghiKwhM2,actual:s.measuredKwh,temperature:row.temperatureMaxC!==null&&row.temperatureMinC!==null?(row.temperatureMaxC+row.temperatureMinC)/2:null,cloud:row.cloudCoverAvg};}));
  return { samples, regression, tier, showKwh: tier !== "conditions", predictor };
}

function modelPrediction(predictor:SolarPredictor,row:ForecastDailyInput):number|null {
  return row.ghiKwhM2===null?null:predictor.predict({date:row.date,ghi:row.ghiKwhM2,temperature:row.temperatureMaxC!==null&&row.temperatureMinC!==null?(row.temperatureMaxC+row.temperatureMinC)/2:null,cloud:row.cloudCoverAvg});
}

// Tomorrow's forecast irradiance as a percentage change from today's -- the
// one arithmetic definition shared by the card's `radiation_delta_pct` and
// the detail's own `radiation_delta_pct` (contracts/solar-forecast.ts). Both
// builders look today/tomorrow up the same way, through `forecastByDate.get`
// on the two dates, rather than one of them assuming a positional field
// (like the detail's `daily_forecast[0]`) is always today -- it isn't,
// whenever today's row is absent from `forecastDaily`, which used to make
// the detail's own client-side derivation silently divide tomorrow's GHI by
// itself and report "和今天差不多" instead of the honest "no ratio to
// state". A missing or non-positive today reading returns null, never a
// fabricated 0.
export function radiationDeltaPercent(todayGhiKwhM2: number | null | undefined, tomorrowGhiKwhM2: number | null | undefined): number | null {
  if (todayGhiKwhM2 == null || todayGhiKwhM2 <= 0 || tomorrowGhiKwhM2 == null) return null;
  return ((tomorrowGhiKwhM2 - todayGhiKwhM2) / todayGhiKwhM2) * 100;
}

// PLAN_UI_FIX_3 §10 -- the real bug the household caught: "明天是10.4，今天是
// 9.3 这叫明天比今天多25%?". radiationDeltaPercent above is a ratio of
// irradiance (GHI); it is arithmetically correct but is NOT the ratio of the
// two 度 figures printed next to it, because predictKwh applies a fitted
// regression (kWh = slope*GHI + intercept) whose intercept is not zero.
// Production case captured 2026-09-02: GHI 4.646 -> 5.793 kWh/m^2 is +24.69%,
// but the predicted generation those two GHI values produce is 9.3 -> 10.4
// 度, only +11.8%. Any surface whose label says "发电" (generation) must use
// this function, not radiationDeltaPercent, once a regression exists.
// Null-guarded exactly like radiationDeltaPercent: a non-positive or missing
// today figure has no honest ratio to state.
export function generationDeltaPercent(todayPredictedKwh: number | null | undefined, tomorrowPredictedKwh: number | null | undefined): number | null {
  if (todayPredictedKwh == null || todayPredictedKwh <= 0 || tomorrowPredictedKwh == null) return null;
  return ((tomorrowPredictedKwh - todayPredictedKwh) / todayPredictedKwh) * 100;
}

function mapHourlyPoint(point: ForecastHourlyInput): SolarForecastHourlyPoint {
  return {
    time: point.time,
    ghi: point.ghi,
    dni: point.dni,
    gti: point.gti,
    direct_radiation: point.directRadiation,
    diffuse_radiation: point.diffuseRadiation,
    terrestrial_radiation: point.terrestrialRadiation,
    cloud_cover: point.cloudCover,
    weather_code: point.weatherCode,
    temperature_c: point.temperatureC,
    precipitation_mm: point.precipitationMm,
    precipitation_probability_pct: point.precipitationProbabilityPct,
    wind_speed_kmh: point.windSpeedKmh,
    wind_gusts_kmh: point.windGustsKmh,
    visibility_m: point.visibilityM,
    relative_humidity_pct: point.relativeHumidityPct,
  };
}

export function buildSolarForecastCard(input: SolarForecastAssemblyInput): SolarForecastCard {
  const forecastByDate = new Map(input.forecastDaily.map((row) => [row.date, row]));
  const { samples, regression, tier, showKwh, predictor } = computeCalibration(input.today, forecastByDate, input.measuredDaily);
  const todayRow = forecastByDate.get(input.today) ?? null;
  const tomorrowDate = addShanghaiDays(input.today, 1);
  const tomorrowRow = forecastByDate.get(tomorrowDate) ?? null;

  // Predicted 度 for one day, gated the same way every kWh figure on this
  // card already is (showKwh / regression present / a real GHI to feed it).
  // One definition used for today, tomorrow and the 3-day sparkline so none
  // of them can silently diverge on when a figure is honestly predictable.
  const predictedKwhNumber = (row: ForecastDailyInput | null): number | null =>
    showKwh && regression && row?.ghiKwhM2 != null ? input.physicalDailyPredictions?.[row.date] ?? modelPrediction(predictor,row) : null;
  const todayPredictedKwhNumber = predictedKwhNumber(todayRow);
  const tomorrowPredictedKwhNumber = predictedKwhNumber(tomorrowRow);

  const radiationDeltaPct = radiationDeltaPercent(todayRow?.ghiKwhM2, tomorrowRow?.ghiKwhM2);

  // PLAN_UI_FIX_5 §3: starts today (offset 0), not tomorrow -- the card's
  // headline is generation_delta_pct, tomorrow *relative to today* (below),
  // so a sparkline that omits today gives the reader nothing to compare that
  // headline against.
  const threeDayOutlook = [0, 1, 2].map((offset) => {
    const date = addShanghaiDays(input.today, offset);
    const row = forecastByDate.get(date) ?? null;
    const predicted = predictedKwhNumber(row);
    return { date, predicted_kwh: predicted !== null ? formatKwh(predicted) : null, ghi_kwh_m2: row?.ghiKwhM2 ?? null };
  });

  return {
    mode: tier,
    sample_count: samples.length,
    days_until_measured_mode: daysUntilMeasuredMode(samples.length),
    tomorrow_date: tomorrowDate,
    condition_label: tomorrowRow?.weatherCode != null ? weatherCodeToLabel(tomorrowRow.weatherCode) : tomorrowRow?.cloudCoverAvg != null ? conditionLabel(tomorrowRow.cloudCoverAvg) : "暂无预报",
    sunshine_hours: tomorrowRow?.sunshineDurationS != null ? tomorrowRow.sunshineDurationS / 3_600 : null,
    radiation_delta_pct: radiationDeltaPct,
    // See generationDeltaPercent's own comment (§10): this, not
    // radiation_delta_pct, is the number any "发电" (generation) label must
    // pair with once the regression exists.
    generation_delta_pct: generationDeltaPercent(todayPredictedKwhNumber, tomorrowPredictedKwhNumber),
    today_predicted_kwh: todayPredictedKwhNumber !== null ? formatKwh(todayPredictedKwhNumber) : null,
    predicted_kwh: tomorrowPredictedKwhNumber !== null ? formatKwh(tomorrowPredictedKwhNumber) : null,
    delta_kwh: todayPredictedKwhNumber !== null && tomorrowPredictedKwhNumber !== null
      ? formatKwh(tomorrowPredictedKwhNumber - todayPredictedKwhNumber)
      : null,
    three_day_outlook: threeDayOutlook,
    freshness_status: input.freshness.status,
  };
}

export function buildSolarForecastDetail(input: SolarForecastAssemblyInput): SolarForecastDetail {
  const forecastByDate = new Map(input.forecastDaily.map((row) => [row.date, row]));
  const { samples, regression, tier, showKwh, predictor } = computeCalibration(input.today, forecastByDate, input.measuredDaily);
  const todayRow = forecastByDate.get(input.today) ?? null;
  const tomorrowDate = addShanghaiDays(input.today, 1);
  const tomorrowRow = forecastByDate.get(tomorrowDate) ?? null;
  const predictedKwhNumber = (row: ForecastDailyInput | null): number | null =>
    showKwh && regression && row?.ghiKwhM2 != null ? input.physicalDailyPredictions?.[row.date] ?? modelPrediction(predictor,row) : null;
  const todayPredictedKwhNumber = predictedKwhNumber(todayRow);
  const tomorrowPredictedKwhNumber = predictedKwhNumber(tomorrowRow);

  const futureRows = input.forecastDaily
    .filter((row) => row.date >= input.today)
    .sort((left, right) => left.date.localeCompare(right.date))
    .slice(0, 16);
  const maxFutureGhi = Math.max(0, ...futureRows.map((row) => row.ghiKwhM2 ?? 0));
  const dailyForecast = futureRows.map((row) => {
    const predicted = predictedKwhNumber(row);
    return {
      date: row.date,
      ghi_kwh_m2: row.ghiKwhM2,
      radiation_sum_mj: row.radiationSumMj,
      cloud_cover_avg: row.cloudCoverAvg,
      predicted_kwh: predicted !== null ? formatKwh(predicted) : null,
      band: row.ghiKwhM2 !== null ? radiationBand(row.ghiKwhM2, maxFutureGhi) : null,
      is_forecast: true,
      // PLAN_UI_FIX_3 §9.4: real weather per day, not just irradiance.
      weather_code: row.weatherCode,
      temperature_max_c: row.temperatureMaxC,
      temperature_min_c: row.temperatureMinC,
      precipitation_sum_mm: row.precipitationSumMm,
      precipitation_probability_max_pct: row.precipitationProbabilityMaxPct,
      wind_speed_max_kmh: row.windSpeedMaxKmh,
      wind_gusts_max_kmh: row.windGustsMaxKmh,
      wind_direction_dominant_deg: row.windDirectionDominantDeg,
      uv_index_max: row.uvIndexMax,
      sunshine_hours: row.sunshineDurationS != null ? row.sunshineDurationS / 3_600 : null,
      sunrise: row.sunrise,
      sunset: row.sunset,
    };
  });

  const hourlyTomorrow = input.hourlyTomorrow.map(mapHourlyPoint);
  // PLAN_UI_FIX_3 §9.5: only the days actually rendered in dailyForecast
  // (today..+15) get an hourly group -- a reader can only ever click one of
  // those 16 cards, so nothing past that window needs shipping.
  const dailyDates = new Set(dailyForecast.map((row) => row.date));
  const hourlyByDate = input.hourlyByDate
    .filter((group) => dailyDates.has(group.date))
    .map((group) => ({ date: group.date, hours: group.hours.map(mapHourlyPoint) }));

  // True forecast verification is populated from immutable vintages by the service.
  // Fitting completed dates and then scoring those same dates is not forecast accuracy.
  const backtest:SolarForecastDetail["backtest"]=[];

  let seasonal: SolarForecastDetail["seasonal"] = null;
  if (tier === "seasonal" && regression && new Set(samples.map(s=>s.date.slice(0,7))).size>=6) {
    const monthlyGhi = new Map<number, number[]>();
    for (const row of input.forecastDaily) {
      if (row.date >= input.today || row.ghiKwhM2 === null) continue;
      const month = Number(row.date.slice(5, 7));
      const bucket = monthlyGhi.get(month) ?? [];
      bucket.push(row.ghiKwhM2);
      monthlyGhi.set(month, bucket);
    }
    const observedMonthly = [...monthlyGhi.entries()].map(([month, values]) => ({ month, value: values.reduce((sum, value) => sum + value, 0) / values.length }));
    const seasonalModel = fitSeasonalModel(observedMonthly);
    const monthlyEstimates = buildMonthlyEstimates(observedMonthly, seasonalModel, regression);
    const annual = estimateAnnualKwh(monthlyEstimates);
    seasonal = {
      monthly: monthlyEstimates.map((row) => ({ month: row.month, ghi_kwh_m2: row.ghiKwhM2, source: row.source, predicted_kwh: formatKwh(row.predictedKwh) })),
      annual_estimate_kwh: formatKwh(annual),
    };
  }

  return {
    schema_version: "1.0",
    generated_at: input.generatedAt,
    mode: tier,
    location: input.location,
    freshness: { status: input.freshness.status, fetched_at: input.freshness.fetchedAt },
    calibration: {
      model: predictor.method,
      validation_samples: predictor.validation_samples,
      baseline_mae_kwh: predictor.baseline_mae,
      candidate_mae_kwh: predictor.candidate_mae,
      sample_count: samples.length,
      days_until_measured_mode: daysUntilMeasuredMode(samples.length),
      days_until_seasonal_mode: daysUntilSeasonalMode(samples.length),
      r2: regression?.r2 ?? null,
      slope: regression?.slope ?? null,
      intercept: regression?.intercept ?? null,
    },
    // Same field, same meaning as solarForecastCardSchema's radiation_delta_pct
    // above: tomorrow's forecast irradiance as a percentage change from
    // today's. Populated server-side (radiationDeltaPercent in
    // solar-forecast-presentation.ts) rather than left for the client to
    // derive from daily_forecast[0]/tomorrow.ghi_kwh_m2, so every surface that
    // states this figure reads the same number.
    radiation_delta_pct: radiationDeltaPercent(todayRow?.ghiKwhM2, tomorrowRow?.ghiKwhM2),
    // PLAN_UI_FIX_3 §10: the pairing a "发电" (generation) label must use
    // instead, plus the two 度 figures behind it so a reader can verify the
    // ratio themselves -- see generationDeltaPercent.
    generation_delta_pct: generationDeltaPercent(todayPredictedKwhNumber, tomorrowPredictedKwhNumber),
    today_predicted_kwh: todayPredictedKwhNumber !== null ? formatKwh(todayPredictedKwhNumber) : null,
    tomorrow: {
      date: tomorrowDate,
      condition_label: tomorrowRow?.weatherCode != null ? weatherCodeToLabel(tomorrowRow.weatherCode) : tomorrowRow?.cloudCoverAvg != null ? conditionLabel(tomorrowRow.cloudCoverAvg) : "暂无预报",
      cloud_cover_avg: tomorrowRow?.cloudCoverAvg ?? null,
      sunshine_hours: tomorrowRow?.sunshineDurationS != null ? tomorrowRow.sunshineDurationS / 3_600 : null,
      daylight_hours: tomorrowRow?.daylightDurationS != null ? tomorrowRow.daylightDurationS / 3_600 : null,
      sunrise: tomorrowRow?.sunrise ?? null,
      sunset: tomorrowRow?.sunset ?? null,
      ghi_kwh_m2: tomorrowRow?.ghiKwhM2 ?? null,
      predicted_kwh: tomorrowPredictedKwhNumber !== null ? formatKwh(tomorrowPredictedKwhNumber) : null,
    },
    daily_forecast: dailyForecast,
    hourly_tomorrow: hourlyTomorrow,
    hourly_by_date: hourlyByDate,
    backtest,
    seasonal,
  };
}
