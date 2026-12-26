import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import haCapture from "../fixtures/ha-live-capture.json";
import { getObservabilityRepository, shutdownObservabilityRepository } from "@/server/observability";
import { refreshEnergyData } from "@/server/services/refresh-energy-data";

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };
let upstream: Server | null = null;

afterEach(async () => {
  if (upstream) {
    await new Promise<void>((closed) => upstream!.close(() => closed()));
    upstream = null;
  }
  shutdownObservabilityRepository();
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

// A minimal entity map naming only the entities a real refresh actually
// requests, reusing the same (redacted, already-validated-elsewhere) entity
// ids as tests/fixtures/ha-live-capture.json so its real captured state
// bodies can be served back verbatim below. grid_balance / grid_energy_year /
// grid_charge_year / inverter_temperature (entity-map.ts's four optional
// entities) are deliberately omitted: each then reports as
// OptionalEntityNotConfigured, a non-degrading metric outcome, so this
// refresh's state_grid result is determined entirely by the three real grid
// entities the fixture actually captured.
async function writeEntityMap(directory: string): Promise<string> {
  const path = join(directory, "entity-map.json");
  const ids = haCapture.provenance.entity_ids;
  const map = {
    subject_id: "refresh-recovery-test",
    entities: {
      grid_daily: ids.grid_daily,
      grid_month_usage: ids.grid_month_usage,
      grid_month_charge: ids.grid_month_charge,
      grid_current_month: ids.grid_current_month,
      solar_energy_today: ids.solar_energy_today,
      solar_energy_month: ids.solar_energy_month,
      solar_power_watchdog: ids.solar_power_watchdog,
      solar_power_now: ids.solar_power_now,
    },
  };
  await writeFile(path, JSON.stringify(map));
  return path;
}

/**
 * A real local HTTP server standing in for Home Assistant's REST API, same
 * discipline as home-assistant-read-only.test.ts's own conversion -- serves
 * back the real captured (redacted) state bodies keyed by entity id. Nothing
 * about EnergyRepository, ObservabilityRepository, or refresh-energy-data.ts
 * itself is faked.
 *
 * HomeAssistantRecorderClient (the websocket half of this same HA_BASE_URL)
 * is genuinely exercised too, and genuinely tries to reach this same server:
 * a plain node:http server with no 'upgrade' listener terminates a websocket
 * handshake immediately (Node's own documented default for the 'upgrade'
 * event), so it fails fast rather than exhausting its 15s deadline -- the
 * same "real, fast failure" property the old refused-port-1 trick had, just
 * as a real close instead of a real ECONNREFUSED. Its failure only ever
 * degrades the xiaomi_home/solar_energy_daily outcome, which this test does
 * not assert on.
 */
async function startFakeHomeAssistant(): Promise<string> {
  const statesById = new Map(Object.values(haCapture.states).map((state) => [state.entity_id, state]));
  upstream = createServer((incoming, response) => {
    const url = new URL(incoming.url ?? "", "http://127.0.0.1");
    const match = /\/api\/states\/(.+)$/.exec(url.pathname);
    const entityId = match ? decodeURIComponent(match[1]!) : null;
    const state = entityId ? statesById.get(entityId) : undefined;
    if (!state) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end("not found");
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(state));
  });
  await new Promise<void>((ready) => upstream!.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
}

async function realTemporaryStorage(prefix: string, haBaseUrl: string): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  process.env.DASHBOARD_DB_PATH = join(directory, "energy.db");
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_OBSERVABILITY_DB_PATH = join(directory, "observability.db");
  process.env.DASHBOARD_ENTITY_MAP_PATH = await writeEntityMap(directory);
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3198";
  process.env.HA_BASE_URL = haBaseUrl;
  process.env.HA_TOKEN = "refresh-recovery-test-token";
}

describe("§12.8: a source that fails and then genuinely succeeds must read as recovered", () => {
  // MEASURED against the real local server (team lead, §12.8): state_grid
  // failed once, then a later real refresh genuinely succeeded for it, and
  // the summary kept reporting the old failure forever -- because
  // refresh_sources reads the *latest* refresh-component event per source,
  // and (before this fix) that event was only ever written on failure. This
  // must be RED against the pre-fix code: a real, later, genuinely
  // successful refresh writes nothing for state_grid, so the seeded failure
  // below stays the latest -- and permanently unclearable -- event.
  it("state_grid reads ok in refresh_sources after a real refresh succeeds, even though its latest stored event was degraded", async () => {
    const haBaseUrl = await startFakeHomeAssistant();
    await realTemporaryStorage("home-energy-refresh-recovery-", haBaseUrl);

    // Seed exactly what production already writes on a real failure -- the
    // same shape refresh-energy-data.ts has always produced -- dated well
    // before the real refresh below, but within ObservabilityRepository's own
    // 72-hour event-retention window (prune(), triggered by every recordEvent
    // call, including the real refresh's own xiaomi_home write below): a
    // fixed date months in the past would get pruned as a side effect of the
    // real refresh, which would fail this test for the wrong reason (the row
    // disappearing) instead of the real one (the row surviving unrecovered).
    const failedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    getObservabilityRepository().recordEvent({
      occurred_at: failedAt,
      component: "refresh",
      event: "refresh.partial",
      outcome: "degraded",
      safe_error_code: "upstream_unavailable",
      source: "state_grid",
      metric: "grid_energy_daily",
      failure_kind: "unavailable",
    });
    expect(getObservabilityRepository().summary().refresh_sources.find((entry) => entry.source === "state_grid")).toMatchObject({ status: "degraded" });

    // The real refresh pipeline, genuinely reading real (captured, redacted)
    // state_grid data through the real HomeAssistantClient -- only the HTTP
    // boundary is faked. This must actually succeed for state_grid, not
    // merely be asserted to: every state_grid metric outcome below must be
    // one of the statuses refresh-outcome.ts's DEGRADES_REFRESH marks false.
    const result = await refreshEnergyData();
    const stateGridOutcomes = result.metricOutcomes.filter((outcome) => outcome.source === "state_grid");
    expect(stateGridOutcomes.length).toBeGreaterThan(0);
    for (const outcome of stateGridOutcomes) {
      expect(["updated", "not_configured", "unknown_upstream"]).toContain(outcome.status);
    }

    const summary = getObservabilityRepository().summary();
    const stateGrid = summary.refresh_sources.find((entry) => entry.source === "state_grid");
    expect(stateGrid?.status).toBe("ok");
    expect(stateGrid && stateGrid.observed_at > failedAt).toBe(true);
  }, 20_000);
});
