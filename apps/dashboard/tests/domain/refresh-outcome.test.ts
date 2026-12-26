import { describe, expect, it } from "vitest";
import {
  isRefreshDegraded,
  mergeSolarGuardOutcome,
  metricOutcomeStatus,
  safeErrorCodeForStatus,
  selectReportedProblem,
  SOLAR_DAILY_GUARD_METRIC,
  type MetricOutcomeStatus,
} from "@/domain/refresh-outcome";

describe("metricOutcomeStatus (PLAN_UI_FIX_2 §6.1/§6.2): upstream-unknown is a distinct fact from bad data", () => {
  it("reports 'updated' when there was no error and the value was not empty", () => {
    expect(metricOutcomeStatus(null, false)).toBe("updated");
  });

  it("reports 'empty' when there was no error but the parsed value had no rows", () => {
    expect(metricOutcomeStatus(null, true)).toBe("empty");
  });

  it("carries each error kind straight through, regardless of the isEmptyValue flag", () => {
    expect(metricOutcomeStatus("unavailable", false)).toBe("unavailable");
    expect(metricOutcomeStatus("unavailable", true)).toBe("unavailable");
    expect(metricOutcomeStatus("not_configured", false)).toBe("not_configured");
    expect(metricOutcomeStatus("unknown_upstream", false)).toBe("unknown_upstream");
    expect(metricOutcomeStatus("invalid", false)).toBe("invalid");
  });
});

describe("isRefreshDegraded: the real production bug was an upstream 'unknown' sentinel counted as a degradation", () => {
  it("does not degrade a refresh where every metric updated", () => {
    expect(isRefreshDegraded([{ status: "updated" }, { status: "updated" }])).toBe(false);
  });

  it("does not degrade a refresh for an unconfigured optional entity", () => {
    expect(isRefreshDegraded([{ status: "updated" }, { status: "not_configured" }])).toBe(false);
  });

  it("does not degrade a refresh where Home Assistant reported its own unknown/unavailable sentinel -- this is the §6.1 fix", () => {
    expect(isRefreshDegraded([{ status: "updated" }, { status: "unknown_upstream" }])).toBe(false);
  });

  it("still degrades a refresh with a genuinely unavailable, invalid, or empty metric", () => {
    expect(isRefreshDegraded([{ status: "updated" }, { status: "unavailable" }])).toBe(true);
    expect(isRefreshDegraded([{ status: "updated" }, { status: "invalid" }])).toBe(true);
    expect(isRefreshDegraded([{ status: "updated" }, { status: "empty" }])).toBe(true);
  });
});

describe("selectReportedProblem: the reported problem is chosen by severity rank, never by array position", () => {
  // This is the exact shape of the latent bug flagged during review: an
  // `empty` outcome earlier in the array must not shadow a real `invalid`
  // outcome later in the array -- the naive `outcomes.find(isDegrading)`
  // this replaced would have reported `empty` here and lost the invalid
  // signal entirely.
  it("reports the invalid outcome even when an empty outcome precedes it in the array", () => {
    const outcomes: Array<{ status: MetricOutcomeStatus; metric: string }> = [
      { status: "empty", metric: "grid_tou_daily" },
      { status: "invalid", metric: "grid_energy_month_current" },
    ];
    const reported = selectReportedProblem(outcomes);
    expect(reported?.metric).toBe("grid_energy_month_current");
    expect(safeErrorCodeForStatus(reported!.status)).toBe("invalid_measurement");
  });

  // Every permutation of the same three outcomes must report the same
  // highest-ranked (unavailable) problem -- the reported code is a function
  // of the outcomes' *contents*, not of which entity happened to be listed
  // first in refresh-energy-data.ts's Promise.all (PLAN_UI_FIX_2 §9.1's
  // attribution-by-accident defect, one level down).
  it("reports the same highest-ranked problem regardless of array order (shuffle-invariant)", () => {
    const empty: { status: MetricOutcomeStatus; metric: string } = { status: "empty", metric: "grid_tou_daily" };
    const invalid: { status: MetricOutcomeStatus; metric: string } = { status: "invalid", metric: "grid_energy_month_current" };
    const unavailable: { status: MetricOutcomeStatus; metric: string } = { status: "unavailable", metric: "solar_energy_today" };
    const permutations = [
      [empty, invalid, unavailable],
      [unavailable, invalid, empty],
      [invalid, unavailable, empty],
      [empty, unavailable, invalid],
    ];
    for (const outcomes of permutations) {
      const reported = selectReportedProblem(outcomes);
      expect(reported?.metric).toBe("solar_energy_today");
      expect(reported?.status).toBe("unavailable");
    }
  });

  it("ignores non-degrading outcomes (updated/not_configured/unknown_upstream) entirely", () => {
    const outcomes: Array<{ status: MetricOutcomeStatus; metric: string }> = [
      { status: "updated", metric: "solar_power_now" },
      { status: "not_configured", metric: "grid_balance" },
      { status: "unknown_upstream", metric: "grid_energy_month_current" },
    ];
    expect(selectReportedProblem(outcomes)).toBeNull();
  });

  it("returns null for an empty outcomes array", () => {
    expect(selectReportedProblem([])).toBeNull();
  });
});

