import { describe, expect, it } from "vitest";
import type { DashboardSnapshot } from "@/contracts/dashboard";
import type { StreamEnvelope } from "@/contracts/events";
import {
  initialLiveState,
  reduceLiveEvent,
} from "@/features/realtime/live-reducer";

const OLD = "2026-08-30T00:00:00.000Z";
const NEW = "2026-08-31T00:00:00.000Z";

function snapshotWithSolarSamples(
  samples: NonNullable<DashboardSnapshot["realtime"]>["solar_power_samples"] = [
    { observed_at: OLD, value_integer: 12, unit: "w", source_updated_at: OLD },
  ],
): DashboardSnapshot {
  return {
    schema_version: "1.0",
    snapshot_version: "a".repeat(64),
    generated_at: OLD,
    summary: {
      grid_yesterday_kwh: null,
      grid_month_kwh: "4",
      grid_latest_settled_month_charge_cny: null,
      solar_energy_today_kwh: "2",
      solar_energy_month_kwh: "3",
      solar_power_w: "12",
    },
    series: { grid_daily: [], solar_daily: [], grid_monthly: [] },
    freshness: {
      state_grid: {
        status: "stale",
        source_updated_at: OLD,
        collected_at: OLD,
        persisted_quality: "missing",
      },
      xiaomi_home: {
        status: "stale",
        source_updated_at: OLD,
        collected_at: OLD,
        persisted_quality: "missing",
      },
    },
    sync: { last_sync_run_id: null, status: "idle", last_success_at: null },
    domains: [
      {
        id: "state-grid",
        href: "/energy/state-grid",
        title: "国家用电",
        primary: {
          key: "grid_energy_month_current",
          value: "4",
          unit: "度",
          observed_at: OLD,
        },
        secondary: [
          {
            key: "grid_energy_daily",
            value: null,
            unit: "度",
            observed_at: null,
          },
        ],
      },
      {
        id: "solar-inverter",
        href: "/energy/solar-inverter",
        title: "逆变器功率",
        primary: {
          key: "solar_power_now",
          value: "12",
          unit: "W",
          observed_at: OLD,
        },
        secondary: [
          {
            key: "solar_energy_today",
            value: "2",
            unit: "度",
            observed_at: OLD,
          },
          {
            key: "solar_energy_month",
            value: "3",
            unit: "度",
            observed_at: OLD,
          },
        ],
      },
    ],
    realtime: { solar_power_samples: samples },
  };
}

function measurement(
  metric:
    | "solar_power_now"
    | "solar_energy_today"
    | "solar_energy_month"
    | "grid_energy_month_current",
  valueInteger: number,
  observedAt = NEW,
  source: "state_grid" | "xiaomi_home" = metric === "grid_energy_month_current"
    ? "state_grid"
    : "xiaomi_home",
): Extract<StreamEnvelope, { type: "measurement.updated" }> {
  return {
    stream_protocol: "1.0" as const,
    stream_epoch: "epoch",
    seq: 9,
    event_id: "epoch:9",
    emitted_at: observedAt,
    release_id: "release-a",
    type: "measurement.updated" as const,
    data: {
      source,
      metric,
      value_integer: valueInteger,
      unit: metric === "solar_power_now" ? ("w" as const) : ("wh" as const),
      source_updated_at: observedAt,
      observed_at: observedAt,
    },
  };
}

