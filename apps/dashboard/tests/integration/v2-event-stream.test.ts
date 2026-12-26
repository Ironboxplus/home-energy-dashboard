import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { StreamEventRepository } from "@/server/db/repositories/stream-event-repository";
import { EventBroker } from "@/server/events/event-broker";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
});

describe("SSE broker writes a real ReadableStream and replays from real SQLite", () => {
  it("sends retry, hello, snapshot, an immediate heartbeat, and a public measurement update without a fake HTTP server", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-v2-sse-"));
    temporaryDirectories.push(directory);
    const database = createDatabase(join(directory, "energy.db"));
    migrateDatabase(database, join(process.cwd(), "migrations"));
    const broker = new EventBroker(new StreamEventRepository(database), {
      epoch: "stream-test",
      releaseId: "test-release",
      snapshot: () => null,
      heartbeatMs: 15_000,
      collectorStatus: () => "live",
    });
    const stream = await broker.open();
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const opening = decoder.decode((await reader.read()).value);
    expect(opening).toContain("retry: 3000");
    expect(opening).toContain("event: hello");
    expect(opening).toContain("event: snapshot");
    // §12.6: the first heartbeat -- and therefore the real collector_status
    // -- arrives in this same opening burst, so a client never has to wait
    // out the full heartbeat interval (up to 15s) to learn whether Home
    // Assistant is actually connected.
    expect(opening).toContain("event: heartbeat");
    expect(opening).toContain('"collector_status":"live"');

    broker.publish("measurement.updated", {
      source: "xiaomi_home",
      metric: "solar_power_now",
      value_integer: 0,
      unit: "w",
      source_updated_at: "2026-08-31T00:00:00.000Z",
      observed_at: "2026-08-31T00:00:00.000Z",
    });
    const patch = decoder.decode((await reader.read()).value);
    expect(patch).toContain("event: measurement.updated");
    expect(patch).toContain('"value_integer":0');
    await reader.cancel();
    expect(broker.activeConnections).toBe(0);
    database.close();
  });

  it("removes a request-aborted client from the real stream registry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "home-energy-v2-sse-abort-"));
    temporaryDirectories.push(directory);
    const database = createDatabase(join(directory, "energy.db"));
    migrateDatabase(database, join(process.cwd(), "migrations"));
    const broker = new EventBroker(new StreamEventRepository(database), { epoch: "stream-abort", releaseId: "test-release", snapshot: () => null });
    const controller = new AbortController();
    const stream = await broker.open(null, controller.signal);
    const reader = stream.getReader();
    await reader.read();
    expect(broker.activeConnections).toBe(1);
    controller.abort();
    expect(broker.activeConnections).toBe(0);
    await reader.cancel();
    database.close();
  });
});
