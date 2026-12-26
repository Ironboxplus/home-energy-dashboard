"use client";

import * as React from "react";
import { CameraPlaybackPlayer } from "@/features/camera/components/camera-playback-player";
import { CameraDayCard } from "@/features/camera/components/camera-timeline";
import type { CameraTimelineDay } from "@/features/camera/use-camera-timeline";
import type { TimelineEntry } from "@/domain/camera/timeline-coverage";
import { cameraDetectionMarkListSchema, type CameraDetectionMark } from "@/contracts/camera-detections";
import { groupSegmentsIntoVisits } from "@/domain/camera/visit-grouping";
import { DaySessionProvider, useDaySessionHost } from "@/features/camera/day-session";

type Span = { readonly start: number; readonly end: number };

/** ?start= is the moment to begin at; ?from=&to= name the loaded day (an hour either side of start when absent); ?card=1 hosts the player in the timeline's own day card. */
export function PlaybackSpeedHarness() {
  const [day, setDay] = React.useState<{ visits: Span[]; start: number; range: Span } | null>(null);
  const [focus, setFocus] = React.useState<number | null>(null);
  const [card, setCard] = React.useState(false);
  const [marks, setMarks] = React.useState<readonly CameraDetectionMark[]>([]);
  React.useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const start = Date.parse(params.get("start") ?? "");
    const from = Date.parse(params.get("from") ?? "") || start - 3_600_000;
    const to = Date.parse(params.get("to") ?? "") || start + 3_600_000;
    setCard(params.get("card") === "1");
    const query = `start=${encodeURIComponent(new Date(from).toISOString())}&end=${encodeURIComponent(new Date(to).toISOString())}`;
    void fetch(`/api/v1/camera/detections?object_id=2&${query}`, { cache: "no-store" })
      .then((response) => response.json())
      .then((body: { marks: unknown }) => setMarks(cameraDetectionMarkListSchema.parse(body.marks)), () => undefined);
    void fetch(`/api/v1/camera/recordings?${query}`, { cache: "no-store" })
      .then((response) => response.json() as Promise<{ segments: Array<{ start: string; end: string }> }>)
      .then((body) => {
        const visits = groupSegmentsIntoVisits(body.segments.map((segment) => ({ start: Date.parse(segment.start), end: Date.parse(segment.end) }))).map((visit) => ({ start: visit.start, end: visit.end }));
        setDay({ visits, start, range: { start: from, end: to } });
        setFocus(visits.find((visit) => start >= visit.start && start < visit.end)?.start ?? null);
      });
  }, []);
  const handle = useDaySessionHost(day?.range ?? null);
  const origin = day?.visits.find((visit) => day.start >= visit.start && day.start < visit.end) ?? null;
  if (!day || !origin) return <p className="p-4">loading</p>;
  if (card) {
    const entries = day.visits.map((visit, at): TimelineEntry => ({ kind: "recorded", start: visit.start, end: visit.end, narration: "described", sentences: [`第 ${at + 1} 次来访的描述`], segmentCount: 1 }));
    const cardDay: CameraTimelineDay = {
      recordingRatio: null,
      dateKey: "2026-10-09",
      label: "10月9日",
      range: day.range,
      narrative: { state: "unavailable", headline: "（测试页）", detail: null, emphasis: "muted", absenceIsMeaningful: false },
      entries,
      eventLog: [],
      marks: [],
    };
    return (
      <main className="mx-auto max-w-xl px-3 py-4">
        <DaySessionProvider value={handle}>
          <CameraDayCard
            day={cardDay}
            summaryDay={cardDay}
            visits={entries.filter((entry): entry is Extract<TimelineEntry, { kind: "recorded" }> => entry.kind === "recorded")}
            onPlayingChange={() => undefined}
            narrationAvailable
            dayPager={null}
            marks={[]}
            jump={null}
            onJumpHandled={() => undefined}
            reducedMotion
          />
        </DaySessionProvider>
      </main>
    );
  }
  return (
    <main className="mx-auto max-w-xl px-3 py-4">
      <p data-testid="visit-focus" data-focus={focus === null ? "" : new Date(focus).toISOString()} className="mb-2 text-xs">focus: {focus === null ? "-" : new Date(focus).toISOString()}</p>
      <DaySessionProvider value={handle}>
        <CameraPlaybackPlayer visit={origin} visits={day.visits} startAtMs={day.start} reducedMotion onClose={() => undefined} onVisitChange={setFocus} marks={marks} />
      </DaySessionProvider>
    </main>
  );
}
