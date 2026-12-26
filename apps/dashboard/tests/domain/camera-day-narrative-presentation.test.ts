import { describe, expect, it } from "vitest";
import { presentCameraPanel, presentDayNarrative, presentTimelineEntry, type DayNarrativeState } from "@/domain/camera/day-narrative-presentation";

// Invented text only. Real narrative sentences describe the household and are
// kept out of the repository entirely (PLAN_CAMERA.md §5.2).
const FAKE_SUMMARY = "测试用占位描述";
const FAKE_FAULT_REASON = "测试用占位故障原因";

describe("presentDayNarrative", () => {
  it("shows the model's own sentence for an ordinary reported day", () => {
    const presentation = presentDayNarrative({ outcome: "loaded", row: { status: "reported", summary: FAKE_SUMMARY } }, true);
    expect(presentation.state).toBe("reported");
    expect(presentation.headline).toBe(FAKE_SUMMARY);
    expect(presentation.absenceIsMeaningful).toBe(true);
  });

  it("hands a multi-line summary on exactly as written, so the card can show its lines", () => {
    // The H2 day summary (docs/plans/PLAN-2026-11-07-daily-summary-h2-rollout.md) is several lines:
    // 做了什么 per time block, then 和平时比. The components render the newlines (whitespace-pre-line).
    const summary = "做了什么：\n08:12 搬运货物并清扫院子\n15:10–19:41 整理蔬菜\n和平时比：没有明显不同。";
    const presentation = presentDayNarrative({ outcome: "loaded", row: { status: "reported", summary } }, true);
    expect(presentation.headline).toBe(summary);
    expect(presentation.headline.split("\n")).toHaveLength(4);
  });

  it("says so out loud when a reported row carries no sentence, instead of rendering blank", () => {
    // contracts/camera-narrative.ts only forces a summary on 'fault' rows, so
    // this row is schema-valid; a blank line here would look exactly like a
    // quiet day the row never claimed.
    const presentation = presentDayNarrative({ outcome: "loaded", row: { status: "reported", summary: null } }, true);
    expect(presentation.state).toBe("reported-without-summary");
    expect(presentation.headline.length).toBeGreaterThan(0);
    // The pipeline was still healthy -- only the words are missing.
    expect(presentation.absenceIsMeaningful).toBe(true);
  });

  it("puts a fault in plain language and keeps the real reason underneath", () => {
    const presentation = presentDayNarrative({ outcome: "loaded", row: { status: "fault", summary: FAKE_FAULT_REASON } }, true);
    expect(presentation.state).toBe("fault");
    expect(presentation.detail).toBe(FAKE_FAULT_REASON);
    expect(presentation.emphasis).toBe("alert");
    expect(presentation.absenceIsMeaningful).toBe(false);
  });

  it("still reports a fault that arrived without its reason", () => {
    const presentation = presentDayNarrative({ outcome: "loaded", row: { status: "fault", summary: null } }, true);
    expect(presentation.state).toBe("fault");
    expect(presentation.detail).not.toBeNull();
    expect(presentation.absenceIsMeaningful).toBe(false);
  });

  it("promises tonight's summary only for today, never for a day that is already over", () => {
    const today = presentDayNarrative({ outcome: "loaded", row: null }, true);
    const past = presentDayNarrative({ outcome: "loaded", row: null }, false);
    expect(today.state).toBe("not-generated");
    expect(past.state).toBe("not-generated");
    expect(today.headline).not.toBe(past.headline);
    expect(today.absenceIsMeaningful).toBe(false);
    expect(past.absenceIsMeaningful).toBe(false);
  });

  it("separates 'cannot read it' from 'it says the day was quiet'", () => {
    const presentation = presentDayNarrative({ outcome: "unavailable" }, true);
    expect(presentation.state).toBe("unavailable");
    expect(presentation.absenceIsMeaningful).toBe(false);
  });

  it("gives every state a non-empty headline and a distinct one", () => {
    const headlines = new Map<DayNarrativeState, string>();
    for (const presentation of [
      presentDayNarrative({ outcome: "loaded", row: { status: "reported", summary: FAKE_SUMMARY } }, true),
      presentDayNarrative({ outcome: "loaded", row: { status: "reported", summary: null } }, true),
      presentDayNarrative({ outcome: "loaded", row: { status: "fault", summary: FAKE_FAULT_REASON } }, true),
      presentDayNarrative({ outcome: "loaded", row: null }, true),
      presentDayNarrative({ outcome: "unavailable" }, true),
    ]) {
      expect(presentation.headline.trim().length).toBeGreaterThan(0);
      headlines.set(presentation.state, presentation.headline);
    }
    expect(headlines.size).toBe(5);
    expect(new Set(headlines.values()).size).toBe(5);
  });

  it("treats only a healthy reported day as one whose empty stretches mean anything", () => {
    const meaningful = [
      presentDayNarrative({ outcome: "loaded", row: { status: "reported", summary: FAKE_SUMMARY } }, true),
      presentDayNarrative({ outcome: "loaded", row: { status: "reported", summary: null } }, true),
    ];
    const notMeaningful = [
      presentDayNarrative({ outcome: "loaded", row: { status: "fault", summary: FAKE_FAULT_REASON } }, true),
      presentDayNarrative({ outcome: "loaded", row: null }, true),
      presentDayNarrative({ outcome: "unavailable" }, true),
    ];
    expect(meaningful.every((presentation) => presentation.absenceIsMeaningful)).toBe(true);
    expect(notMeaningful.some((presentation) => presentation.absenceIsMeaningful)).toBe(false);
  });
});

