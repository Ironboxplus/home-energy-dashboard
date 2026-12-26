import type { PipelineTone } from "@/domain/camera/qwen-status-presentation";
import { cn } from "@/lib/cn";

const TONE_CLASS: Record<PipelineTone, string> = {
  working: "bg-[var(--camera-ink)] motion-safe:animate-pulse",
  ok: "bg-[var(--success-ink)]",
  warn: "bg-[var(--warning-ink)]",
  off: "bg-[var(--muted)] opacity-50",
};

/**
 * One background worker's state as a small dot beside the camera status text
 * (Qwen, YOLO). The meaning is in the label, never in the colour alone; the
 * dot is a picture of it.
 */
export function PipelineDot({ name, tone, state, label, testId }: {
  name: string;
  tone: PipelineTone;
  state: string;
  /** The full sentence, for the tooltip and the screen reader. */
  label: string;
  testId: string;
}) {
  return (
    <span role="img" data-testid={testId} data-state={state} data-tone={tone} aria-label={label} title={label} data-name={name}
      className={cn("ml-1.5 inline-block size-2 shrink-0 rounded-full", TONE_CLASS[tone])} />
  );
}
