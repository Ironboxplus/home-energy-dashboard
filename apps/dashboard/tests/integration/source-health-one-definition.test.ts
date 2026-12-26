import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HassEntities } from "home-assistant-js-websocket";
import haCapture from "../fixtures/ha-live-capture.json";
import { SOURCE_METRICS, healthOutcomes, type SourceMetric } from "@/domain/source-health";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { EnergyRepository } from "@/server/db/repositories/energy-repository";
import { SourceRuntimeStatusRepository } from "@/server/db/repositories/source-runtime-status-repository";
import { StreamEventRepository } from "@/server/db/repositories/stream-event-repository";
import { EventBroker } from "@/server/events/event-broker";
import { loadEntityMap } from "@/server/config/entity-map";
import { RealtimeIngestionService } from "@/server/ingestion/realtime-ingestion";
import { getObservabilityRepository, shutdownObservabilityRepository } from "@/server/observability";
import { buildDashboardSnapshot } from "@/server/services/dashboard-snapshot";
import { refreshEnergyData } from "@/server/services/refresh-energy-data";

// "Which readings decide a source's health" is defined once
// (domain/source-health.ts) and used by the 15-minute refresh, the live
// stream and the dashboard freshness. These tests drive all three with the
// same Home Assistant states and require the same conclusion from each.
// Real SQLite, real services, a real local HTTP + WebSocket Home Assistant
// stand-in serving the captured (redacted) states; nothing is mocked.

const temporaryDirectories: string[] = [];
const originalEnvironment = { ...process.env };
let upstream: Server | null = null;
const sockets = new Set<Duplex>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  if (upstream) {
    await new Promise<void>((closed) => upstream!.close(() => closed()));
    upstream = null;
  }
  shutdownObservabilityRepository();
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

const ids = haCapture.provenance.entity_ids;
const capturedStates = new Map(Object.values(haCapture.states).map((state) => [state.entity_id, state as Record<string, unknown> & { entity_id: string; state: string }]));

type Overrides = Partial<Record<keyof typeof ids, string>>;

function statesWith(overrides: Overrides): Map<string, Record<string, unknown> & { entity_id: string; state: string }> {
  const states = new Map(capturedStates);
  for (const [key, value] of Object.entries(overrides)) {
    const id = ids[key as keyof typeof ids];
    states.set(id, { ...states.get(id)!, state: value });
  }
  return states;
}

// Minimal RFC 6455 server side: enough for home-assistant-js-websocket to
// authenticate and make one recorder/statistics_during_period request.
function frame(payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  const header = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([header, body]);
}

function readFrames(buffer: Buffer): { messages: string[]; rest: Buffer; closed: boolean } {
  const messages: string[] = [];
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const opcode = buffer[offset]! & 0x0f;
    const masked = (buffer[offset + 1]! & 0x80) !== 0;
    let length = buffer[offset + 1]! & 0x7f;
    let cursor = offset + 2;
    if (length === 126) { if (buffer.length < cursor + 2) break; length = buffer.readUInt16BE(cursor); cursor += 2; }
    else if (length === 127) { if (buffer.length < cursor + 8) break; length = Number(buffer.readBigUInt64BE(cursor)); cursor += 8; }
    const mask = masked ? buffer.subarray(cursor, cursor + 4) : null;
    if (masked) cursor += 4;
    if (buffer.length < cursor + length) break;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
    if (mask) for (let index = 0; index < payload.length; index += 1) payload[index] = payload[index]! ^ mask[index % 4]!;
    if (opcode === 8) return { messages, rest: Buffer.alloc(0), closed: true };
    if (opcode === 1) messages.push(payload.toString("utf8"));
    offset = cursor + length;
  }
  return { messages, rest: buffer.subarray(offset), closed: false };
}

