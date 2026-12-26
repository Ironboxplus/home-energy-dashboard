import { describe, expect, it } from "vitest";
import {
  buildSolarForecastCard,
  buildSolarForecastDetail,
  generationDeltaPercent,
  radiationDeltaPercent,
  type ForecastDailyInput,
  type MeasuredDailyInput,
  type SolarForecastAssemblyInput,
} from "@/domain/presentation/solar-forecast-presentation";

const TODAY = "2026-09-10";
// Obviously-synthetic placeholder coordinates: these tests only check that
// `location` is passed through untouched, never a real household's address.
const LOCATION = { latitude: 0, longitude: 0, tilt: 10, azimuth: 0 };

function addDays(date: string, delta: number): string {
  const cursor = new Date(`${date}T00:00:00.000Z`);
  cursor.setUTCDate(cursor.getUTCDate() + delta);
  return cursor.toISOString().slice(0, 10);
}

// Builds a wide window of forecast daily rows (40 days back, 16 days ahead of
// `today`) spanning two calendar months, with a smoothly varying GHI so the
// seasonal model has real variance to fit against.
function buildForecastDaily(): ForecastDailyInput[] {
  const rows: ForecastDailyInput[] = [];
  for (let offset = -40; offset <= 16; offset += 1) {
    const date = addDays(TODAY, offset);
    // Oscillate so the 16-day forecast window actually spans low/mid/high
    // radiation days, exercising the relative-band colouring; stays positive.
    const ghiKwhM2 = Math.max(0.5, 3 + 2.4 * Math.sin(offset * 0.85));
    rows.push({
      date,
      ghiKwhM2,
      cloudCoverAvg: 15,
      radiationSumMj: ghiKwhM2 * 3.6,
      sunshineDurationS: 8 * 3_600,
      daylightDurationS: 12 * 3_600,
      sunrise: `${date}T05:50`,
      sunset: `${date}T18:40`,
      // PLAN_UI_FIX_3 §9: real weather fields, exercised by the daily-bar
      // pass-through tests further below. Deterministic but varying so a
      // test can distinguish "the real per-day value" from "an accidental
      // constant".
      weatherCode: offset % 7,
      temperatureMaxC: 26 + (offset % 5),
      temperatureMinC: 18 + (offset % 3),
      precipitationSumMm: offset % 4 === 0 ? 2.4 : 0,
      precipitationProbabilityMaxPct: offset % 4 === 0 ? 60 : 5,
      windSpeedMaxKmh: 12 + (offset % 6),
      windGustsMaxKmh: 20 + (offset % 6),
      windDirectionDominantDeg: (offset * 15) % 360,
      uvIndexMax: 3 + (offset % 4),
    });
  }
  return rows;
}

function buildMeasuredDaily(count: number): MeasuredDailyInput[] {
  const forecast = new Map(buildForecastDaily().map((row) => [row.date, row]));
  const rows: MeasuredDailyInput[] = [];
  for (let back = count; back >= 1; back -= 1) {
    const date = addDays(TODAY, -back);
    const ghiKwhM2 = forecast.get(date)!.ghiKwhM2!;
    // A clean proportional relationship (measuredKwh = 5 * ghiKwhM2) so the
    // recovered regression slope/R^2 are exactly predictable in assertions.
    rows.push({ date, valueWh: Math.round(5 * ghiKwhM2 * 1_000), quality: "ok", sourceEntityId: "sensor.example_xiaomi_miot_energy_today" });
  }
  return rows;
}

function baseInput(sampleCount: number): SolarForecastAssemblyInput {
  return {
    today: TODAY,
    generatedAt: `${TODAY}T09:00:00.000Z`,
    forecastDaily: buildForecastDaily(),
    hourlyTomorrow: [],
    hourlyByDate: [],
    measuredDaily: buildMeasuredDaily(sampleCount),
    freshness: { status: "ok", fetchedAt: `${TODAY}T06:00:00.000Z` },
    location: LOCATION,
  };
}

