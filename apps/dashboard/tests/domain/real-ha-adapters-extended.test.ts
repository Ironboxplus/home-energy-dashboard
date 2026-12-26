import { describe, expect, it } from "vitest";
import capture from "../fixtures/ha-live-capture.json";
import {
  parseGridBalanceState,
  parseGridCurrentMonthState,
  parseGridDailyState,
  parseGridTouDaily,
  parseGridYearlyChargeState,
  parseGridYearlyEnergyState,
} from "@/server/home-assistant/state-grid-adapter";
import { HomeAssistantUnknownStateError } from "@/server/home-assistant/client";
import { parseXiaomiEnergyState, parseXiaomiPowerState, parseXiaomiTemperatureState } from "@/server/home-assistant/xiaomi-energy-adapter";

// grid_balance / grid_energy_year / grid_charge_year were not part of the
// original 4-entity fixture capture. Their shapes below mirror the real
// production entities (see config/entity-map.example.json and
// PLAN_REFACTOR.MD 1.6 for the entity contract), but the balance and yearly
// figures are synthetic placeholders chosen only to exercise unit
// conversion and severity logic -- not the household's real account
// balance or annual electricity spend. Inverter plug temperature stays
// within the real device's documented normal operating range (49~55 C)
// since it is a plain measurement, not financial data.
const gridBalanceState = {
  entity_id: "sensor.redacted_grid_balance",
  state: "128.50",
  last_updated: "2026-09-01T06:46:55.000Z",
  attributes: {
    unit_of_measurement: "CNY",
    device_class: "monetary",
    account_type: "prepaid",
    history_owe: 0,
    penalty: 0,
    balance_date: "2026-09-01 14:46:55",
  },
};

const gridBalanceOwingState = {
  ...gridBalanceState,
  attributes: { ...gridBalanceState.attributes, history_owe: 15.5, penalty: 2 },
};

const gridEnergyYearState = {
  entity_id: "sensor.redacted_grid_energy_year",
  state: "600.0",
  last_updated: "2026-09-01T06:46:55.000Z",
  attributes: { unit_of_measurement: "kWh", device_class: "energy", state_class: "total_increasing", billing_year: 2026 },
};

const gridChargeYearState = {
  entity_id: "sensor.redacted_grid_charge_year",
  state: "312.00",
  last_updated: "2026-09-01T06:46:55.000Z",
  attributes: { unit_of_measurement: "CNY", device_class: "monetary", state_class: "total", billing_year: 2026 },
};

const gridCurrentMonthState = {
  entity_id: "sensor.redacted_grid_current_month",
  state: "128.4",
  last_updated: "2026-09-01T06:46:55.000Z",
  attributes: { unit_of_measurement: "kWh", device_class: "energy", state_class: "total_increasing" },
};

const inverterTemperatureState = {
  entity_id: "sensor.redacted_inverter_temperature",
  state: "51.2",
  last_updated: "2026-09-01T06:46:55.000Z",
  attributes: { unit_of_measurement: "°C", device_class: "temperature" },
};

const xiaomiPowerState = {
  entity_id: "sensor.redacted_solar_power_now",
  state: "1200",
  last_updated: "2026-09-01T06:46:55.000Z",
  attributes: { unit_of_measurement: "W", device_class: "power", state_class: "measurement" },
};

const xiaomiEnergyState = {
  entity_id: "sensor.redacted_solar_energy_today",
  state: "12.3",
  last_updated: "2026-09-01T06:46:55.000Z",
  attributes: { unit_of_measurement: "kWh", device_class: "energy", state_class: "total_increasing" },
};