async function startFakeHomeAssistant(states: Map<string, Record<string, unknown>>): Promise<string> {
  upstream = createServer((incoming, response) => {
    const url = new URL(incoming.url ?? "", "http://127.0.0.1");
    const match = /\/api\/states\/(.+)$/.exec(url.pathname);
    const state = match ? states.get(decodeURIComponent(match[1]!)) : undefined;
    if (!state) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end("not found");
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(state));
  });
  upstream.on("upgrade", (request, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.write(frame(JSON.stringify({ type: "auth_required", ha_version: "2026.1.0" })));
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const parsed = readFrames(pending);
      pending = Buffer.from(parsed.rest);
      if (parsed.closed) { socket.end(); return; }
      for (const text of parsed.messages) {
        const message = JSON.parse(text) as { id?: number; type: string };
        if (message.type === "auth") { socket.write(frame(JSON.stringify({ type: "auth_ok", ha_version: "2026.1.0" }))); continue; }
        if (message.id === undefined) continue;
        const result = message.type === "recorder/statistics_during_period"
          ? { [ids.solar_energy_today]: [{ start: Date.now() - 3_600_000, end: Date.now(), change: 1.5 }] }
          : null;
        socket.write(frame(JSON.stringify({ id: message.id, type: "result", success: true, result })));
      }
    });
  });
  await new Promise<void>((ready) => upstream!.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
}

async function setup(overrides: Overrides) {
  const haBaseUrl = await startFakeHomeAssistant(statesWith(overrides));
  const directory = await mkdtemp(join(tmpdir(), "home-energy-source-health-"));
  temporaryDirectories.push(directory);
  const entityMapPath = join(directory, "entity-map.json");
  await writeFile(entityMapPath, JSON.stringify({
    subject_id: "source-health-test",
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
  }));
  const dbPath = join(directory, "energy.db");
  process.env.DASHBOARD_DB_PATH = dbPath;
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_OBSERVABILITY_DB_PATH = join(directory, "observability.db");
  process.env.DASHBOARD_ENTITY_MAP_PATH = entityMapPath;
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3198";
  process.env.HA_BASE_URL = haBaseUrl;
  process.env.HA_TOKEN = "source-health-test-token";
  return { dbPath, entityMapPath, states: statesWith(overrides) };
}

const refreshSource = (source: "state_grid" | "xiaomi_home") =>
  getObservabilityRepository().summary().refresh_sources.find((entry) => entry.source === source);

// refresh_sources in the summary only carries status; the metric and failure
// kind a degraded source reports live on its latest refresh.outcome event.
const latestRefreshOutcome = (source: "state_grid" | "xiaomi_home") =>
  getObservabilityRepository().listEvents(500).filter((event) => event.event === "refresh.outcome" && event.source === source)
    .sort((left, right) => right.occurred_at.localeCompare(left.occurred_at))[0];

const ttl = { gridTtlMs: 6 * 3_600_000, xiaomiTtlMs: 5 * 60_000 };

describe("the refresh path honours the single definition", () => {
  it("a month total Home Assistant reports unavailable does not degrade xiaomi_home", async () => {
    await setup({ solar_energy_month: "unavailable" });
    const result = await refreshEnergyData();
    // The month outcome is still computed and still reported as unavailable...
    expect(result.metricOutcomes).toContainEqual({ source: "xiaomi_home", metric: "solar_energy_month", status: "unavailable" });
    expect(result.metricOutcomes).toContainEqual({ source: "xiaomi_home", metric: "solar_energy_monthly", status: "unavailable" });
    // ...but it neither degrades the source nor is chosen as its problem.
    expect(refreshSource("xiaomi_home")).toMatchObject({ status: "ok", safe_error_code: null });
    expect(latestRefreshOutcome("xiaomi_home")).toMatchObject({ outcome: "success", metric: null, failure_kind: null });
    expect(result.sourceStatuses.find((state) => state.source === "xiaomi_home")).toMatchObject({ status: "available", safeErrorCode: null });
  }, 30_000);

  it.each([
    ["power", { solar_power_now: "unavailable" }, "solar_power_now"],
    ["today", { solar_energy_today: "unavailable" }, "solar_energy_today"],
  ] as const)("%s unavailable still degrades xiaomi_home and is the reported problem", async (_name, overrides, metric) => {
    await setup(overrides);
    await refreshEnergyData();
    expect(refreshSource("xiaomi_home")).toMatchObject({ status: "degraded", safe_error_code: "upstream_unavailable" });
    expect(latestRefreshOutcome("xiaomi_home")).toMatchObject({ outcome: "degraded", metric, failure_kind: "unavailable" });
  }, 30_000);

  it("a month total that is unavailable alongside a failing health metric reports the health metric", async () => {
    await setup({ solar_energy_month: "unavailable", solar_power_now: "unavailable" });
    await refreshEnergyData();
    expect(refreshSource("xiaomi_home")).toMatchObject({ status: "degraded" });
    expect(latestRefreshOutcome("xiaomi_home")).toMatchObject({ outcome: "degraded", metric: "solar_power_now" });
  }, 30_000);

  it.each([
    ["grid_daily", { grid_daily: "unavailable" }],
    ["grid_month_usage", { grid_month_usage: "unavailable" }],
  ] as const)("state_grid still degrades when %s is unavailable (国网登录过期 stays visible)", async (_name, overrides) => {
    await setup(overrides);
    await refreshEnergyData();
    expect(refreshSource("state_grid")).toMatchObject({ status: "degraded" });
    expect(latestRefreshOutcome("state_grid")).toMatchObject({ outcome: "degraded", failure_kind: "unavailable" });
    expect(refreshSource("xiaomi_home")).toMatchObject({ status: "ok" });
  }, 30_000);

  it("every metric outcome a refresh produces is classified, under the source that classification names", async () => {
    await setup({});
    const result = await refreshEnergyData();
    expect(result.metricOutcomes.length).toBeGreaterThan(0);
    for (const outcome of result.metricOutcomes) {
      expect(Object.keys(SOURCE_METRICS)).toContain(outcome.metric);
      expect(SOURCE_METRICS[outcome.metric].source).toBe(outcome.source);
    }
  }, 30_000);
});

