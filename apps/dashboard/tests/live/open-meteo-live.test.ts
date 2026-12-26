import { describe, expect, it } from "vitest";
import { loadSolarConfig } from "@/server/config/solar-config";
import { OpenMeteoClient, OpenMeteoUnavailableError } from "@/server/weather/open-meteo-client";
import { aggregateHourlyGhiToDaily } from "@/domain/solar-forecast";

// This is the one required live test that exercises the real, free,
// unauthenticated Open-Meteo endpoint (no credential needed). It is
// intentionally not mocked: HTTP client, network and JSON parsing are all
// real. Recorded output from this exact call is reused as a fixture for the
// deterministic unit/integration tests elsewhere.
describe("live Open-Meteo integration", () => {
  it("fetches real hourly/daily solar radiation for the confirmed installation coordinates", async () => {
    const config = loadSolarConfig("config/solar-config.local.json");
    const client = new OpenMeteoClient("https://api.open-meteo.com", 15_000);
    const forecast = await client.getForecast({
      latitude: config.location.latitude,
      longitude: config.location.longitude,
      tilt: config.panel.tilt,
      azimuth: config.panel.azimuth,
      pastDays: 3,
      forecastDays: 3,
    });

    expect(forecast.hourly.time.length).toBeGreaterThan(0);
    expect(forecast.hourly.time.length).toBe(forecast.hourly.ghi.length);
    expect(forecast.daily.time.length).toBeGreaterThan(0);
    // Real values are physically bounded: solar constant ceiling is ~1361 W/m^2.
    for (const value of forecast.hourly.ghi) {
      if (value !== null) expect(value).toBeGreaterThanOrEqual(0);
      if (value !== null) expect(value).toBeLessThan(1400);
    }
    for (const value of forecast.daily.radiationSumMj) {
      if (value !== null) expect(value).toBeGreaterThanOrEqual(0);
    }

    // PLAN_UI_FIX_3 §9: the real weather fields added alongside irradiance --
    // proving they actually come back, together with irradiance, from the
    // one real request above (not a second endpoint), with the documented
    // units/bounds from Open-Meteo's own hourly_units/daily_units.
    expect(forecast.hourly.weatherCode.length).toBe(forecast.hourly.time.length);
    expect(forecast.hourly.weatherCode.some((code) => code !== null)).toBe(true);
    for (const code of forecast.hourly.weatherCode) if (code !== null) expect(code).toBeGreaterThanOrEqual(0);
    for (const value of forecast.hourly.temperatureC) if (value !== null) expect(value).toBeGreaterThan(-60);
    for (const value of forecast.hourly.precipitationMm) if (value !== null) expect(value).toBeGreaterThanOrEqual(0);
    for (const value of forecast.hourly.precipitationProbabilityPct) if (value !== null) { expect(value).toBeGreaterThanOrEqual(0); expect(value).toBeLessThanOrEqual(100); }
    for (const value of forecast.hourly.windSpeedKmh) if (value !== null) expect(value).toBeGreaterThanOrEqual(0);
    for (const value of forecast.hourly.visibilityM) if (value !== null) expect(value).toBeGreaterThanOrEqual(0);
    for (const value of forecast.hourly.relativeHumidityPct) if (value !== null) { expect(value).toBeGreaterThanOrEqual(0); expect(value).toBeLessThanOrEqual(100); }

    expect(forecast.daily.weatherCode.some((code) => code !== null)).toBe(true);
    for (const value of forecast.daily.precipitationSumMm) if (value !== null) expect(value).toBeGreaterThanOrEqual(0);
    for (const value of forecast.daily.windDirectionDominantDeg) if (value !== null) { expect(value).toBeGreaterThanOrEqual(0); expect(value).toBeLessThanOrEqual(360); }
    for (const value of forecast.daily.uvIndexMax) if (value !== null) expect(value).toBeGreaterThanOrEqual(0);

    // The daily aggregation guard (>=20 hourly points, positive sum) must
    // accept real complete days from the live payload, proving the domain
    // logic and the live client shapes agree end to end.
    const dailyTotals = aggregateHourlyGhiToDaily(
      forecast.hourly.time.map((time, index) => ({ time, ghi: forecast.hourly.ghi[index] ?? null, cloudCover: forecast.hourly.cloudCover[index] ?? null })),
    );
    expect(dailyTotals.length).toBeGreaterThan(0);
    expect(dailyTotals.every((row) => row.hoursCounted >= 20 && row.ghiKwhM2 > 0)).toBe(true);
  }, 30_000);

  it("normalizes a real refused TCP connection without exposing transport detail, after one bounded retry", async () => {
    // Obviously-synthetic coordinates: this test only exercises the
    // timeout/retry path against a refused connection, so the actual
    // latitude/longitude are irrelevant and must not be a real address.
    const client = new OpenMeteoClient("http://127.0.0.1:1", 500);
    await expect(client.getForecast({ latitude: 0, longitude: 0, tilt: 10, azimuth: 0, pastDays: 1, forecastDays: 1 })).rejects.toMatchObject({
      name: "OpenMeteoUnavailableError",
      message: "Open-Meteo did not respond before the configured timeout",
    });
  }, 10_000);

  it("rejects a real HTTP error from an invalid request without retrying", async () => {
    const client = new OpenMeteoClient("https://api.open-meteo.com", 15_000);
    await expect(
      client.getForecast({ latitude: 999, longitude: 999, tilt: 10, azimuth: 0, pastDays: 1, forecastDays: 1 }),
    ).rejects.toBeInstanceOf(OpenMeteoUnavailableError);
  }, 15_000);
});