describe("grid_balance / yearly / TOU / inverter temperature adapters", () => {
  it("parses a balance state with owe and penalty both zero", () => {
    const balance = parseGridBalanceState(gridBalanceState);
    expect(balance).toMatchObject({
      balanceCents: 12_850,
      historyOweCents: 0,
      penaltyCents: 0,
      balanceDate: "2026-09-01",
      accountType: "prepaid",
      sourceEntityId: "sensor.redacted_grid_balance",
    });
  });

  it("preserves a positive owe/penalty rather than clamping it away", () => {
    const balance = parseGridBalanceState(gridBalanceOwingState);
    expect(balance.historyOweCents).toBe(1_550);
    expect(balance.penaltyCents).toBe(200);
  });

  it("parses a yearly cumulative usage figure as integer Wh", () => {
    const yearly = parseGridYearlyEnergyState(gridEnergyYearState);
    expect(yearly).toMatchObject({ valueWh: 600_000, year: "2026", sourceEntityId: "sensor.redacted_grid_energy_year" });
  });

  it("parses a yearly cumulative charge figure as integer cents", () => {
    const yearly = parseGridYearlyChargeState(gridChargeYearState);
    expect(yearly).toMatchObject({ valueCents: 31_200, sourceEntityId: "sensor.redacted_grid_charge_year" });
  });

  it("rejects a yearly entity mapped to the wrong unit rather than silently coercing it", () => {
    expect(() => parseGridYearlyEnergyState(gridChargeYearState)).toThrow(/must be kWh/);
    expect(() => parseGridYearlyChargeState(gridEnergyYearState)).toThrow(/must be CNY/);
  });

  it("parses the real August daily_history valley/flat/peak/tip rows with an ok consistency status", () => {
    const rows = parseGridTouDaily(capture.states.grid_daily);
    const daily = parseGridDailyState(capture.states.grid_daily);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(daily.length);
    for (const row of rows) {
      expect(row.consistencyStatus).toBe("ok");
      expect(row.valleyWh + row.flatWh + row.peakWh + row.tipWh).toBeGreaterThanOrEqual(0);
    }
    const first = rows[0]!;
    expect(first).toMatchObject({ sourceEntityId: capture.states.grid_daily.entity_id });
  });

  it("excludes a day that has usage but a still-null TOU segment, rather than fabricating a zero split", () => {
    // In the current production capture every day with `usage` also has a
    // complete valley/flat/peak/tip split (verified: all 31 non-null-usage
    // August rows already carry non-null TOU). This synthetic single-day
    // state exercises the partial-reporting case the parser must still guard
    // against without inventing a fixture that does not exist in reality.
    const partialTouState = {
      entity_id: capture.states.grid_daily.entity_id,
      state: capture.states.grid_daily.state,
      last_updated: capture.states.grid_daily.last_updated,
      attributes: {
        ...capture.states.grid_daily.attributes,
        daily_history: [
          { day: "2026-08-01", usage: 3.04, charge: null, valley: 3.04, flat: 0, peak: 0, tip: 0 },
          { day: "2026-08-02", usage: 6.32, charge: null, valley: null, flat: null, peak: null, tip: null },
        ],
      },
    };
    const rows = parseGridTouDaily(partialTouState);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ date: "2026-08-01" });
  });

  it("parses the measured 49-55 C inverter plug temperature as tenths-of-degree integer", () => {
    const temperature = parseXiaomiTemperatureState(inverterTemperatureState);
    expect(temperature).toMatchObject({ valueCTenths: 512, sourceEntityId: "sensor.redacted_inverter_temperature" });
  });

  it("rejects a temperature entity that is not a native Celsius temperature sensor", () => {
    expect(() => parseXiaomiTemperatureState(gridEnergyYearState)).toThrow();
  });

  it("parses a normal current-month reading", () => {
    const current = parseGridCurrentMonthState(gridCurrentMonthState);
    expect(current).toMatchObject({ valueWh: 128_400, sourceEntityId: "sensor.redacted_grid_current_month" });
  });
});

