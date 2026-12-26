"use client";

import { z } from "zod";
import type { CameraReadStatus } from "@/domain/camera/day-narrative-presentation";

/**
 * Shared client-side read helper for every /api/v1/camera/* GET this app's
 * client code calls. use-camera-timeline.ts (the detail dialog's timeline)
 * and use-camera-daily-headline.ts (the home card's own daily-narrative
 * read, PLAN_CAMERA.md §5.1) both need the exact same 401/403 ->
 * "unauthorized", any other non-2xx or network failure -> "unavailable"
 * mapping -- writing it twice would let the two silently drift on what
 * counts as which. See domain/camera/day-narrative-presentation.ts's
 * presentCameraPanel for why "unauthorized" carries no data at all rather
 * than a value to fall back on.
 */
export type CameraRead<T> = { readonly status: CameraReadStatus; readonly data: T | null };

export async function readCameraJson<T>(url: string, parse: (payload: unknown) => T): Promise<CameraRead<T>> {
  try {
    const response = await fetch(url, { headers: { accept: "application/json" }, cache: "no-store" });
    // 401/403 is not a data problem and never becomes one: it says this device
    // has not been approved yet (§7.3). Callers turn this into either a single
    // 「等待授权」 panel (presentCameraPanel) or, on the home card, no line at
    // all -- never a guessed value.
    if (response.status === 401 || response.status === 403) return { status: "unauthorized", data: null };
    if (!response.ok) return { status: "unavailable", data: null };
    return { status: "ok", data: parse(await response.json()) };
  } catch {
    // Network failure and a payload that does not match its contract are both
    // "authorized but unreadable" -- neither is evidence about the household.
    return { status: "unavailable", data: null };
  }
}

/**
 * The daily row, read with a LOOSER schema than contracts/camera-narrative.ts
 * defines, on purpose. That contract's superRefine rejects a 'fault' row
 * whose summary is missing -- correct at ingest, where the writer can be told
 * to fix it, and correct in the service, which parses before it answers.
 * Applying it a third time on the client would convert a reportable fault
 * into "暂时读不到这一天的记录", i.e. downgrade the one state that must never
 * be softened. The client's job is to display honestly what came back, not
 * to re-adjudicate a contract already enforced at both ends.
 */
export const dailyNarrativeReadSchema = z.object({
  narrative: z
    .object({
      status: z.enum(["reported", "fault"]),
      summary: z.string().nullable().catch(null),
    })
    .loose()
    .nullable(),
});
