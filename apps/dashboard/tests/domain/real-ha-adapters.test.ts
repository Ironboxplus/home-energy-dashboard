import capture from "../fixtures/ha-live-capture.json";
import { describe, expect, it } from "vitest";
import {
  parseGridDailyState,
  parseGridMonthlyState,
} from "@/server/home-assistant/state-grid-adapter";
import {
  parseXiaomiDailyStatistics,
  parseXiaomiEnergyState,
  parseXiaomiPowerState,
} from "@/server/home-assistant/xiaomi-energy-adapter";

describe("the redacted 2026-08-30 live HA capture", () => {
  it("normalizes the state_grid daily history into integer Wh without inventing dates", () => {
    const rows = parseGridDailyState(capture.states.grid_daily);

    expect(rows).toHaveLength(capture.states.grid_daily.attributes.daily_history.filter((row) => row.usage !== null).length);
    expect(rows.at(-1)).toMatchObject({ date: "2026-08-31", valueWh: 0 });
  });

  it("preserves the seven settled monthly usage and charge values as integer storage values", () => {
    const rows = parseGridMonthlyState(capture.states.grid_month_usage);

    expect(rows).toHaveLength(7);
    expect(rows.at(-1)).toMatchObject({ month: "2026-07", usageWh: 39_000, chargeCents: 2_028 });
  });

  it("treats standard Miot Today/Month as energy and the official entity as instantaneous W", () => {
    expect(parseXiaomiEnergyState(capture.states.solar_energy_today)).toMatchObject({
      valueWh: Number(capture.states.solar_energy_today.state) * 1_000,
    });
    expect(parseXiaomiEnergyState(capture.states.solar_energy_month)).toMatchObject({
      valueWh: Number(capture.states.solar_energy_month.state) * 1_000,
    });
    expect(parseXiaomiPowerState(capture.states.solar_power_now)).toMatchObject({
      valueW: Number(capture.states.solar_power_now.state),
    });
  });

  it("normalizes the real Recorder daily change without a Xiaomi Miot private attribute", () => {
    const rows = parseXiaomiDailyStatistics(capture.solar_energy_statistics, capture.states.solar_energy_today.entity_id);
    expect(rows).toHaveLength(capture.solar_energy_statistics.length);
    expect(rows[0]).toMatchObject({ date: "2026-09-01", valueWh: 2_000, sourceEntityId: capture.states.solar_energy_today.entity_id });
  });

  it("rejects real captured entities when they are mapped to the wrong adapter", () => {
    expect(() => parseGridDailyState(capture.states.solar_power_now)).toThrow(/must be kWh/);
    expect(() => parseGridMonthlyState(capture.states.solar_power_now)).toThrow(/must be kWh/);
    expect(() => parseXiaomiEnergyState(capture.states.solar_power_now)).toThrow(/native kWh energy/);
    expect(() => parseXiaomiPowerState(capture.states.solar_energy_today)).toThrow(/native W power/);
  });

  it("keeps optional state_grid histories empty when a different real state_grid payload has no such history", () => {
    expect(parseGridDailyState(capture.states.grid_month_usage)).toEqual([]);
    expect(parseGridMonthlyState(capture.states.grid_daily)).toEqual([]);
  });

});