describe("solar forecast degradation ladder at the documented sample-count boundaries", () => {
  it("stays in conditions-only mode with 0 completed samples and never fabricates a kWh figure", () => {
    const input = baseInput(0);
    const card = buildSolarForecastCard(input);
    expect(card.mode).toBe("conditions");
    expect(card.sample_count).toBe(0);
    expect(card.days_until_measured_mode).toBe(7);
    expect(card.predicted_kwh).toBeNull();
    expect(card.delta_kwh).toBeNull();
    expect(card.three_day_outlook.every((day) => day.predicted_kwh === null)).toBe(true);
    // Conditions are still honestly reported even with zero calibration samples.
    expect(card.condition_label).not.toBe("");
    expect(card.sunshine_hours).toBe(8);

    const detail = buildSolarForecastDetail(input);
    expect(detail.mode).toBe("conditions");
    expect(detail.tomorrow.predicted_kwh).toBeNull();
    expect(detail.daily_forecast.every((day) => day.predicted_kwh === null)).toBe(true);
    expect(detail.backtest).toEqual([]);
    expect(detail.seasonal).toBeNull();
    expect(detail.calibration.r2).toBeNull();
  });

  it("stays in conditions-only mode at 6 completed samples (one below the threshold)", () => {
    const card = buildSolarForecastCard(baseInput(6));
    expect(card.mode).toBe("conditions");
    expect(card.sample_count).toBe(6);
    expect(card.days_until_measured_mode).toBe(1);
    expect(card.predicted_kwh).toBeNull();
  });

  it("upgrades to measured kWh mode at exactly 7 completed samples", () => {
    const input = baseInput(7);
    const card = buildSolarForecastCard(input);
    expect(card.mode).toBe("measured");
    expect(card.sample_count).toBe(7);
    expect(card.days_until_measured_mode).toBeNull();
    expect(card.predicted_kwh).not.toBeNull();
    expect(Number(card.predicted_kwh)).toBeGreaterThan(0);
    expect(card.delta_kwh).not.toBeNull();

    const detail = buildSolarForecastDetail(input);
    expect(detail.calibration.sample_count).toBe(7);
    // Measured values are rounded to integer Wh before storage, so the
    // recovered slope is close to but not bit-exactly 5.
    expect(detail.calibration.slope).toBeCloseTo(5, 3);
    expect(detail.calibration.r2).toBeCloseTo(1, 6);
    // Seasonal/annual estimate is still gated off below 30 samples.
    expect(detail.seasonal).toBeNull();
    expect(detail.backtest).toEqual([]);
  });

  it("does not extrapolate a whole year from thirty days in one season", () => {
    const input = baseInput(30);
    const card = buildSolarForecastCard(input);
    expect(card.mode).toBe("seasonal");
    expect(card.predicted_kwh).not.toBeNull();

    const detail = buildSolarForecastDetail(input);
    expect(detail.mode).toBe("seasonal");
    expect(detail.calibration.sample_count).toBe(30);
    expect(detail.seasonal).toBeNull();
  });
});

