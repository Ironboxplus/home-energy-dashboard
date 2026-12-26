import type { DashboardSnapshot } from "@/contracts/dashboard";
import type { StreamEnvelope } from "@/contracts/events";
import type { CollectorStatus } from "@/domain/health";
import { boundPowerSeries } from "@/domain/power-window";

export type BrowserStreamStatus =
  | "connecting"
  | "live"
  | "reconnecting"
  | "offline";
export type LiveDashboardState = {
  snapshot: DashboardSnapshot | null;
  browser: BrowserStreamStatus;
  // §12.6: `null` until the first heartbeat actually arrives. "stopped" is a
  // real value the server can report (domain/health.ts's CollectorStatus)
  // and must never be assumed as a placeholder for "we haven't asked yet" --
  // that conflation is what made the panel show a false "失败" on every
  // page load for up to 15 seconds before the first heartbeat.
  collector: CollectorStatus | null;
  sourceStatus: Partial<
    Record<
      "state_grid" | "xiaomi_home",
      | "available"
      | "stale"
      | "unavailable"
      | "unknown"
      | "delayed"
      | "auth_required"
      | "failed"
    >
  >;
  lastHeartbeatAt: string | null;
  lastMeasurement:
    | Extract<StreamEnvelope, { type: "measurement.updated" }>["data"]
    | null;
  releaseId: string | null;
};

type MeasurementEvent = Extract<
  StreamEnvelope,
  { type: "measurement.updated" }
>;

export function initialLiveState(
  snapshot: DashboardSnapshot | null = null,
): LiveDashboardState {
  return {
    snapshot,
    browser: "connecting",
    collector: null,
    sourceStatus: {},
    lastHeartbeatAt: null,
    lastMeasurement: null,
    releaseId: null,
  };
}

export function setBrowserStatus(
  state: LiveDashboardState,
  browser: BrowserStreamStatus,
): LiveDashboardState {
  return { ...state, browser };
}

export function reduceLiveEvent(
  state: LiveDashboardState,
  event: StreamEnvelope,
): LiveDashboardState {
  switch (event.type) {
    case "hello":
      return { ...state, browser: "live", releaseId: event.data.release_id };
    case "snapshot":
      return { ...state, browser: "live", snapshot: event.data.dashboard };
    case "heartbeat":
      return {
        ...state,
        browser: "live",
        collector: event.data.collector_status,
        lastHeartbeatAt: event.data.server_time,
      };
    case "source.status":
      return {
        ...state,
        snapshot:
          state.snapshot && event.data.source === "xiaomi_home"
            ? {
                ...state.snapshot,
                freshness: {
                  ...state.snapshot.freshness,
                  xiaomi_home: {
                    ...state.snapshot.freshness.xiaomi_home,
                    status: event.data.status === "available" ? "ok" : "stale",
                    collected_at:
                      event.data.status === "available"
                        ? event.data.observed_at
                        : state.snapshot.freshness.xiaomi_home.collected_at,
                    persisted_quality:
                      event.data.status === "available" ? "ok" : "missing",
                  },
                },
              }
            : state.snapshot,
        sourceStatus: {
          ...state.sourceStatus,
          [event.data.source]: event.data.status,
        },
      };
    case "measurement.updated": {
      const snapshot = state.snapshot
        ? updateSnapshotMeasurement(state.snapshot, event)
        : null;
      return { ...state, snapshot, lastMeasurement: event.data };
    }
    case "sync.status":
      return state;
    case "reset":
      return { ...state, browser: "reconnecting" };
  }
}

