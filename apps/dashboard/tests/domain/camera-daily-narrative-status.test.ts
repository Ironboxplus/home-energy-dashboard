import { describe, expect, it } from "vitest";
import { countQualifyingRecordings, decideDailyNarrativeStatus, type PipelineLivenessCheck } from "@/domain/camera/daily-narrative-status";

const HEALTHY: PipelineLivenessCheck = { reachable: true, armed: true, detectorActive: true, alertsActive: true };
const UNREACHABLE: PipelineLivenessCheck = { reachable: false };

function evidence(overrides: { hasAnyRecording?: boolean; alertEventCount?: number; qualifyingRecordingCount?: number }) {
  return { hasAnyRecording: false, alertEventCount: 0, qualifyingRecordingCount: 0, ...overrides };
}

describe("decideDailyNarrativeStatus", () => {
  // --- 2026-09-08 regression #1: the two cells that were wrong once
  // liveness was still missing entirely (Record-on-Detect and Alerts are
  // independent switches). ---

  it("[fixed cell] healthy pipeline + a genuinely quiet day (zero qualifying recordings) is reported, NOT a fault", () => {
    const decision = decideDailyNarrativeStatus(evidence({ qualifyingRecordingCount: 0 }), HEALTHY);
    expect(decision).toEqual({ status: "reported", hasActivity: false });
  });

  it("[fixed cell] unhealthy pipeline + a stray recording is a fault, NOT 'no activity today'", () => {
    const unhealthy: PipelineLivenessCheck = { reachable: true, armed: true, detectorActive: false, alertsActive: true };
    const decision = decideDailyNarrativeStatus(evidence({ hasAnyRecording: true, qualifyingRecordingCount: 0 }), unhealthy);
    expect(decision.status).toBe("fault");
  });

  // --- liveness is authoritative and checked first ---

  it("reports fault when the detection API itself is unreachable, regardless of recording evidence", () => {
    const decision = decideDailyNarrativeStatus(evidence({ hasAnyRecording: true, alertEventCount: 5, qualifyingRecordingCount: 5 }), UNREACHABLE);
    expect(decision).toEqual({ status: "fault", reason: expect.stringContaining("无法连接") });
  });

  it.each([
    { armed: false, detectorActive: true, alertsActive: true, flag: "armed" },
    { armed: true, detectorActive: false, alertsActive: true, flag: "detectorActive" },
    { armed: true, detectorActive: true, alertsActive: false, flag: "alertsActive" },
  ])("reports fault when $flag=false even with real qualifying recordings present", ({ armed, detectorActive, alertsActive, flag }) => {
    const liveness: PipelineLivenessCheck = { reachable: true, armed, detectorActive, alertsActive };
    const decision = decideDailyNarrativeStatus(evidence({ hasAnyRecording: true, qualifyingRecordingCount: 3 }), liveness);
    expect(decision.status).toBe("fault");
    if (decision.status === "fault") {
      expect(decision.reason).toContain(`${flag}=false`);
    }
  });

  // --- 2026-09-08 regression #2 (team-lead's ruling, same day): activity
  // must be driven by qualifyingRecordingCount, NOT alertEventCount --
  // ContainsAlert is throttled by Agent DVR's own 60s alert cooldown,
  // independent of real motion, and systematically under-reports. ---

  it("[fixed cell] a healthy pipeline with a qualifying recording but ZERO alert tags still reports activity (the alert-cooldown case)", () => {
    // Real 2026-09-08 evidence: two visits 25s apart, only one alert-tagged
    // (Agent DVR's Alerts Reset Mode: Interval=60 suppressed the second) --
    // the untagged one is real activity and must not be reported as quiet.
    const decision = decideDailyNarrativeStatus(evidence({ hasAnyRecording: true, alertEventCount: 0, qualifyingRecordingCount: 1 }), HEALTHY);
    expect(decision).toEqual({ status: "reported", hasActivity: true });
  });

  it("a healthy pipeline with real alert tags but zero qualifying-duration recordings is still a quiet day (alertEventCount alone must not drive this)", () => {
    // Not a realistic combination on its own, but pins that the decision
    // reads qualifyingRecordingCount and nothing else once liveness passes.
    const decision = decideDailyNarrativeStatus(evidence({ hasAnyRecording: true, alertEventCount: 4, qualifyingRecordingCount: 0 }), HEALTHY);
    expect(decision).toEqual({ status: "reported", hasActivity: false });
  });

  it("reports a genuine quiet day when the pipeline is healthy and no recording qualified", () => {
    const decision = decideDailyNarrativeStatus(evidence({ hasAnyRecording: true, qualifyingRecordingCount: 0 }), HEALTHY);
    expect(decision).toEqual({ status: "reported", hasActivity: false });
  });

  it("reports activity when the pipeline is healthy and at least one recording qualified", () => {
    const decision = decideDailyNarrativeStatus(evidence({ hasAnyRecording: true, qualifyingRecordingCount: 1 }), HEALTHY);
    expect(decision).toEqual({ status: "reported", hasActivity: true });
  });

  // --- PipelineLivenessCheck's type shape itself is the tolerance for
  // cam-detect's observed transient `alerted:true` blips. ---
  it("PipelineLivenessCheck has no slot for momentary detected/alerted fields (a transient blip cannot influence the decision)", () => {
    const healthyKeys = Object.keys(HEALTHY).sort();
    expect(healthyKeys).toEqual(["alertsActive", "armed", "detectorActive", "reachable"]);
    expect(healthyKeys).not.toContain("alerted");
    expect(healthyKeys).not.toContain("detected");
  });
});

describe("countQualifyingRecordings", () => {
  // Real minrecordtime on the machine today is 15; the threshold is
  // minRecordTimeSeconds - 1 = 14 (truncation margin, PLAN_CAMERA.md §2.3).

  it("includes a 15s segment (the real shortest qualifying clip observed) at minrecordtime=15", () => {
    expect(countQualifyingRecordings([15], 15)).toBe(1);
  });

  it("[boundary] includes a 14s segment at minrecordtime=15 -- the whole reason for the -1 margin", () => {
    expect(countQualifyingRecordings([14], 15)).toBe(1);
  });

  it("[boundary] excludes a 13s segment at minrecordtime=15", () => {
    expect(countQualifyingRecordings([13], 15)).toBe(0);
  });

  it("excludes the two known manual-test artifacts (6s and 3s) at minrecordtime=15", () => {
    expect(countQualifyingRecordings([6, 3], 15)).toBe(0);
  });

  it("counts every qualifying segment in a mixed real-shaped day", () => {
    // Mirrors the real 2026-09-08 six-recording sample's durations.
    expect(countQualifyingRecordings([16, 19, 18, 15, 16, 30], 15)).toBe(6);
  });

  it("a day with no segments at all qualifies zero", () => {
    expect(countQualifyingRecordings([], 15)).toBe(0);
  });

  it("respects a different real minRecordTimeSeconds (not hardcoded to 15)", () => {
    expect(countQualifyingRecordings([59], 60)).toBe(1); // 59 >= 60-1
    expect(countQualifyingRecordings([58], 60)).toBe(0);
  });
});