describe("solar forecast detail payload composition", () => {
  it("produces exactly 16 forecast bars starting today, coloured by a relative band, and a same-day-onward hourly curve pass-through", () => {
    const input = baseInput(10);
    input.hourlyTomorrow = [
      {
        time: `${addDays(TODAY, 1)}T00:00`, ghi: 0, dni: 0, gti: 0, directRadiation: 0, diffuseRadiation: 0, terrestrialRadiation: 0, cloudCover: 20,
        weatherCode: 3, temperatureC: 19, precipitationMm: 0, precipitationProbabilityPct: 5, windSpeedKmh: 8, windGustsKmh: 14, visibilityM: 20_000, relativeHumidityPct: 70,
      },
      {
        time: `${addDays(TODAY, 1)}T12:00`, ghi: 620, dni: 700, gti: 640, directRadiation: 500, diffuseRadiation: 120, terrestrialRadiation: 900, cloudCover: 10,
        weatherCode: 1, temperatureC: 27, precipitationMm: 0, precipitationProbabilityPct: 0, windSpeedKmh: 12, windGustsKmh: 18, visibilityM: 24_000, relativeHumidityPct: 45,
      },
    ];
    const detail = buildSolarForecastDetail(input);
    expect(detail.daily_forecast).toHaveLength(16);
    expect(detail.daily_forecast[0]!.date).toBe(TODAY);
    expect(detail.daily_forecast.at(-1)!.date).toBe(addDays(TODAY, 15));
    expect(new Set(detail.daily_forecast.map((row) => row.band))).toEqual(new Set(["low", "mid", "high"]));
    expect(detail.hourly_tomorrow).toHaveLength(2);
    expect(detail.hourly_tomorrow[1]!.ghi).toBe(620);
  });

  // PLAN_UI_FIX_5 §3: the mini sparkline's first point is today, not
  // tomorrow -- the card's headline (generation_delta_pct) is tomorrow
  // relative to today, so the sparkline needs today's own point in view.
  it("starts three_day_outlook at today, covering today/tomorrow/day-after", () => {
    const card = buildSolarForecastCard(baseInput(7));
    expect(card.three_day_outlook).toHaveLength(3);
    expect(card.three_day_outlook.map((day) => day.date)).toEqual([TODAY, addDays(TODAY, 1), addDays(TODAY, 2)]);
  });

  it("computes the radiation delta percentage and the day-over-day kWh delta consistently", () => {
    const input = baseInput(7);
    const card = buildSolarForecastCard(input);
    expect(card.radiation_delta_pct).not.toBeNull();
    // GHI increases roughly 0.03 kWh/m^2/day in the fixture, over ~4kWh/m^2 base => small positive percentage.
    expect(card.radiation_delta_pct!).toBeGreaterThan(0);
    expect(Number(card.delta_kwh)).toBeGreaterThan(0);
  });

  it("keeps the tomorrow-vs-today delta null on both the card and the detail when today's forecast row is missing, rather than fabricating tomorrow compared to itself", () => {
    // daily_forecast is built by filtering forecastDaily for date >= today,
    // so if today's own row is absent, daily_forecast[0] silently becomes
    // tomorrow's row instead. A derivation that assumes daily_forecast[0] is
    // always today would then divide tomorrow's GHI by itself, get exactly
    // 0, and render "和今天差不多" -- a fabricated comparison of tomorrow
    // against itself, presented as a fact about today. Both surfaces must
    // agree there is no honest ratio to state.
    const input: SolarForecastAssemblyInput = { ...baseInput(7), forecastDaily: buildForecastDaily().filter((row) => row.date !== TODAY) };
    const card = buildSolarForecastCard(input);
    expect(card.radiation_delta_pct).toBeNull();

    const detail = buildSolarForecastDetail(input);
    expect(detail.radiation_delta_pct).toBeNull();
  });

  it("agrees with the card on a real tomorrow-vs-today percentage when today's forecast row is present", () => {
    const input = baseInput(7);
    const card = buildSolarForecastCard(input);
    const detail = buildSolarForecastDetail(input);
    expect(card.radiation_delta_pct).not.toBeNull();
    expect(detail.radiation_delta_pct).toBe(card.radiation_delta_pct);
  });

  it("marks freshness straight through from the input without inventing a status", () => {
    const input = baseInput(0);
    input.freshness = { status: "stale", fetchedAt: null };
    const card = buildSolarForecastCard(input);
    const detail = buildSolarForecastDetail(input);
    expect(card.freshness_status).toBe("stale");
    expect(detail.freshness).toEqual({ status: "stale", fetched_at: null });
  });
});