describe("presentCameraPanel", () => {
  it("hides the timeline entirely when the device has not been approved", () => {
    const presentation = presentCameraPanel(["unauthorized", "unauthorized"]);
    expect(presentation.access).toBe("awaiting-approval");
    expect(presentation.showTimeline).toBe(false);
  });

  it("treats a single 401 among several reads as a statement about the device", () => {
    // §7.3: one credential, one check point, all four camera endpoints.
    expect(presentCameraPanel(["ok", "unauthorized"]).access).toBe("awaiting-approval");
  });

  it("never asks the reader to type anything or to check their network", () => {
    // §7.2 retired "请确认在家中 Wi-Fi 下查看"; §7.3's whole point is that this
    // device is never asked for input by anyone.
    const presentation = presentCameraPanel(["unauthorized"]);
    const copy = presentation.access === "awaiting-approval" ? `${presentation.headline}${presentation.detail}` : "";
    for (const forbidden of ["密码", "Wi-Fi", "WiFi", "无线", "网络", "路由", "输入", "登录", "重试"]) {
      expect(copy).not.toContain(forbidden);
    }
  });

  it("keeps the timeline when reads merely failed -- authorized but unreadable is not unapproved", () => {
    const presentation = presentCameraPanel(["unavailable", "ok"]);
    expect(presentation.access).toBe("ready");
    expect(presentation.showTimeline).toBe(true);
  });

  it("is ready when nothing failed", () => {
    expect(presentCameraPanel(["ok", "ok"]).access).toBe("ready");
  });
});

describe("presentTimelineEntry", () => {
  const span = { start: 1_757_000_000_000, end: 1_757_000_060_000 };

  it("shows the model sentences verbatim for a described recording", () => {
    const presentation = presentTimelineEntry({ kind: "recorded", ...span, segmentCount: 1, narration: "described", sentences: [FAKE_SUMMARY] }, true);
    expect(presentation.sentences).toEqual([FAKE_SUMMARY]);
    expect(presentation.note).toBeNull();
  });

  it("separates a model that declined, a batch that has not run, and descriptions we could not read", () => {
    const declined = presentTimelineEntry({ kind: "recorded", ...span, segmentCount: 1, narration: "declined", sentences: [] }, true);
    const pending = presentTimelineEntry({ kind: "recorded", ...span, segmentCount: 1, narration: "pending", sentences: [] }, true);
    // Same domain entry, but the narrative endpoint failed -- claiming the
    // batch has not run would be asserting something we cannot see.
    const unreadable = presentTimelineEntry({ kind: "recorded", ...span, segmentCount: 1, narration: "pending", sentences: [] }, false);
    const notes = [declined.note, pending.note, unreadable.note];
    expect(notes.every((note) => note !== null && note.length > 0)).toBe(true);
    expect(new Set(notes).size).toBe(3);
  });

  it("gives every absence and every unknown reason its own wording", () => {
    const notes = [
      presentTimelineEntry({ kind: "no-recording", ...span }, true).note,
      presentTimelineEntry({ kind: "unknown", ...span, reason: "index-unavailable" }, true).note,
      presentTimelineEntry({ kind: "unknown", ...span, reason: "outside-index-coverage" }, true).note,
      presentTimelineEntry({ kind: "unknown", ...span, reason: "pipeline-fault" }, true).note,
    ];
    expect(notes.every((note) => note !== null && note.length > 0)).toBe(true);
    expect(new Set(notes).size).toBe(4);
  });

  // PLAN_LIVE_NARRATION.md §3.5: "只给图形" -- neither state gets note text,
  // since what tells them apart is drawn, not written.
  it("gives 'describing' and 'queued' no note text at all -- the graphics carry the meaning", () => {
    const describing = presentTimelineEntry({ kind: "recorded", ...span, segmentCount: 1, narration: "describing", sentences: [] }, true);
    const queued = presentTimelineEntry({ kind: "recorded", ...span, segmentCount: 1, narration: "pending", sentences: [], queued: true }, true);
    expect(describing.note).toBeNull();
    expect(describing.sentences).toEqual([]);
    expect(queued.note).toBeNull();
    expect(queued.sentences).toEqual([]);
  });

  it("regression: an ordinary pending entry (no live-status) keeps its old copy unchanged", () => {
    const pending = presentTimelineEntry({ kind: "recorded", ...span, segmentCount: 1, narration: "pending", sentences: [] }, true);
    expect(pending.note).toBe("这段录像的描述还没有生成。");
  });

  it("never lets an unknown stretch read like a confirmed empty one", () => {
    // The single rule this whole module exists for: "we could not tell" must
    // not be phrased as "nothing happened".
    const confirmed = presentTimelineEntry({ kind: "no-recording", ...span }, true).note ?? "";
    for (const reason of ["index-unavailable", "outside-index-coverage", "pipeline-fault"] as const) {
      const unknown = presentTimelineEntry({ kind: "unknown", ...span, reason }, true).note ?? "";
      expect(unknown).not.toBe(confirmed);
      expect(unknown).toContain("无法确认");
      expect(confirmed).not.toContain("无法确认");
    }
  });
});
