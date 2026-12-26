import { describe, expect, it } from "vitest";
import capture from "../fixtures/ha-live-capture.json";
import { streamEnvelopeSchema } from "@/contracts/events";
import { buildRollingShanghaiCalendarWindow } from "@/domain/calendar";
import { metricCatalog } from "@/domain/metric-catalog";
import { isPublicRealtimeMetric } from "@/domain/metric-catalog";
import { isCollectorReady } from "@/domain/health";

describe("v2 public contracts preserve the captured energy semantics", () => {
  it("keeps a real zero distinct from pending and missing across 30 Shanghai dates", () => {
    const captured = capture.states.grid_daily.attributes.daily_history
      .filter((row) => row.usage !== null && row.day <= "2026-08-29")
      .slice(-2)
      .map((row) => ({ date: row.day, valueWh: Math.round(row.usage! * 1_000), sourceUpdatedAt: capture.states.grid_daily.last_updated }));
    const window = buildRollingShanghaiCalendarWindow([
      ...captured,
      { date: "2026-08-28", valueWh: 0, sourceUpdatedAt: capture.states.grid_daily.last_updated },
    ], "2026-08-31T12:00:00.000Z", "2026-08-29");

    expect(window).toMatchObject({
      period_type: "rolling_30_days",
      time_zone: "Asia/Shanghai",
      range_end: "2026-08-31",
      complete_through: "2026-08-29",
    });
    expect(window.cells).toHaveLength(30);
    expect(window.cells.find((cell) => cell.date === "2026-08-28")).toMatchObject({ status: "observed", kwh: "0" });
    expect(window.cells.find((cell) => cell.date === "2026-08-30")?.status).toBe("pending");
    expect(window.cells.find((cell) => cell.date === "2026-08-27")?.status).toBe("missing");
  });

  it("accepts only the public, entity-free measurement event vocabulary", () => {
    const envelope = streamEnvelopeSchema.parse({
      stream_protocol: "1.0",
      stream_epoch: "test-epoch",
      seq: 7,
      event_id: "test-epoch:7",
      emitted_at: "2026-08-31T12:00:00.000Z",
      release_id: "test-release",
      type: "measurement.updated",
      data: {
        source: "xiaomi_home",
        metric: "solar_power_now",
        value_integer: 0,
        unit: "w",
        source_updated_at: "2026-08-31T11:59:58.000Z",
        observed_at: "2026-08-31T12:00:00.000Z",
      },
    });

    expect(envelope.type).toBe("measurement.updated");
    expect(metricCatalog.solar_power_now.unit).toBe("w");
    expect(isPublicRealtimeMetric("solar_power_now")).toBe(true);
    expect(isPublicRealtimeMetric("not_a_metric")).toBe(false);
    expect(isCollectorReady("live")).toBe(true);
    expect(isCollectorReady("blocked")).toBe(false);
    expect(() => streamEnvelopeSchema.parse({
      stream_protocol: "1.0", stream_epoch: "test-epoch", seq: 7, event_id: "test-epoch:7", emitted_at: "2026-08-31T12:00:00.000Z", release_id: "test-release",
      type: "measurement.updated", data: { source: "xiaomi_home", metric: "solar_power_now", value_integer: 0, unit: "w", source_updated_at: "2026-08-31T11:59:58.000Z", observed_at: "2026-08-31T12:00:00.000Z", entity_id: "sensor.not_public" },
    })).toThrow();
  });
});
