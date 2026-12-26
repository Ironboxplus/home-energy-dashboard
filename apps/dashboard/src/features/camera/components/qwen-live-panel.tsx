"use client";

import * as React from "react";
import { CalendarDays, CircleCheck, CircleX, Cloud, Combine, Cpu, Film, Gauge, Hourglass, Images, Loader2, Pause, Send, Sparkles, Timer } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { Button } from "@/components/ui/button";
import type { CameraNarrativeStreamRequest } from "@/contracts/camera-narrative";
import type { QwenBadgePresentation } from "@/domain/camera/qwen-status-presentation";
import { budgetWaitSeconds, firstTokenSeconds, isActiveRequest, outputTokensPerSecond } from "@/domain/camera/narrative-stream";
import type { NarrativeLiveStream } from "@/features/camera/use-narrative-live-stream";
import { cn } from "@/lib/cn";

const STATE_ICON = {
  waiting: { Icon: Hourglass, label: "排队等额度", className: "text-[var(--muted)]" },
  sent: { Icon: Send, label: "已发送，模型在看画面", className: "text-[var(--camera-ink)]" },
  streaming: { Icon: Loader2, label: "正在输出", className: "text-[var(--camera-ink)] motion-safe:animate-spin" },
  done: { Icon: CircleCheck, label: "完成", className: "text-[var(--success-ink)]" },
  failed: { Icon: CircleX, label: "失败", className: "text-[var(--danger-ink)]" },
} as const;

const KIND = {
  segment: { Icon: Film, label: "描述一段录像" },
  merge: { Icon: Combine, label: "合并整次来访" },
  daily: { Icon: CalendarDays, label: "写一天的汇总" },
} as const;

const SUBJECT_FORMAT = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

function seconds(value: number | null): string | null {
  return value === null ? null : `${value.toLocaleString("zh-CN", { maximumFractionDigits: value < 10 ? 1 : 0 })} 秒`;
}