// PLAN_UI_FIX_3 §9: real weather, not just irradiance -- pass-through checks
// for the 16-day bars and the per-day hourly breakdown the day-weather
// dialog reads.
describe("solar forecast detail weather pass-through (PLAN_UI_FIX_3 §9)", () => {
  it("carries each daily bar's real weather fields straight through, keyed to the same day as its irradiance", () => {
    const detail = buildSolarForecastDetail(baseInput(10));
    const todayBar = detail.daily_forecast[0]!;
    // buildForecastDaily sets weatherCode: offset % 7 and TODAY is offset 0.
    expect(todayBar.weather_code).toBe(0);
    expect(todayBar.temperature_max_c).not.toBeNull();
    expect(todayBar.temperature_min_c).not.toBeNull();
    expect(todayBar.wind_speed_max_kmh).not.toBeNull();
    expect(todayBar.wind_direction_dominant_deg).not.toBeNull();
    expect(todayBar.uv_index_max).not.toBeNull();
    expect(todayBar.sunrise).toBe(`${TODAY}T05:50`);
    expect(todayBar.sunset).toBe(`${TODAY}T18:40`);
  });

  it("scopes hourly_by_date to the same today..+15 window as daily_forecast, dropping a group for a day outside it", () => {
    const input = baseInput(10);
    const outOfWindowDate = addDays(TODAY, 40);
    input.hourlyByDate = [
      { date: TODAY, hours: [{ time: `${TODAY}T08:00`, ghi: 100, dni: 120, gti: 110, directRadiation: 80, diffuseRadiation: 20, terrestrialRadiation: 300, cloudCover: 30, weatherCode: 61, temperatureC: 22, precipitationMm: 1.2, precipitationProbabilityPct: 70, windSpeedKmh: 10, windGustsKmh: 18, visibilityM: 8_000, relativeHumidityPct: 80 }] },
      { date: outOfWindowDate, hours: [{ time: `${outOfWindowDate}T08:00`, ghi: 50, dni: 60, gti: 55, directRadiation: 40, diffuseRadiation: 10, terrestrialRadiation: 200, cloudCover: 50, weatherCode: 0, temperatureC: 20, precipitationMm: 0, precipitationProbabilityPct: 0, windSpeedKmh: 5, windGustsKmh: 9, visibilityM: 15_000, relativeHumidityPct: 60 }] },
    ];
    const detail = buildSolarForecastDetail(input);
    expect(detail.hourly_by_date.map((group) => group.date)).toEqual([TODAY]);
    const todayGroup = detail.hourly_by_date[0]!;
    expect(todayGroup.hours).toHaveLength(1);
    expect(todayGroup.hours[0]).toMatchObject({ weather_code: 61, precipitation_mm: 1.2, precipitation_probability_pct: 70 });
  });

  it("returns an empty hourly_by_date array when the input carries none, never fabricating a group", () => {
    const detail = buildSolarForecastDetail(baseInput(0));
    expect(detail.hourly_by_date).toEqual([]);
  });
});

