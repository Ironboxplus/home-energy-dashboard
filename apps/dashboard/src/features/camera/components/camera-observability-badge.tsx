"use client";

import * as React from "react";
import { ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import type { CameraDetectionMark } from "@/contracts/camera-detections";
import { presentDetectionStatus } from "@/domain/camera/detection-status-presentation";
import { detectionTone, presentQwenStatus } from "@/domain/camera/qwen-status-presentation";
import { PipelineDot } from "@/features/camera/components/pipeline-dot";
import { QwenPanel } from "@/features/camera/components/qwen-live-panel";
import { YoloPanelBody } from "@/features/camera/components/yolo-status-panel";
import { requestCameraJump } from "@/features/camera/camera-jump-store";
import { useCameraPipelineStatus } from "@/features/camera/use-camera-pipeline-status";
import { useNarrativeLiveStream } from "@/features/camera/use-narrative-live-stream";
import { CameraObservabilityPanelContent } from "@/features/camera/observability/camera-observability-panel";
import { useCameraStatus } from "@/features/camera/use-camera-status";

function time(at: number): string {
  return new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

/**
 * One quiet status chip; household state first, technical diagnostics on demand.
 * After the camera's own state it carries one dot each for the two background
 * workers (Qwen's descriptions, YOLO's marks); the sheet behind it has the
 * detail of both. Qwen's live stream is only open while the sheet is.
 */
export function CameraObservabilityBadge({ reducedMotion = false }: { reducedMotion?: boolean }): React.ReactElement {
  const [open, setOpen] = React.useState(false);
  const [diagnostics, setDiagnostics] = React.useState(false);
  const { status, presentation: state, history } = useCameraStatus();
  // Nothing is asked of the server until this device is approved to see the camera.
  const allowed = state.key !== "unauthorized" && state.key !== "checking";
  const pipeline = useCameraPipelineStatus(allowed, open);
  const liveStream = useNarrativeLiveStream(open && allowed);
  const qwen = presentQwenStatus(pipeline.qwen.status, pipeline.qwen.online);
  const todayMarks = pipeline.todayMarks;
  const yolo = presentDetectionStatus({
    status: pipeline.detection?.status ?? null,
    online: pipeline.detection?.online ?? false,
    todayMarks: todayMarks === null ? null : todayMarks.length,
  });
  const jumpToMark = React.useCallback((mark: CameraDetectionMark) => {
    setOpen(false);
    requestCameraJump({ kind: "mark", mark });
  }, []);
  const jumpToDay = React.useCallback((date: Date) => {
    setOpen(false);
    requestCameraJump({ kind: "day", date });
  }, []);
  const device = state.key === "online" || state.key === "recording" || state.key === "offline" ? status?.device : null;
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger nativeButton={false}
        render={<Badge data-testid="camera-observability-badge" data-state={state.key} variant={state.variant}
          className="min-h-8 cursor-pointer gap-0 border border-[var(--border)] pr-2 shadow-[var(--shadow-card)] transition-colors hover:brightness-95" />}
        aria-label={`摄像头${state.label}，${allowed ? `${qwen.label.replace(" · ", " ")}，${yolo.label.replace(" · ", " ")}，` : ""}查看状态与运行记录`}>
        <span aria-hidden="true" className="mr-1.5 size-1.5 shrink-0 rounded-full bg-current" />
        <span>{state.label}</span>
        {allowed ? (
          <>
            <PipelineDot testId="camera-qwen-dot" name="Qwen" tone={qwen.tone} state={qwen.state} label={qwen.detail} />
            <PipelineDot testId="camera-yolo-dot" name="YOLO" tone={detectionTone(yolo.state)} state={yolo.state} label={`${yolo.label}；${yolo.detail}`} />
          </>
        ) : null}
        <ChevronRight className="ml-1 size-3.5" aria-hidden="true" />
      </SheetTrigger>
      <SheetContent data-testid="camera-observability-panel">
        <SheetHeader><SheetTitle>摄像头状态</SheetTitle></SheetHeader>
        <div className="space-y-5 px-4 pb-6">
          <div className="rounded-[16px] border border-[var(--border)] bg-[var(--surface-muted)] p-4">
            <Badge variant={state.variant}>{state.label}</Badge>
            {state.key === "unknown" || state.key === "offline" || state.key === "unauthorized" ? (
              <p role="status" className="mt-3 text-base leading-relaxed">{state.detail}</p>
            ) : null}
            {device ? <dl className="mt-3 grid grid-cols-2 text-sm leading-7">
              <dt className="text-[var(--muted)]">录像</dt><dd>{device.recording ? "正在录制" : "未在录制"}</dd>
              <dt className="text-[var(--muted)]">运动</dt><dd>{device.detected ? "检测到运动" : "没有检测到运动"}</dd>
            </dl> : null}
            {status ? <p className="mt-2 text-xs text-[var(--muted)]">最近检查 {time(Date.parse(status.checkedAt))}</p> : null}
          </div>
          {/* Before this device is approved nothing is known about either worker: no block says "离线" for a thing nobody asked. */}
          {allowed ? (
            <>
              <section aria-label="Qwen" data-testid="camera-qwen-section" className="rounded-[16px] border border-[var(--border)] bg-[var(--surface-muted)] p-4">
                <QwenPanel presentation={qwen} stream={liveStream} onJump={jumpToDay} reducedMotion={reducedMotion} />
              </section>
              <section aria-label="YOLO" data-testid="camera-yolo-section" className="rounded-[16px] border border-[var(--border)] bg-[var(--surface-muted)] p-4">
                <YoloPanelBody presentation={yolo} todayMarks={todayMarks} onJump={jumpToMark} />
              </section>
            </>
          ) : null}
          {history.length > 0 ? <section aria-label="近期状态变化">
            <h3 className="mb-2 text-sm font-semibold text-[var(--muted)]">本次打开后的变化</h3>
            <ol className="space-y-2 text-sm">{history.map((item) => <li key={item.at} className="flex items-center justify-between">
              <span>{item.state.label}</span><time className="ml-3 tabular-nums text-[var(--muted)]">{time(item.at)}</time>
            </li>)}</ol>
          </section> : null}
          <Button variant="outline" size="sm" aria-expanded={diagnostics} aria-controls="camera-connection-diagnostics"
            onClick={() => setDiagnostics((value) => !value)}>
            {diagnostics ? "收起连接诊断" : "连接诊断"}<ChevronRight className="ml-1 size-4" style={{ transform: diagnostics ? "rotate(90deg)" : undefined }} aria-hidden="true" />
          </Button>
        </div>
        {diagnostics ? <div id="camera-connection-diagnostics"><CameraObservabilityPanelContent open={open && diagnostics} reducedMotion={reducedMotion} /></div> : null}
      </SheetContent>
    </Sheet>
  );
}