function updateSnapshotMeasurement(
  snapshot: DashboardSnapshot,
  event: MeasurementEvent,
): DashboardSnapshot {
  const freshness =
    event.data.source === "xiaomi_home"
      ? snapshot.freshness
      : {
          ...snapshot.freshness,
          [event.data.source]: {
            ...snapshot.freshness[event.data.source],
            status: "ok" as const,
            source_updated_at: event.data.source_updated_at,
            collected_at: event.data.observed_at,
            persisted_quality: "ok" as const,
          },
        };

  if (event.data.metric === "solar_power_now") {
    return {
      ...snapshot,
      freshness,
      summary: {
        ...snapshot.summary,
        solar_power_w: String(event.data.value_integer),
      },
      domains: updateDomainMetric(
        snapshot.domains,
        "solar-inverter",
        "primary",
        "solar_power_now",
        String(event.data.value_integer),
        event.data.source_updated_at,
      ),
      realtime: {
        ...snapshot.realtime,
        solar_power_samples: mergeSolarPowerSamples(
          snapshot.realtime?.solar_power_samples ?? [],
          event,
        ),
      },
    };
  }
  if (
    event.data.metric === "solar_energy_today" ||
    event.data.metric === "solar_energy_month"
  ) {
    const value = whToKwhString(event.data.value_integer);
    const today = event.data.metric === "solar_energy_today";
    return {
      ...snapshot,
      freshness,
      summary: {
        ...snapshot.summary,
        ...(today
          ? { solar_energy_today_kwh: value }
          : { solar_energy_month_kwh: value }),
      },
      domains: updateDomainMetric(
        snapshot.domains,
        "solar-inverter",
        "secondary",
        event.data.metric,
        value,
        event.data.source_updated_at,
      ),
    };
  }
  if (event.data.metric === "grid_energy_month_current") {
    const value = whToKwhString(event.data.value_integer);
    return {
      ...snapshot,
      freshness,
      summary: { ...snapshot.summary, grid_month_kwh: value },
      domains: updateDomainMetric(
        snapshot.domains,
        "state-grid",
        "primary",
        "grid_energy_month_current",
        value,
        event.data.source_updated_at,
      ),
    };
  }
  return { ...snapshot, freshness };
}

function mergeSolarPowerSamples(
  samples: NonNullable<DashboardSnapshot["realtime"]>["solar_power_samples"],
  event: MeasurementEvent,
): NonNullable<DashboardSnapshot["realtime"]>["solar_power_samples"] {
  const byObservedAt = new Map(
    samples.map((sample) => [sample.observed_at, sample]),
  );
  byObservedAt.set(event.data.observed_at, {
    observed_at: event.data.observed_at,
    value_integer: event.data.value_integer,
    unit: "w",
    source_updated_at: event.data.source_updated_at,
  });
  const merged = [...byObservedAt.values()].sort((left, right) =>
    left.observed_at.localeCompare(right.observed_at),
  );
  // PLAN_UI_FIX_5 §2.2: bounded by the same 24h-window/288-point rule the
  // server snapshot already uses (power-window.ts), not a flat sample count
  // -- a tab left open all day must keep showing the last 24 hours, not
  // shrink to whichever 180 samples happened to arrive most recently. `now`
  // is the event's own observed_at, not `new Date()`: this reducer is a pure
  // function. Each merged sample rides along as `wire` so the wire-format
  // object that survives bucketing (min/max, never an average) is the exact
  // one boundPowerSeries picked, not a re-derived stand-in.
  return boundPowerSeries(
    merged.map((sample) => ({
      observedAt: sample.observed_at,
      valueInteger: sample.value_integer,
      wire: sample,
    })),
    new Date(event.data.observed_at),
  ).map((point) => point.wire);
}

function updateDomainMetric(
  domains: DashboardSnapshot["domains"],
  domainId: "state-grid" | "solar-inverter",
  position: "primary" | "secondary",
  key: string,
  value: string,
  observedAt: string,
): DashboardSnapshot["domains"] {
  return domains?.map((domain) => {
    if (domain.id !== domainId) return domain;
    if (position === "primary") {
      return {
        ...domain,
        primary:
          domain.primary.key === key
            ? { ...domain.primary, value, observed_at: observedAt }
            : domain.primary,
      };
    }
    return {
      ...domain,
      secondary: domain.secondary.map((metric) =>
        metric.key === key
          ? { ...metric, value, observed_at: observedAt }
          : metric,
      ),
    };
  });
}

function whToKwhString(valueInteger: number): string {
  const sign = valueInteger < 0 ? "-" : "";
  const absolute = Math.abs(valueInteger);
  const whole = Math.floor(absolute / 1_000);
  const remainder = absolute % 1_000;
  if (remainder === 0) return `${sign}${whole}`;
  return `${sign}${whole}.${String(remainder).padStart(3, "0").replace(/0+$/, "")}`;
}
