"use client";

import * as React from "react";
import { Eye, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { CameraDetectionMark } from "@/contracts/camera-detections";
import { markClock } from "@/domain/camera/detection-marks";
import type { DetectionBadgePresentation } from "@/domain/camera/detection-status-presentation";

/**
 * The YOLO block of the camera status sheet: what the marker is doing, how far
 * the catch-up has got, and today's marks. A mark in the list jumps to that
 * moment, the same way a toast does. Text is text-base and wraps; nothing is
 * clipped.
 */
export function YoloPanelBody({ presentation, todayMarks, onJump }: {
  presentation: DetectionBadgePresentation;
  /** Today's marks, or null when they have not been read yet. */
  todayMarks: readonly CameraDetectionMark[] | null;
  onJump: (mark: CameraDetectionMark) => void;
}) {
  const working = presentation.state === "running" || presentation.state === "backlog";
  const ordered = todayMarks ? [...todayMarks].sort((left, right) => Date.parse(right.start) - Date.parse(left.start)) : null;
  return (
    <div data-testid="camera-yolo-panel" className="space-y-2">
      <p data-testid="camera-yolo-state" data-state={presentation.state} className="flex items-center text-base font-semibold text-[var(--camera-ink)]">
        {working ? <Loader2 className="mr-1.5 size-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" /> : <Eye className="mr-1.5 size-4 shrink-0" aria-hidden="true" />}
        <span data-testid="camera-yolo-label">{presentation.label}</span>
      </p>
      <p data-testid="camera-yolo-detail" className="text-base leading-relaxed text-[var(--foreground)]">{presentation.detail}</p>
      <p data-testid="camera-yolo-count" className="text-base font-semibold tabular-nums">{presentation.marksText ?? "今天的记录还没读到"}</p>
      {ordered && ordered.length > 0 ? (
        <ul data-testid="camera-yolo-marks" className="max-h-72 space-y-1.5 overflow-y-auto overscroll-contain">
          {ordered.map((mark) => (
            <li key={mark.start}>
              <Button type="button" variant="outline" data-testid="camera-yolo-mark" data-start={mark.start} onClick={() => onJump(mark)}
                className="h-auto min-h-12 w-full justify-start whitespace-normal rounded-[14px] px-3 py-2 text-left text-base">
                <span className="font-bold tabular-nums">{markClock(mark.start)}</span>
                <span className="ml-2">{mark.reason}</span>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
