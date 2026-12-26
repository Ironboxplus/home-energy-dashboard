import { describe, expect, it } from "vitest";
import process from "node:process";
import { loadEntityMap } from "@/server/config/entity-map";
import { getServerEnvironment, readHomeAssistantToken } from "@/server/env";
import { HomeAssistantClient } from "@/server/home-assistant/client";
import { parseGridDailyState } from "@/server/home-assistant/state-grid-adapter";
import { parseXiaomiEnergyState, parseXiaomiPowerState } from "@/server/home-assistant/xiaomi-energy-adapter";

process.loadEnvFile(".env.local");

describe("live Home Assistant integration", () => {
  it("keeps a currently empty state-grid history separate from valid Xiaomi current values", async () => {
    if (!process.env.HA_TOKEN_FILE || !process.env.HA_BASE_URL || !process.env.DASHBOARD_ENTITY_MAP_PATH) {
      throw new Error("Live HA tests require HA_BASE_URL, HA_TOKEN_FILE and DASHBOARD_ENTITY_MAP_PATH. Set HA_TOKEN_FILE to the approved read-only secret file; never place the token in an environment value or repository file.");
    }
    const environment = getServerEnvironment();
    const map = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
    const client = new HomeAssistantClient(environment.HA_BASE_URL!, readHomeAssistantToken(environment), environment.HA_TIMEOUT_MS);
    const [gridDaily, solarToday, solarMonth, solarPower] = await Promise.all([
      client.getState(map.entities.grid_daily),
      client.getState(map.entities.solar_energy_today),
      client.getState(map.entities.solar_energy_month),
      client.getState(map.entities.solar_power_now),
    ]);
    const daily = parseGridDailyState(gridDaily);
    // State-grid is a delayed low-frequency source. Its current payload may
    // honestly have no completed daily rows; this is not a transport failure.
    expect(Array.isArray(daily)).toBe(true);
    expect(daily.every((row) => Number.isInteger(row.valueWh) && row.valueWh >= 0)).toBe(true);
    expect(parseXiaomiEnergyState(solarToday).valueWh).toBeGreaterThanOrEqual(0);
    expect(parseXiaomiEnergyState(solarMonth).valueWh).toBeGreaterThanOrEqual(0);
    expect(parseXiaomiPowerState(solarPower).valueW).toBeGreaterThanOrEqual(0);
  });
});
