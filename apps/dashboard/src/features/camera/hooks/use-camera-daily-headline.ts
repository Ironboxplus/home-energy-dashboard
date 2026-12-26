"use client";

import * as React from "react";
import { presentDayNarrative, type DailyNarrativeRow, type DayNarrativePresentation } from "@/domain/camera/day-narrative-presentation";
import { dailyNarrativeReadSchema, readCameraJson } from "@/features/camera/camera-read";
import { useCameraAccessVersion } from "@/features/camera/camera-access-signal";

// PLAN_CAMERA.md §2.2: object 2 is the camera (object 1 is the mic-only
// device), matching use-camera-timeline.ts's own constant.
const CAMERA_OBJECT_ID = 2;

/** Local-time day key (YYYY-MM-DD), matching the date the nightly batch
 * writes under -- same rule as use-camera-timeline.ts's localDateKey. */
function localDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * PLAN_CAMERA.md §5.1: "卡片正文一句话" -- the home card's OWN read of
 * yesterday's completed narrative, independent of the detail dialog's useCameraTimeline
 * (which only runs once `active`, per PLAN_CAMERA.md §1.1's "点开卡片才起预览").
 * That gate exists to keep the home screen from opening a live WebRTC session
 * before the card is opened; a single small GET behind the SAME
 * requireCameraAccess check the snapshot cover already makes unconditionally
 * on every render (camera-snapshot-cover.tsx's own `<img src="/api/v1/camera/
 * snapshot">`) is not that, and gating this one the same way would leave the
 * one thing PLAN_CAMERA.md §5.1 actually asks for -- a sentence visible
 * without opening anything -- undelivered, which is the exact gap this hook
 * exists to close.
 *
 * Deliberately NOT routed through the public, unauthenticated dashboard
 * snapshot (contracts/dashboard.ts / GET /api/v1/dashboard): that response is
 * served to anyone, by design (server/http/camera-access.ts's own comment:
 * "the energy dashboard stays public-read ... only the camera ... endpoints
 * get locked", recording the exact 2026-09-08 incident where real household
 * narrative leaked onto the open internet through a camera route that had no
 * guard). Folding a real narrative sentence into that same public response
 * would reopen that hole through a new door. This hook instead calls
 * /api/v1/camera/narrative/daily directly, which requireCameraAccess already
 * gates -- an unapproved device gets a 401 here exactly as it does for the
 * snapshot image, and never sees a real sentence.
 *
 * Returns null while unauthorized, while still loading, or on any read
 * failure the caller cannot yet explain -- the card has nothing honest to say
 * in any of those cases, and PLAN_CAMERA.md §7.2's "等待授权" belongs to the
 * dialog (presentCameraPanel), not a second, unexplained line on the home
 * screen. `refreshKey` should be the same value driving the snapshot cover's
 * own `cacheBust` (dashboard-overview.tsx's `current.generated_at`) so this
 * re-checks on the same cadence the rest of the page refreshes on, no more
 * and no less -- the same discipline camera-snapshot-cover.tsx's own doc
 * comment states for the image.
 */
export function useCameraDailyHeadline(refreshKey: string): DayNarrativePresentation | null {
  const [presentation, setPresentation] = React.useState<DayNarrativePresentation | null>(null);
  // Returns nothing while unauthorized; re-read once the password is entered in
  // the detail dialog's live preview (camera-access-signal.ts).
  const accessVersion = useCameraAccessVersion();

  React.useEffect(() => {
    let cancelled = false;
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const dateKey = localDateKey(yesterday);

    void (async () => {
      const read = await readCameraJson(`/api/v1/camera/narrative/daily?object_id=${CAMERA_OBJECT_ID}&date=${dateKey}`, (payload) => {
        const parsed = dailyNarrativeReadSchema.parse(payload).narrative;
        return parsed === null ? null : ({ status: parsed.status, summary: parsed.summary } satisfies DailyNarrativeRow);
      });
      if (cancelled) return;
      if (read.status === "unauthorized") {
        setPresentation(null);
        return;
      }
      setPresentation(presentDayNarrative(read.status === "ok" ? { outcome: "loaded", row: read.data } : { outcome: "unavailable" }, false));
    })();

    return () => { cancelled = true; };
  }, [refreshKey, accessVersion]);

  return presentation;
}
