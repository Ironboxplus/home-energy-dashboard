import { afterEach, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { HomeAssistantClient } from "@/server/home-assistant/client";

// The State Grid integration polls the utility's cloud on its own schedule
// (hass-state-grid: DEFAULT_UPDATE_INTERVAL_HOURS = 12, clamped to a 6h floor
// by its coordinator). This dashboard must never influence that cadence: it is
// a pure reader of state Home Assistant has already collected, so pressing the
// manual refresh button re-reads HA's cache and costs the utility nothing.
//
// That guarantee is not enforced by any type — it holds only because no code
// path issues a write. A single `homeassistant.update_entity` service call
// added for "a more real refresh" would silently convert every refresh press,
// and every 15-minute reconcile, into an upstream poll against an account that
// can be rate-limited or locked. These tests exist so that change fails here
// instead of at the utility.

const HA_STATE_RESPONSE = {
  entity_id: "sensor.example_grid_daily",
  state: "12.3",
  attributes: { daily_history: [] },
  last_updated: "2026-09-01T03:00:00.000Z",
};

const HA_HISTORY_RESPONSE = [[{
  entity_id: "sensor.example_grid_daily",
  state: "12.3",
  attributes: { daily_history: [] },
  last_updated: "2026-09-01T03:00:00.000Z",
}]];

let upstream: Server | null = null;

afterEach(async () => {
  if (upstream) {
    await new Promise<void>((closed) => upstream!.close(() => closed()));
    upstream = null;
  }
});

describe("Home Assistant access is read-only", () => {
  it("issues only GET requests, and never to the service-call endpoint", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    // A real local HTTP server standing in for Home Assistant, same
    // discipline as camera-signal-route.test.ts: what is under test is
    // precisely which real HTTP requests HomeAssistantClient issues, which a
    // stubbed fetch cannot prove.
    upstream = createServer((incoming, response) => {
      const url = incoming.url ?? "";
      calls.push({ url, method: (incoming.method ?? "GET").toUpperCase() });
      const body = url.includes("/api/history/") ? HA_HISTORY_RESPONSE : HA_STATE_RESPONSE;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    });
    await new Promise<void>((ready) => upstream!.listen(0, "127.0.0.1", ready));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const client = new HomeAssistantClient(baseUrl, "test-token", 5_000);
    await client.getState("sensor.example_grid_daily");
    await client.getHistory("sensor.example_grid_daily", new Date("2026-08-25T00:00:00.000Z"));

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      // /api/services/<domain>/<service> is the only REST route that can make
      // HA act rather than report — including homeassistant.update_entity,
      // which forces an integration to poll its upstream immediately.
      expect(call.url).not.toContain("/api/services/");
    }
  });

  it("has no source path anywhere that calls a Home Assistant service", () => {
    const offenders: string[] = [];
    for (const directory of ["src/server", "src/app/api"]) {
      for (const entry of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
        if (!entry.endsWith(".ts") && !entry.endsWith(".tsx")) continue;
        const path = `${directory}/${entry}`.replaceAll("\\", "/");
        const source = readFileSync(path, "utf8");
        // Both spellings of "make HA do something": the REST service endpoint,
        // and the websocket call_service message the js-websocket client sends.
        if (source.includes("/api/services/") || /["']call_service["']/.test(source) || source.includes("update_entity")) {
          offenders.push(path);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