// PLAN_UI_FIX_2 §6.1/§6.2: the real production root cause was
// grid_energy_month_current reporting Home Assistant's own "unknown"
// sentinel (unit still "kWh", so the unit gate let it through) and that
// sentinel then failing kilowattHoursToWh() as a generic Error, which the
// service layer could only see as "some Error was thrown" and so
// misclassified as `invalid` -- "upstream doesn't know" read as "bad data".
// These tests pin the fix directly at the adapter, the one layer that has
// both the raw state string and knows what a sentinel looks like.
describe("Home Assistant sentinel state ('unknown'/'unavailable'/'') is a distinct upstream fact, not a parse failure", () => {
  const sentinelStates = ["unknown", "unavailable", ""] as const;

  it.each(sentinelStates)("current-month state %j raises HomeAssistantUnknownStateError, not a generic Error", (sentinel) => {
    const state = { ...gridCurrentMonthState, state: sentinel };
    expect(() => parseGridCurrentMonthState(state)).toThrow(HomeAssistantUnknownStateError);
  });

  it.each(sentinelStates)("balance state %j raises HomeAssistantUnknownStateError", (sentinel) => {
    const state = { ...gridBalanceState, state: sentinel };
    expect(() => parseGridBalanceState(state)).toThrow(HomeAssistantUnknownStateError);
  });

  it.each(sentinelStates)("yearly energy state %j raises HomeAssistantUnknownStateError", (sentinel) => {
    const state = { ...gridEnergyYearState, state: sentinel };
    expect(() => parseGridYearlyEnergyState(state)).toThrow(HomeAssistantUnknownStateError);
  });

  it.each(sentinelStates)("yearly charge state %j raises HomeAssistantUnknownStateError", (sentinel) => {
    const state = { ...gridChargeYearState, state: sentinel };
    expect(() => parseGridYearlyChargeState(state)).toThrow(HomeAssistantUnknownStateError);
  });

  it("still throws a plain Error (not HomeAssistantUnknownStateError) for a wrong unit -- the sentinel check must not relax the unit gate", () => {
    // gridChargeYearState is CNY; feeding it to the kWh-typed parser exercises
    // the unit check, which runs before assertNotHaSentinelState and must
    // still reject on unit mismatch even though gridChargeYearState.state
    // ("312.00") is not itself a sentinel string.
    expect(() => parseGridCurrentMonthState(gridChargeYearState)).toThrow(/must be kWh/);
    try {
      parseGridCurrentMonthState(gridChargeYearState);
    } catch (error) {
      expect(error).not.toBeInstanceOf(HomeAssistantUnknownStateError);
    }
  });

  it("still throws a plain Error (not HomeAssistantUnknownStateError) for a genuinely malformed, non-sentinel number", () => {
    const state = { ...gridCurrentMonthState, state: "not-a-number" };
    expect(() => parseGridCurrentMonthState(state)).toThrow();
    try {
      parseGridCurrentMonthState(state);
    } catch (error) {
      expect(error).not.toBeInstanceOf(HomeAssistantUnknownStateError);
    }
  });

  // PLAN_UI_FIX_2 §6.4(b): a live sweep of the household's own Home Assistant
  // instance found 18 entities sitting in a sentinel state, and only 9 of
  // those still carried `unit_of_measurement` at all -- the other 9 lost it
  // entirely. Each adapter's strict schema requires that attribute, so if the
  // sentinel check runs *after* that schema (as it did before this fix), it
  // is unreachable for exactly the entities most likely to be genuinely
  // offline: the schema throws a generic ZodError first, and that error is
  // not a HomeAssistantUnknownStateError, so it is misclassified as
  // `invalid`. This is the RED-first case: it fails against the pre-fix
  // ordering (assertNotHaSentinelState after stateSchema.parse) and must
  // pass now that the sentinel check runs first, against the *raw* input.
  it("still raises HomeAssistantUnknownStateError when the sentinel entity has lost unit_of_measurement entirely", () => {
    const state = { entity_id: gridCurrentMonthState.entity_id, state: "unavailable", last_updated: gridCurrentMonthState.last_updated, attributes: { device_class: "energy" } };
    expect(() => parseGridCurrentMonthState(state)).toThrow(HomeAssistantUnknownStateError);
  });
});

// PLAN_UI_FIX_2 §6.4(a): the sentinel fix originally covered only the four
// state_grid raw-state parsers. An inverter smart plug going offline --
// overnight, or on any network blip -- is routine, and it takes
// solar_power_now/solar_energy_today/solar_energy_month/
// solar_power_watchdog/inverter_temperature to Home Assistant's own
// unavailable sentinel simultaneously; without this coverage all five would
// classify as `invalid` and attribute a false invalid_measurement alarm to
// 逆变器插座 -- the identical defect just fixed on the 国家电网 side.
describe("Xiaomi/inverter sentinel state is the same distinct upstream fact as the state_grid side", () => {
  const sentinelStates = ["unknown", "unavailable", ""] as const;

  it.each(sentinelStates)("power state %j raises HomeAssistantUnknownStateError, not a generic Error", (sentinel) => {
    const state = { ...xiaomiPowerState, state: sentinel };
    expect(() => parseXiaomiPowerState(state)).toThrow(HomeAssistantUnknownStateError);
  });

  it.each(sentinelStates)("energy state %j raises HomeAssistantUnknownStateError", (sentinel) => {
    const state = { ...xiaomiEnergyState, state: sentinel };
    expect(() => parseXiaomiEnergyState(state)).toThrow(HomeAssistantUnknownStateError);
  });

  it.each(sentinelStates)("temperature state %j raises HomeAssistantUnknownStateError", (sentinel) => {
    const state = { ...inverterTemperatureState, state: sentinel };
    expect(() => parseXiaomiTemperatureState(state)).toThrow(HomeAssistantUnknownStateError);
  });

  it("still raises HomeAssistantUnknownStateError when the Xiaomi sentinel entity has lost unit_of_measurement entirely", () => {
    const state = { entity_id: xiaomiPowerState.entity_id, state: "unavailable", last_updated: xiaomiPowerState.last_updated, attributes: { device_class: "power" } };
    expect(() => parseXiaomiPowerState(state)).toThrow(HomeAssistantUnknownStateError);
  });

  it("still throws a plain Error (not HomeAssistantUnknownStateError) for a real value on the wrong adapter -- the sentinel check must not relax device/unit validation", () => {
    // xiaomiPowerState is W/power; feeding it to the kWh/energy-typed parser
    // exercises the unit+device_class gate, which must still reject a real,
    // non-sentinel mismatched value exactly as before.
    expect(() => parseXiaomiEnergyState(xiaomiPowerState)).toThrow(/native kWh energy/);
    try {
      parseXiaomiEnergyState(xiaomiPowerState);
    } catch (error) {
      expect(error).not.toBeInstanceOf(HomeAssistantUnknownStateError);
    }
  });
});
