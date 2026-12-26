import { describe, expect, it } from "vitest";
import process from "node:process";
import { loadEntityMap } from "@/server/config/entity-map";
import { getServerEnvironment, readHomeAssistantToken } from "@/server/env";
import { HomeAssistantClient } from "@/server/home-assistant/client";
import { HomeAssistantRecorderClient } from "@/server/home-assistant/recorder-statistics-client";
import { parseXiaomiDailyStatistics, parseXiaomiEnergyState } from "@/server/home-assistant/xiaomi-energy-adapter";

process.loadEnvFile(".env.local");

describe("live standard Home Assistant Xiaomi energy statistics", () => {
  it("reads Miot energy only through standard entities and Recorder WebSocket statistics", async () => {
    if (!process.env.HA_TOKEN_FILE || !process.env.HA_BASE_URL || !process.env.DASHBOARD_ENTITY_MAP_PATH) {
      throw new Error("Live Xiaomi energy coverage requires HA_BASE_URL, DASHBOARD_ENTITY_MAP_PATH and the approved HA_TOKEN_FILE.");
    }
    const environment = getServerEnvironment();
    const token = readHomeAssistantToken(environment);
    const map = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
    const stateClient = new HomeAssistantClient(environment.HA_BASE_URL!, token, environment.HA_TIMEOUT_MS);
    const recorderClient = new HomeAssistantRecorderClient(environment.HA_BASE_URL!, token, environment.HA_TIMEOUT_MS);
    const [todayState, monthState, statistics] = await Promise.all([
      stateClient.getState(map.entities.solar_energy_today),
      stateClient.getState(map.entities.solar_energy_month),
      recorderClient.getDailyEnergyChanges(map.entities.solar_energy_today, new Date(Date.now() - 32 * 86_400_000)),
    ]);

    expect(parseXiaomiEnergyState(todayState).valueWh).toBeGreaterThan(0);
    expect(parseXiaomiEnergyState(monthState).valueWh).toBeGreaterThan(0);
    const rows = parseXiaomiDailyStatistics(statistics, map.entities.solar_energy_today);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => Number.isInteger(row.valueWh) && row.valueWh >= 0)).toBe(true);
  }, 30_000);
});
