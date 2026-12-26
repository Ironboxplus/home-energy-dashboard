import { describe, expect, it } from "vitest";
import process from "node:process";
import { readFileSync } from "node:fs";
import { loadEntityMap } from "@/server/config/entity-map";

process.loadEnvFile(".env.local");

describe("captured HA fixture privacy", () => {
  it("contains only deterministic aliases and none of the real local entity-map values", () => {
    if (!process.env.DASHBOARD_ENTITY_MAP_PATH) {
      throw new Error("Fixture privacy verification requires the ignored DASHBOARD_ENTITY_MAP_PATH.");
    }
    const realMap = loadEntityMap(process.env.DASHBOARD_ENTITY_MAP_PATH);
    const fixtureText = readFileSync("tests/fixtures/ha-live-capture.json", "utf8");

    expect(fixtureText).toContain("sensor.redacted_grid_daily");
    expect(fixtureText).toContain("sensor.redacted_xiaomi_energy");
    expect(fixtureText).not.toMatch(/sensor\.99_/);
    for (const entityId of Object.values(realMap.entities)) {
      expect(fixtureText.includes(entityId)).toBe(false);
    }
  });
});