describe("mergeSolarGuardOutcome (PLAN_UI_FIX_2 §6.2): a refresh must report at most one problem, even when the solar-daily guard also rejected a candidate", () => {
  const mismatch = { reason: "source_entity_mismatch" as const };
  const overwriteGuarded = { reason: "recorder_overwrite_guarded" as const };

  it("passes the real metricOutcomes through unchanged when nothing was rejected", () => {
    const outcomes = [{ source: "state_grid" as const, metric: "grid_energy_daily", status: "updated" as const }];
    expect(mergeSolarGuardOutcome(outcomes, [])).toEqual(outcomes);
  });

  it("folds a mismatched-source rejection in as one more xiaomi_home/invalid outcome", () => {
    const merged = mergeSolarGuardOutcome([{ source: "state_grid" as const, metric: "grid_energy_daily", status: "updated" as const }], [mismatch]);
    expect(merged).toContainEqual({ source: "xiaomi_home", metric: SOLAR_DAILY_GUARD_METRIC, status: "invalid" });
    expect(selectReportedProblem(merged)).toEqual({ source: "xiaomi_home", metric: SOLAR_DAILY_GUARD_METRIC, status: "invalid" });
  });

  it("this is the exact production shape §18 fixes: a guard rejection AND a higher-ranked metric failure in the same refresh must still yield exactly one reported problem, the higher-ranked one", () => {
    const outcomes = [
      { source: "state_grid" as const, metric: "grid_energy_month_current", status: "unavailable" as const },
      { source: "xiaomi_home" as const, metric: "solar_power_now", status: "updated" as const },
    ];
    const merged = mergeSolarGuardOutcome(outcomes, [mismatch]);
    // Both problems exist in the merged list...
    expect(merged.filter((outcome) => outcome.status === "invalid" || outcome.status === "unavailable")).toHaveLength(2);
    // ...but exactly one problem is ever selected to report, and it is the
    // higher-ranked unavailable, never both, never the lower-ranked invalid.
    const reported = selectReportedProblem(merged);
    expect(reported).toEqual({ source: "state_grid", metric: "grid_energy_month_current", status: "unavailable" });
  });

  it("reports a mismatched-source rejection when it is the only problem, even though nothing in metricOutcomes itself degraded", () => {
    const outcomes = [
      { source: "state_grid" as const, metric: "grid_energy_daily", status: "updated" as const },
      { source: "xiaomi_home" as const, metric: "solar_power_now", status: "updated" as const },
    ];
    const merged = mergeSolarGuardOutcome(outcomes, [mismatch]);
    expect(isRefreshDegraded(merged)).toBe(true);
    expect(selectReportedProblem(merged)).toEqual({ source: "xiaomi_home", metric: SOLAR_DAILY_GUARD_METRIC, status: "invalid" });
  });

  // Measured on the production host during this release's migration rehearsal,
  // before this distinction existed: the new code ran against a real copy of
  // the production databases and reported state_grid `success` (the §6.1 fix
  // working) while xiaomi_home came back `degraded` with metric
  // `solar_daily_guard`. That is not a fault. `recorder_overwrite_guarded`
  // means a Recorder `change` statistic computed over a partial day came in
  // below the value already persisted from a direct Today-entity read, and the
  // guard refused to overwrite it -- the guard doing precisely its job.
  //
  // It also happens on essentially every refresh: candidates are stamped with
  // entityMap.entities.solar_energy_today and checked against that same id
  // (refresh-energy-data.ts), so source_entity_mismatch cannot fire at all in
  // the current configuration, and the production observability database holds
  // 246 consecutive degraded refresh events across two days with not one
  // success among them.
  //
  // Counting it as a degradation would have shipped a permanent "小米 · 数据刷新
  // 失败" to an elderly household -- the same false alarm this release exists to
  // remove, merely re-attributed from 国网 to 小米.
  it("does not degrade a refresh for a recorder_overwrite_guarded rejection: the guard protecting a larger persisted value is not a fault", () => {
    const outcomes = [
      { source: "state_grid" as const, metric: "grid_energy_daily", status: "updated" as const },
      { source: "xiaomi_home" as const, metric: "solar_power_now", status: "updated" as const },
    ];
    const merged = mergeSolarGuardOutcome(outcomes, [overwriteGuarded]);
    expect(merged).toEqual(outcomes);
    expect(isRefreshDegraded(merged)).toBe(false);
    expect(selectReportedProblem(merged)).toBeNull();
  });

  // The routine rejection must not mask the real one when both occur in the
  // same refresh -- filtering by reason, not "were there any rejections".
  it("still reports a mismatched-source rejection that arrives alongside routine overwrite-guarded ones", () => {
    const outcomes = [{ source: "state_grid" as const, metric: "grid_energy_daily", status: "updated" as const }];
    const merged = mergeSolarGuardOutcome(outcomes, [overwriteGuarded, mismatch, overwriteGuarded]);
    expect(isRefreshDegraded(merged)).toBe(true);
    expect(selectReportedProblem(merged)).toEqual({ source: "xiaomi_home", metric: SOLAR_DAILY_GUARD_METRIC, status: "invalid" });
    // One outcome for the mismatch, not one per rejection: the refresh reports
    // that its solar candidates were mis-sourced, not how many rows arrived.
    expect(merged.filter((outcome) => outcome.metric === SOLAR_DAILY_GUARD_METRIC)).toHaveLength(1);
  });
});

describe("safeErrorCodeForStatus", () => {
  it("maps unavailable to upstream_unavailable and invalid to invalid_measurement", () => {
    expect(safeErrorCodeForStatus("unavailable")).toBe("upstream_unavailable");
    expect(safeErrorCodeForStatus("invalid")).toBe("invalid_measurement");
  });

  it("maps every other status -- including empty -- to null", () => {
    expect(safeErrorCodeForStatus("empty")).toBeNull();
    expect(safeErrorCodeForStatus("updated")).toBeNull();
    expect(safeErrorCodeForStatus("not_configured")).toBeNull();
    expect(safeErrorCodeForStatus("unknown_upstream")).toBeNull();
  });
});
