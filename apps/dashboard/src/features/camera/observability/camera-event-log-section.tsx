"use client";

import * as React from "react";
import { ChevronDown } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type { CameraEventLogRow } from "@/domain/camera/camera-event-log";
import { formatEntryClock } from "@/features/camera/components/camera-timeline";
import { getCameraEventLogSnapshot, subscribeCameraEventLog } from "@/features/camera/observability/camera-event-log-store";

function formatDurationSeconds(durationSeconds: number): string {
  if (durationSeconds < 60) return `${durationSeconds}秒`;
  const minutes = Math.floor(durationSeconds / 60);
  const seconds = durationSeconds % 60;
  return seconds === 0 ? `${minutes}分钟` : `${minutes}分${seconds}秒`;
}

/** A tag that was never collected reads "—", never "否". */
function formatTag(value: boolean | null): string {
  if (value === null) return "—";
  return value ? "是" : "否";
}

/**
 * F5: Agent DVR's own raw per-segment record, for whoever administers the
 * system. Collapsed by default, one section for the whole loaded window.
 * Lives in the badge's panel with the rest of the technical detail; the days
 * are the ones the timeline already loaded (camera-event-log-store.ts).
 */
export function CameraEventLogSection() {
  const days = React.useSyncExternalStore(subscribeCameraEventLog, getCameraEventLogSnapshot, getCameraEventLogSnapshot);
  const daysWithRows = days.filter((day) => day.eventLog.length > 0);
  return (
    <Collapsible data-testid="camera-event-log">
      <CollapsibleTrigger className="group flex min-h-12 w-full items-center justify-between gap-2 rounded-[20px] border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-left outline-none hover:bg-[var(--surface-muted)] focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]">
        <span className="min-w-0 text-base font-semibold text-[var(--muted)]">查看原始录像标记（管理用）</span>
        <ChevronDown className="size-4 shrink-0 text-[var(--muted)] transition-transform duration-200 group-data-panel-open:rotate-180" aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-3 px-1 pt-3">
        <p className="text-sm leading-relaxed text-[var(--muted)]">
          以下是摄像头系统（Agent DVR）自己给每段录像打的原始标记，用于核对录像系统本身，不代表当天发生了多少次事情：警报标记之间有 60 秒冷却，相近的两次活动可能只有一次被标记，「否」不代表那段时间没有动静。
        </p>
        {daysWithRows.length === 0 ? (
          <p className="text-sm text-[var(--muted)]">这段时间没有可显示的录像标记。</p>
        ) : (
          daysWithRows.map((day) => (
            <div key={day.dateKey}>
              <h4 className="text-sm font-semibold text-[var(--muted)]">{day.label}</h4>
              <ul className="mt-1 space-y-1">
                {day.eventLog.map((row) => <CameraEventLogRowItem key={`${row.start}-${row.end}`} row={row} />)}
              </ul>
            </div>
          ))
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

function CameraEventLogRowItem({ row }: { row: CameraEventLogRow }) {
  return (
    <li
      data-testid="camera-event-log-row"
      data-contains-alert={row.containsAlert === null ? "unknown" : String(row.containsAlert)}
      data-contains-ai-alert={row.containsAiAlert === null ? "unknown" : String(row.containsAiAlert)}
      className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-t border-[var(--border)] pt-1 text-sm first:border-t-0 first:pt-0"
    >
      <span className="font-semibold tabular-nums text-[var(--foreground)]">{formatEntryClock(row)}</span>
      <span className="text-[var(--muted)]">时长 {formatDurationSeconds(row.durationSeconds)}</span>
      <span className="text-[var(--muted)]">警报={formatTag(row.containsAlert)}</span>
      <span className="text-[var(--muted)]">AI警报={formatTag(row.containsAiAlert)}</span>
    </li>
  );
}