// PLAN_UI_FIX_3 §10 -- the real bug the household caught: "明天是10.4，今天是
// 9.3 这叫明天比今天多25%？". radiation_delta_pct (irradiance ratio) is
// arithmetically correct but is not the ratio of the two 度 figures printed
// beside it once the regression has a non-zero intercept.
describe("generation_delta_pct vs radiation_delta_pct (PLAN_UI_FIX_3 §10)", () => {
  const BUG_TODAY = "2026-09-02";
  const TODAY_GHI = 4.646;
  const TOMORROW_GHI = 5.793;
  // Chosen so predictKwh(TODAY_GHI) ≈ 9.3 and predictKwh(TOMORROW_GHI) ≈
  // 10.4 -- the exact figures from the household's own report.
  const SLOPE = 0.959;
  const INTERCEPT = 4.845;

  function weatherlessDailyRow(date: string, ghiKwhM2: number): ForecastDailyInput {
    return {
      date, ghiKwhM2, cloudCoverAvg: 20, radiationSumMj: ghiKwhM2 * 3.6, sunshineDurationS: 7 * 3_600, daylightDurationS: 12 * 3_600,
      sunrise: `${date}T06:00`, sunset: `${date}T18:00`,
      weatherCode: null, temperatureMaxC: null, temperatureMinC: null, precipitationSumMm: null, precipitationProbabilityMaxPct: null,
      windSpeedMaxKmh: null, windGustsMaxKmh: null, windDirectionDominantDeg: null, uvIndexMax: null,
    };
  }

  function buildBugInput(sampleCount: number): SolarForecastAssemblyInput {
    const forecastDaily: ForecastDailyInput[] = [];
    const measuredDaily: MeasuredDailyInput[] = [];
    for (let back = sampleCount; back >= 1; back -= 1) {
      const date = addDays(BUG_TODAY, -back);
      const ghiKwhM2 = Math.max(0.5, 4 + 2 * Math.sin(back * 0.7));
      forecastDaily.push(weatherlessDailyRow(date, ghiKwhM2));
      measuredDaily.push({ date, valueWh: Math.round((SLOPE * ghiKwhM2 + INTERCEPT) * 1_000), quality: "ok", sourceEntityId: "sensor.example_xiaomi_miot_energy_today" });
    }
    forecastDaily.push(weatherlessDailyRow(BUG_TODAY, TODAY_GHI));
    forecastDaily.push(weatherlessDailyRow(addDays(BUG_TODAY, 1), TOMORROW_GHI));
    return {
      today: BUG_TODAY,
      generatedAt: `${BUG_TODAY}T09:00:00.000Z`,
      forecastDaily,
      hourlyTomorrow: [],
      hourlyByDate: [],
      measuredDaily,
      freshness: { status: "ok", fetchedAt: `${BUG_TODAY}T06:00:00.000Z` },
      location: LOCATION,
    };
  }

  it("shows a measured-tier generation delta near +11.8%, not radiation's +24.69%, and stays self-consistent with the two displayed 度 figures", () => {
    const input = buildBugInput(7);
    const card = buildSolarForecastCard(input);
    expect(card.mode).toBe("measured");

    expect(card.radiation_delta_pct).not.toBeNull();
    expect(card.radiation_delta_pct!).toBeCloseTo(24.69, 1);

    expect(card.generation_delta_pct).not.toBeNull();
    expect(card.generation_delta_pct!).toBeCloseTo(11.8, 1);
    // The household's own real figures from the bug report.
    expect(card.today_predicted_kwh).toBe("9.3");
    expect(card.predicted_kwh).toBe("10.4");

    // Self-consistency: the headline percentage must equal what a reader can
    // hand-verify from the two 度 figures printed beside it -- the property
    // whose absence let the original bug reach production.
    const handComputedPct = ((Number(card.predicted_kwh) - Number(card.today_predicted_kwh)) / Number(card.today_predicted_kwh)) * 100;
    expect(card.generation_delta_pct!).toBeCloseTo(handComputedPct, 1);

    const detail = buildSolarForecastDetail(input);
    expect(detail.generation_delta_pct).toBe(card.generation_delta_pct);
    expect(detail.today_predicted_kwh).toBe(card.today_predicted_kwh);
    expect(detail.tomorrow.predicted_kwh).toBe(card.predicted_kwh);
  });

  it("has no generation_delta_pct or today_predicted_kwh in conditions mode, while radiation_delta_pct stays populated", () => {
    const input = buildBugInput(0);
    const card = buildSolarForecastCard(input);
    expect(card.mode).toBe("conditions");
    expect(card.generation_delta_pct).toBeNull();
    expect(card.today_predicted_kwh).toBeNull();
    expect(card.predicted_kwh).toBeNull();
    expect(card.radiation_delta_pct).not.toBeNull();
    expect(card.radiation_delta_pct!).toBeCloseTo(24.69, 1);
  });
});

describe("generationDeltaPercent / radiationDeltaPercent null guards", () => {
  it("generationDeltaPercent is null when today is missing, zero, negative, or tomorrow is missing", () => {
    expect(generationDeltaPercent(null, 10)).toBeNull();
    expect(generationDeltaPercent(0, 10)).toBeNull();
    expect(generationDeltaPercent(-1, 10)).toBeNull();
    expect(generationDeltaPercent(9, null)).toBeNull();
  });

  it("generationDeltaPercent and radiationDeltaPercent agree only when the regression has zero intercept (a proportional relationship)", () => {
    // slope-only relationship (measuredKwh = 5 * ghi, no intercept): the two
    // ratios must be identical because y is directly proportional to x.
    expect(generationDeltaPercent(5 * 4.646, 5 * 5.793)).toBeCloseTo(radiationDeltaPercent(4.646, 5.793)!, 9);
  });
});