describe("browser live reducer", () => {
  // §12.6: before this fix, initialLiveState() defaulted `collector` to the
  // real wire value "stopped", so the panel could not tell "we have not
  // asked yet" from "the server said stopped" -- and reported a false 失败
  // for up to 15 seconds on every page load. `null` means "not yet
  // observed", a state no heartbeat frame can ever produce (its
  // collector_status is always a real CollectorStatus literal).
  it("leaves collector unobserved (null) until the first heartbeat, rather than defaulting to a real wire value", () => {
    expect(initialLiveState().collector).toBeNull();
  });

  it("separates browser delivery, server collector, source freshness, and a real zero power value", () => {
    const initial = initialLiveState();
    const connected = reduceLiveEvent(initial, {
      stream_protocol: "1.0",
      stream_epoch: "epoch",
      seq: 1,
      event_id: "epoch:1",
      emitted_at: "2026-08-31T00:00:00.000Z",
      release_id: "release-a",
      type: "heartbeat",
      data: {
        server_time: "2026-08-31T00:00:00.000Z",
        collector_status: "live",
      },
    });
    const updated = reduceLiveEvent(connected, {
      stream_protocol: "1.0",
      stream_epoch: "epoch",
      seq: 2,
      event_id: "epoch:2",
      emitted_at: "2026-08-31T00:00:01.000Z",
      release_id: "release-a",
      type: "measurement.updated",
      data: {
        source: "xiaomi_home",
        metric: "solar_power_now",
        value_integer: 0,
        unit: "w",
        source_updated_at: "2026-08-31T00:00:00.000Z",
        observed_at: "2026-08-31T00:00:01.000Z",
      },
    });

    expect(updated.browser).toBe("live");
    expect(updated.collector).toBe("live");
    expect(updated.lastMeasurement).toMatchObject({
      value_integer: 0,
      unit: "w",
    });
    expect(updated.sourceStatus.xiaomi_home).toBeUndefined();
  });

  it("projects a real solar SSE sample consistently into the card, detail history, Xiaomi freshness, and domain metric", () => {
    const first = reduceLiveEvent(
      initialLiveState(
        snapshotWithSolarSamples([
          {
            observed_at: "2026-08-30T18:00:00.000Z",
            value_integer: 101,
            unit: "w",
            source_updated_at: "2026-08-30T18:00:00.000Z",
          },
          {
            observed_at: OLD,
            value_integer: 12,
            unit: "w",
            source_updated_at: OLD,
          },
        ]),
      ),
      measurement("solar_power_now", 265),
    );
    const duplicateTimestamp = reduceLiveEvent(
      first,
      measurement("solar_power_now", 266),
    );

    expect(duplicateTimestamp.snapshot?.summary.solar_power_w).toBe("266");
    expect(duplicateTimestamp.snapshot?.freshness.xiaomi_home).toEqual({
      status: "stale",
      source_updated_at: OLD,
      collected_at: OLD,
      persisted_quality: "missing",
    });
    expect(
      duplicateTimestamp.snapshot?.domains?.find(
        (domain) => domain.id === "solar-inverter",
      )?.primary,
    ).toMatchObject({ key: "solar_power_now", value: "266", observed_at: NEW });
    expect(duplicateTimestamp.snapshot?.realtime?.solar_power_samples).toEqual([
      {
        observed_at: OLD,
        value_integer: 12,
        unit: "w",
        source_updated_at: OLD,
      },
      {
        observed_at: "2026-08-30T18:00:00.000Z",
        value_integer: 101,
        unit: "w",
        source_updated_at: "2026-08-30T18:00:00.000Z",
      },
      {
        observed_at: NEW,
        value_integer: 266,
        unit: "w",
        source_updated_at: NEW,
      },
    ]);
  });

  it("requires a complete source status to clear degradation and can report a subsequent outage", () => {
    const partial = reduceLiveEvent(
      initialLiveState(snapshotWithSolarSamples()),
      measurement("solar_power_now", 0),
    );
    expect(partial.snapshot?.freshness.xiaomi_home.status).toBe("stale");
    const event = (
      status: "available" | "unavailable",
    ): Extract<StreamEnvelope, { type: "source.status" }> => ({
      stream_protocol: "1.0",
      stream_epoch: "epoch",
      seq: 10,
      event_id: "epoch:10",
      emitted_at: NEW,
      release_id: "release-a",
      type: "source.status",
      data: {
        source: "xiaomi_home",
        status,
        observed_at: NEW,
        last_success_at: status === "available" ? NEW : null,
        safe_error_code: status === "available" ? null : "upstream_unavailable",
      },
    });
    const recovered = reduceLiveEvent(partial, event("available"));
    expect(recovered.snapshot?.freshness.xiaomi_home.status).toBe("ok");
    const unavailable = reduceLiveEvent(recovered, event("unavailable"));
    expect(unavailable.snapshot?.freshness.xiaomi_home.status).toBe("stale");
    expect(
      reduceLiveEvent(unavailable, measurement("solar_energy_month", 5000))
        .snapshot?.freshness.xiaomi_home.status,
    ).toBe("stale");
  });

  // PLAN_UI_FIX_5 §2.2: the flat SOLAR_SAMPLE_LIMIT=180 is gone -- bounding is
  // now by the fixed 24h window (power-window.ts). OLD sits exactly at the
  // 24h window start relative to NEW (the new measurement's observed_at), so
  // every one of these 180 minute-spaced samples plus the new one survives;
  // the old flat cap would have dropped the very first (value 0) one.
  it("keeps every sample inside the fixed 24-hour window instead of capping at a flat count of 180, and updates related source domains for energy events", () => {
    const samples = Array.from({ length: 180 }, (_, index) => {
      const observedAt = new Date(
        Date.UTC(2026, 7, 30, 0, index, 0),
      ).toISOString();
      return {
        observed_at: observedAt,
        value_integer: index,
        unit: "w" as const,
        source_updated_at: observedAt,
      };
    });
    const afterPower = reduceLiveEvent(
      initialLiveState(snapshotWithSolarSamples(samples)),
      measurement("solar_power_now", 265),
    );
    const afterSolarToday = reduceLiveEvent(
      afterPower,
      measurement("solar_energy_today", 3_125),
    );
    const afterSolarMonth = reduceLiveEvent(
      afterSolarToday,
      measurement("solar_energy_month", 9_875),
    );
    const afterGrid = reduceLiveEvent(
      afterSolarMonth,
      measurement("grid_energy_month_current", 7_250),
    );

    expect(afterPower.snapshot?.realtime?.solar_power_samples).toHaveLength(
      181,
    );
    expect(
      afterPower.snapshot?.realtime?.solar_power_samples?.[0]?.value_integer,
    ).toBe(0);
    expect(
      afterPower.snapshot?.realtime?.solar_power_samples?.at(-1),
    ).toMatchObject({ observed_at: NEW, value_integer: 265 });
    expect(afterSolarToday.snapshot?.summary.solar_energy_today_kwh).toBe(
      "3.125",
    );
    expect(
      afterSolarToday.snapshot?.domains?.find(
        (domain) => domain.id === "solar-inverter",
      )?.secondary[0],
    ).toMatchObject({
      key: "solar_energy_today",
      value: "3.125",
      observed_at: NEW,
    });
    expect(afterSolarMonth.snapshot?.summary.solar_energy_month_kwh).toBe(
      "9.875",
    );
    expect(
      afterSolarMonth.snapshot?.domains?.find(
        (domain) => domain.id === "solar-inverter",
      )?.secondary[1],
    ).toMatchObject({
      key: "solar_energy_month",
      value: "9.875",
      observed_at: NEW,
    });
    expect(afterGrid.snapshot?.summary.grid_month_kwh).toBe("7.25");
    expect(afterGrid.snapshot?.freshness.state_grid).toEqual({
      status: "ok",
      source_updated_at: NEW,
      collected_at: NEW,
      persisted_quality: "ok",
    });
    expect(
      afterGrid.snapshot?.domains?.find((domain) => domain.id === "state-grid")
        ?.primary,
    ).toMatchObject({
      key: "grid_energy_month_current",
      value: "7.25",
      observed_at: NEW,
    });
  });

  it("drops a sample older than the fixed 24-hour window even when the merged count is small", () => {
    const now = new Date(NEW);
    const staleAt = new Date(now.getTime() - 25 * 60 * 60_000).toISOString();
    const recentAt = new Date(now.getTime() - 60 * 60_000).toISOString();
    const stale = {
      observed_at: staleAt,
      value_integer: 999,
      unit: "w" as const,
      source_updated_at: staleAt,
    };
    const recent = {
      observed_at: recentAt,
      value_integer: 50,
      unit: "w" as const,
      source_updated_at: recentAt,
    };
    const afterPower = reduceLiveEvent(
      initialLiveState(snapshotWithSolarSamples([stale, recent])),
      measurement("solar_power_now", 265),
    );
    const values = (
      afterPower.snapshot?.realtime?.solar_power_samples ?? []
    ).map((sample) => sample.value_integer);
    expect(values).toEqual([50, 265]);
  });

  it("re-buckets once the merged series grows past 288 points, still ending on the newest real sample", () => {
    const now = new Date(NEW);
    const dense = Array.from({ length: 400 }, (_, index) => {
      const observedAt = new Date(
        now.getTime() - (400 - index) * 60_000,
      ).toISOString();
      return {
        observed_at: observedAt,
        value_integer: index,
        unit: "w" as const,
        source_updated_at: observedAt,
      };
    });
    const afterPower = reduceLiveEvent(
      initialLiveState(snapshotWithSolarSamples(dense)),
      measurement("solar_power_now", 265),
    );
    const solarSamples =
      afterPower.snapshot?.realtime?.solar_power_samples ?? [];
    expect(solarSamples.length).toBeLessThanOrEqual(288);
    expect(solarSamples.at(-1)).toMatchObject({
      observed_at: NEW,
      value_integer: 265,
    });
  });
});
