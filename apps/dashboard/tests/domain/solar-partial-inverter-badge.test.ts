import { isValidElement, type ReactElement } from "react";
import { describe, expect, it } from "vitest";
import type { DashboardSnapshot } from "@/contracts/dashboard";
import { streamEnvelopeSchema, type StreamEnvelope } from "@/contracts/events";
import { PartialInverterBadge } from "@/features/overview/components/dashboard-overview";
import { initialLiveState, reduceLiveEvent } from "@/features/realtime/live-reducer";

// User, 2026-12-17: 「要是小逆变器读不出来，就先只用大逆变器的，不过用badge标出即可」.
// The badge appears only for an explicit `true`; the SSE path (envelope parse in
// use-live-dashboard.ts, then the reducer) must carry the flag through.

const AT = "2026-12-17T04:00:00.000Z";
const INVERTER = { temperature_c: "41.5", source_updated_at: AT };

function snapshot(inverter: DashboardSnapshot["inverter"]): DashboardSnapshot {
  return {
    schema_version: "1.0",
    snapshot_version: "a".repeat(64),
    generated_at: AT,
    summary: { grid_yesterday_kwh: null, grid_month_kwh: null, grid_latest_settled_month_charge_cny: null, solar_energy_today_kwh: "2", solar_energy_month_kwh: "20", solar_power_w: "900" },
    series: { grid_daily: [], solar_daily: [], grid_monthly: [] },
    freshness: {
      state_grid: { status: "ok", source_updated_at: AT, collected_at: AT, persisted_quality: "ok" },
      xiaomi_home: { status: "ok", source_updated_at: AT, collected_at: AT, persisted_quality: "ok" },
    },
    sync: { last_sync_run_id: null, status: "idle", last_success_at: null },
    inverter,
    domains: [],
    realtime: { solar_power_samples: [] },
  };
}

const envelope = { stream_protocol: "1.0", stream_epoch: "epoch", seq: 1, event_id: "epoch:1", emitted_at: AT, release_id: "release-a" } as const;

describe("PartialInverterBadge", () => {
  it("renders the 仅大逆变器 warning badge when small_inverter_missing is true", () => {
    const badge = PartialInverterBadge({ inverter: { ...INVERTER, small_inverter_missing: true } });
    expect(isValidElement(badge)).toBe(true);
    const { props } = badge as ReactElement<{ variant: string; "data-testid": string; children: string }>;
    expect(props.variant).toBe("warning");
    expect(props["data-testid"]).toBe("solar-partial-inverter-badge");
    expect(props.children).toBe("仅大逆变器");
  });

  it("renders nothing when the flag is false, absent, or there is no inverter block", () => {
    expect(PartialInverterBadge({ inverter: { ...INVERTER, small_inverter_missing: false } })).toBeNull();
    expect(PartialInverterBadge({ inverter: INVERTER })).toBeNull();
    expect(PartialInverterBadge({ inverter: undefined })).toBeNull();
  });
});

describe("small_inverter_missing over SSE", () => {
  it("survives the snapshot envelope parse and later measurement updates, and a new snapshot clears it", () => {
    const parsed = streamEnvelopeSchema.parse({ ...envelope, type: "snapshot", data: { dashboard: snapshot({ ...INVERTER, small_inverter_missing: true }) } }) as StreamEnvelope;
    const afterSnapshot = reduceLiveEvent(initialLiveState(snapshot(INVERTER)), parsed);
    expect(afterSnapshot.snapshot?.inverter?.small_inverter_missing).toBe(true);

    const measurement: StreamEnvelope = {
      ...envelope,
      seq: 2,
      event_id: "epoch:2",
      type: "measurement.updated",
      data: { source: "xiaomi_home", metric: "solar_power_now", value_integer: 950, unit: "w", source_updated_at: AT, observed_at: AT },
    };
    const afterMeasurement = reduceLiveEvent(afterSnapshot, measurement);
    expect(afterMeasurement.snapshot?.summary.solar_power_w).toBe("950");
    expect(afterMeasurement.snapshot?.inverter?.small_inverter_missing).toBe(true);

    const recovered = reduceLiveEvent(afterMeasurement, { ...envelope, seq: 3, event_id: "epoch:3", type: "snapshot", data: { dashboard: snapshot({ ...INVERTER, small_inverter_missing: false }) } });
    expect(recovered.snapshot?.inverter?.small_inverter_missing).toBe(false);
  });
});
