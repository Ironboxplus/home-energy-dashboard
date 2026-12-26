import { createHash } from "node:crypto";
import process from "node:process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadEntityMap } from "@/server/config/entity-map";
import { getServerEnvironment, readHomeAssistantToken } from "@/server/env";
import { HomeAssistantClient } from "@/server/home-assistant/client";
import { HomeAssistantRecorderClient } from "@/server/home-assistant/recorder-statistics-client";

process.loadEnvFile(".env.local");

type RawState = {
  entity_id: string;
  state: string;
  last_updated: string;
  attributes: Record<string, unknown>;
};

const fixtureEntityAliases = {
  grid_daily: "sensor.redacted_grid_daily",
  grid_month_usage: "sensor.redacted_grid_month_usage",
  grid_month_charge: "sensor.redacted_grid_month_charge",
  grid_current_month: "sensor.redacted_grid_current_month",
  solar_energy_today: "sensor.redacted_xiaomi_energy_today",
  solar_energy_month: "sensor.redacted_xiaomi_energy_month",
  solar_power_watchdog: "sensor.redacted_xiaomi_power_watchdog",
  solar_power_now: "sensor.redacted_xiaomi_power",
} as const;

function allowState(raw: RawState, entityAlias: string, attributeNames: string[]): Record<string, unknown> {
  return {
    entity_id: entityAlias,
    state: raw.state,
    last_updated: raw.last_updated,
    attributes: Object.fromEntries(attributeNames.filter((name) => name in raw.attributes).map((name) => [name, raw.attributes[name]])),
  };
}

async function main(): Promise<void> {
  const environment = getServerEnvironment();
  const map = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
  const token = readHomeAssistantToken(environment);
  const client = new HomeAssistantClient(environment.HA_BASE_URL!, token, environment.HA_TIMEOUT_MS);
  const recorderClient = new HomeAssistantRecorderClient(environment.HA_BASE_URL!, token, environment.HA_TIMEOUT_MS);
  const rawStates = await Promise.all(Object.entries(map.entities).flatMap(([name, entityId]) => entityId ? [client.getState(entityId).then((state) => [name, state] as const)] : []));
  const raw = Object.fromEntries(rawStates) as Record<string, RawState>;
  const solarStatisticsWindowDays = 35;
  const solarStatistics = await recorderClient.getDailyEnergyChanges(map.entities.solar_energy_today, new Date(Date.now() - solarStatisticsWindowDays * 86_400_000));
  const fixture = {
    provenance: {
      captured_at: new Date().toISOString(),
      source: "Home Assistant REST states plus Recorder WebSocket statistics authenticated with a server-only token file",
      source_sha256: createHash("sha256").update(JSON.stringify({ raw, solarStatistics })).digest("hex"),
      solar_statistics_available: solarStatistics.length > 0,
      solar_statistics_window_days: solarStatisticsWindowDays,
      entity_ids: fixtureEntityAliases,
      redaction: "Allowlist plus deterministic entity aliases only: no token, real entity id, account_suffix, address, friendly_name, account identifier, phone number, request header or raw unallowlisted attribute is persisted.",
    },
    states: {
      grid_daily: allowState(raw.grid_daily, fixtureEntityAliases.grid_daily, ["unit_of_measurement", "device_class", "state_class", "latest_date", "daily_history"]),
      grid_month_usage: allowState(raw.grid_month_usage, fixtureEntityAliases.grid_month_usage, ["unit_of_measurement", "device_class", "state_class", "latest_bill_month", "monthly_bill_history"]),
      grid_month_charge: allowState(raw.grid_month_charge, fixtureEntityAliases.grid_month_charge, ["unit_of_measurement", "device_class", "state_class", "latest_bill_month"]),
      grid_current_month: allowState(raw.grid_current_month, fixtureEntityAliases.grid_current_month, ["unit_of_measurement", "device_class", "state_class"]),
      solar_energy_today: allowState(raw.solar_energy_today, fixtureEntityAliases.solar_energy_today, ["unit_of_measurement", "device_class", "state_class"]),
      solar_energy_month: allowState(raw.solar_energy_month, fixtureEntityAliases.solar_energy_month, ["unit_of_measurement", "device_class", "state_class"]),
      solar_power_watchdog: allowState(raw.solar_power_watchdog, fixtureEntityAliases.solar_power_watchdog, ["unit_of_measurement", "device_class", "state_class"]),
      solar_power_now: allowState(raw.solar_power_now, fixtureEntityAliases.solar_power_now, ["unit_of_measurement", "device_class", "state_class"]),
    },
    solar_energy_statistics: solarStatistics.map(({ start, end, change }) => ({ start, end, change })),
  };
  await writeFile(resolve("tests/fixtures/ha-live-capture.json"), `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  process.stdout.write(`Wrote allowlist-redacted REST fixture for ${Object.keys(map.entities).length} entities.\n`);
}

void main();