function average(values: readonly (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length > 0 ? present.reduce((sum, value) => sum + value, 0) / present.length : null;
}

/** A small icon + value, its meaning in the tooltip rather than a caption. */
function Metric({ icon: Icon, value, title, testId }: { icon: typeof Gauge; value: string | null; title: string; testId: string }) {
  if (value === null) return null;
  return (
    <span data-testid={testId} title={title} aria-label={`${title} ${value}`} className="inline-flex items-center gap-0.5 tabular-nums text-[var(--muted)]">
      <Icon className="size-3" aria-hidden="true" />
      {value}
    </span>
  );
}

function RequestRow({ request, onJump, reducedMotion }: { request: CameraNarrativeStreamRequest; onJump: (date: Date) => void; reducedMotion: boolean }) {
  const state = STATE_ICON[request.state];
  const kind = KIND[request.kind];
  const speed = outputTokensPerSecond(request);
  const subject = request.subject_start ? new Date(request.subject_start) : null;
  const tokens = request.prompt_tokens !== null && request.completion_tokens !== null
    ? `${(request.prompt_tokens / 1000).toLocaleString("zh-CN", { maximumFractionDigits: 1 })}k → ${request.completion_tokens}`
    : null;
  const body = (
    <>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
        <state.Icon className={cn("size-3.5 shrink-0", state.className)} aria-label={state.label} />
        <kind.Icon className="size-3.5 shrink-0 text-[var(--muted)]" aria-label={kind.label} />
        {subject ? <span className="font-semibold tabular-nums">{SUBJECT_FORMAT.format(subject)}</span> : null}
        {request.frames > 0 ? <Metric icon={Images} value={`${request.frames}`} title="帧数" testId="qwen-live-frames" /> : null}
        <Metric icon={Hourglass} value={seconds(budgetWaitSeconds(request))} title="排队等额度" testId="qwen-live-wait" />
        <Metric icon={Timer} value={seconds(firstTokenSeconds(request))} title="首字用时" testId="qwen-live-ttft" />
        <Metric icon={Gauge} value={speed === null ? null : `${speed.toLocaleString("zh-CN", { maximumFractionDigits: 0 })} tok/s`} title="输出速度" testId="qwen-live-speed" />
        <Metric icon={Combine} value={tokens} title="输入 → 输出 token" testId="qwen-live-tokens" />
      </span>
      <span data-testid="qwen-live-text" className={cn("block text-sm leading-relaxed", request.state === "failed" && "text-[var(--danger-ink)]")}>
        {request.text}
        {request.state === "streaming" ? (
          <motion.span aria-hidden="true" className="ml-0.5 inline-block h-[1em] w-[2px] translate-y-[2px] bg-[var(--camera-ink)]"
            animate={reducedMotion ? undefined : { opacity: [1, 0, 1] }} transition={{ duration: 1, repeat: Infinity }} />
        ) : null}
        {request.state === "waiting" || request.state === "sent" ? <span className="text-[var(--muted)]">…</span> : null}
      </span>
    </>
  );
  return (
    <motion.li layout={!reducedMotion} data-testid="qwen-live-request" data-state={request.state} data-kind={request.kind}
      initial={reducedMotion ? false : { opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
      className={cn("rounded-[14px] bg-[var(--surface)]", !isActiveRequest(request) && "opacity-80")}>
      {subject ? (
        <Button type="button" variant="ghost" onClick={() => onJump(subject)} title="跳到这一天"
          className="block h-auto w-full space-y-1 whitespace-normal rounded-[14px] px-3 py-2 text-left text-sm font-normal">
          {body}
        </Button>
      ) : (
        <div className="space-y-1 px-3 py-2">{body}</div>
      )}
    </motion.li>
  );
}

/**
 * The Qwen block of the camera status sheet: its status line, then every
 * request on `.11` with its answer as it streams, how long it queued for the TPM budget, its time to first token
 * and its output speed. A request about a recording jumps to that day.
 */
export function QwenPanel({ presentation, stream, onJump, reducedMotion }: {
  presentation: QwenBadgePresentation;
  stream: NarrativeLiveStream;
  onJump: (date: Date) => void;
  reducedMotion: boolean;
}) {
  const { speed } = presentation;
  const SpeedIcon = speed?.backend === "cloud" ? Cloud : Cpu;
  return (
    <div className="space-y-2">
      <div className="flex min-w-0 items-center justify-between">
        <p data-testid="camera-qwen-progress" data-state={presentation.state} role="status" aria-live="polite" aria-label={presentation.detail} title={presentation.detail}
          className="flex min-w-0 items-center text-base font-semibold text-[var(--camera-ink)]">
          {presentation.state === "working" ? <Loader2 className="mr-1.5 size-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
            : presentation.state === "paused" ? <Pause className="mr-1.5 size-4 shrink-0" aria-hidden="true" />
            : <Sparkles className="mr-1.5 size-4 shrink-0" aria-hidden="true" />}
          <span>{presentation.label}</span>
        </p>
        {speed ? <span data-testid="camera-qwen-speed" data-backend={speed.backend} title={speed.detail} className="ml-2 inline-flex shrink-0 items-center text-xs text-[var(--muted)]">
          <SpeedIcon className="mr-1 size-3" aria-hidden="true" />{speed.factor}×
        </span> : null}
      </div>
      <QwenLiveBody stream={stream} onJump={onJump} reducedMotion={reducedMotion} />
    </div>
  );
}

function QwenLiveBody({ stream, onJump, reducedMotion }: {
  stream: NarrativeLiveStream;
  onJump: (date: Date) => void;
  reducedMotion: boolean;
}) {
  const active = stream.requests.filter(isActiveRequest);
  const streaming = active.filter((request) => request.state === "streaming" || request.state === "sent").length;
  const waiting = active.filter((request) => request.state === "waiting").length;
  const finished = stream.requests.filter((request) => request.state === "done");
  const ttft = average(finished.map(firstTokenSeconds));
  const speed = average(finished.map(outputTokensPerSecond));
  return (
    <div id="qwen-live-panel" data-testid="qwen-live-panel" aria-label="Qwen 实时输出" className="space-y-2">
      <div data-testid="qwen-live-summary" className="flex flex-wrap items-center gap-3 text-xs text-[var(--camera-ink)]">
        <span title={stream.connected ? "已连接" : "正在连接"} className={cn("size-2 rounded-full", stream.connected ? "bg-[var(--success-ink)]" : "bg-[var(--muted)] motion-safe:animate-pulse")} />
        <Metric icon={Loader2} value={`${streaming}`} title="进行中" testId="qwen-live-count-active" />
        <Metric icon={Hourglass} value={`${waiting}`} title="排队等额度" testId="qwen-live-count-waiting" />
        <Metric icon={CircleCheck} value={`${finished.length}`} title="最近完成" testId="qwen-live-count-done" />
        <Metric icon={Timer} value={seconds(ttft)} title="最近完成的平均首字用时" testId="qwen-live-avg-ttft" />
        <Metric icon={Gauge} value={speed === null ? null : `${speed.toLocaleString("zh-CN", { maximumFractionDigits: 0 })} tok/s`} title="最近完成的平均输出速度" testId="qwen-live-avg-speed" />
      </div>
      {stream.requests.length === 0 ? (
        <p className="flex items-center gap-2 px-1 py-2 text-sm text-[var(--muted)]">
          <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />
          {stream.connected ? "等待下一个请求" : "正在连接"}
        </p>
      ) : (
        // It never takes more than a part of the screen; the list scrolls inside it.
        <ul className="max-h-[min(45vh,26rem)] space-y-1.5 overflow-y-auto overscroll-contain">
          <AnimatePresence initial={false}>
            {stream.requests.map((request) => <RequestRow key={request.id} request={request} onJump={onJump} reducedMotion={reducedMotion} />)}
          </AnimatePresence>
        </ul>
      )}
    </div>
  );
}