describe("refresh, live stream and dashboard freshness reach the same conclusion", () => {
  const scenarios: Array<[string, Overrides, boolean]> = [
    ["everything healthy", {}, true],
    ["month total unavailable", { solar_energy_month: "unavailable" }, true],
    ["power unavailable", { solar_power_now: "unavailable" }, false],
    ["today unavailable", { solar_energy_today: "unavailable" }, false],
  ];

  it.each(scenarios)("%s", async (_name, overrides, healthy) => {
    const { dbPath, entityMapPath, states } = await setup(overrides);

    await refreshEnergyData();
    expect(refreshSource("xiaomi_home")?.status).toBe(healthy ? "ok" : "degraded");

    // Same states through the live-stream ingestion, into the same database.
    const migrations = join(process.cwd(), "migrations");
    const entityMap = loadEntityMap(entityMapPath);
    const database = createDatabase(dbPath);
    migrateDatabase(database, migrations);
    try {
      const broker = new EventBroker(new StreamEventRepository(database), { epoch: "source-health", releaseId: "test", snapshot: () => null });
      const ingestion = new RealtimeIngestionService(entityMap, dbPath, migrations, broker);
      ingestion.accept(Object.fromEntries(states) as unknown as HassEntities);
      await ingestion.drain();
      expect(new SourceRuntimeStatusRepository(database).get("xiaomi_home")?.status === "available").toBe(healthy);

      const snapshot = buildDashboardSnapshot(new EnergyRepository(database), entityMap.subject_id, new Date(), ttl);
      expect(snapshot.freshness.xiaomi_home.status === "ok").toBe(healthy);
    } finally {
      database.close();
    }
  }, 30_000);
});

describe("the definition itself", () => {
  it("keeps the household decisions: month total and optional history are reference, everything else decides health", () => {
    const reference = Object.entries(SOURCE_METRICS).filter(([, entry]) => entry.role === "reference").map(([metric]) => metric).sort();
    expect(reference).toEqual(["solar_energy_daily_history", "solar_energy_month", "solar_energy_monthly"]);
  });

  it("never lets a state_grid metric be a reference metric", () => {
    for (const [metric, entry] of Object.entries(SOURCE_METRICS)) {
      if (entry.source === "state_grid") expect(`${metric}:${entry.role}`).toBe(`${metric}:health`);
    }
  });

  it("healthOutcomes drops reference outcomes only", () => {
    const outcomes: Array<{ metric: SourceMetric; status: "unavailable" }> = [
      { metric: "solar_energy_month", status: "unavailable" },
      { metric: "solar_power_now", status: "unavailable" },
      { metric: "grid_energy_daily", status: "unavailable" },
    ];
    expect(healthOutcomes(outcomes).map((outcome) => outcome.metric)).toEqual(["solar_power_now", "grid_energy_daily"]);
  });
});
