import * as React from "react";
import { createRoot } from "react-dom/client";
import { CameraDayCard, CameraDayPager } from "@/features/camera/components/camera-timeline";
import { DaySessionProvider, type DaySession } from "@/features/camera/day-session";
import type { TimelineEntry } from "@/domain/camera/timeline-coverage";
import type { CameraTimelineDay } from "@/features/camera/use-camera-timeline";
import type { StreamPlayRequest } from "@/domain/opera/protocol";
import { Badge } from "@/components/ui/badge";

declare global {
  interface Window {
    cameraControlsTest: { requests: StreamPlayRequest[]; seconds: number; respond: ((response:"frame"|"timeout"|"io")=>void)|null };
  }
}
window.cameraControlsTest = { requests: [], seconds: 0, respond:null };
const start = new Date(2026, 9, 12, 8).getTime();
const visits = [0, 20, 40].map((minutes): Extract<TimelineEntry, { kind: "recorded" }> => ({
  kind: "recorded", start: start + minutes * 60_000, end: start + (minutes + 10) * 60_000,
  narration: "described", sentences: ["有人经过院子。"], segmentCount: 1,
}));
const session = {
  entries: visits.map((visit) => ({ key: `rec:${new Date(visit.start).toISOString()}`, kind: "media", startMs: visit.start, durationMs: visit.end - visit.start })),
} as unknown as NonNullable<DaySession["session"]>;
const handle: DaySession = { status: "ready", session, image: async () => null, peek: () => null, retry: () => {} };
const day: CameraTimelineDay = {
  dateKey: "2026-10-12", label: "今天", range: { start, end: start + 50 * 60_000 }, recordingRatio: 0.268,
  entries: visits, marks: [], eventLog: [],
  narrative: { state: "unavailable", headline: "暂无汇总", detail: null, emphasis: "muted", absenceIsMeaningful: false },
};
function Fixture() {
  const label = new URLSearchParams(location.search).get("label") ?? "今天";
  return <main style={{ maxWidth: 600, margin: "auto", padding: 12 }}>
    <div style={{ display: "flex", alignItems: "center", marginBottom: 8 }} data-testid="badge-samples">
      <Badge variant="success">在线</Badge><Badge variant="warning">数据延迟</Badge>
    </div>
    <DaySessionProvider value={handle}>
      <CameraDayCard day={day} summaryDay={day} visits={visits} onPlayingChange={() => {}} narrationAvailable
        marks={[]} jump={null} onJumpHandled={() => {}} reducedMotion
        dayPager={<CameraDayPager label={label} current={new Date(start)} hasOlder hasNewer={false} loadingDirection={null}
          onOlder={() => {}} onNewer={() => {}} onPick={() => {}} />} />
    </DaySessionProvider>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
