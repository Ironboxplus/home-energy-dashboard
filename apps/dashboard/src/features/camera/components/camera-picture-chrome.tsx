"use client";

import * as React from "react";
import { ChevronDown, Maximize2, Minimize2, SlidersHorizontal, Volume2, VolumeX } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/cn";

/**
 * The controls that float on the picture, shared by the live player and
 * recording playback (user, 2026-10-07: "回放和直播的播放器重复开发，比如那个
 * 原画的UI怎么是两套呢"). Both used to draw their own copies; playback even
 * kept its 原画/转码 choice in a row under the picture while live had it in
 * the picture's corner. One look, one place, for both.
 *
 * Not the Button primitive: these sit on the video, in black/45 and white.
 */
const OVERLAY_BUTTON = "flex size-10 shrink-0 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-sm transition-colors hover:bg-black/60 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]";

export function PictureOverlayButton({ className, ...props }: React.ComponentProps<"button">) {
  return <button type="button" className={cn(OVERLAY_BUTTON, className)} {...props} />;
}

export function PictureSoundButton({ sound, testId, className }: { sound: { muted: boolean; toggle: () => void }; testId: string; className?: string }) {
  return (
    <PictureOverlayButton
      onClick={sound.toggle}
      aria-label={sound.muted ? "打开声音" : "关闭声音"}
      aria-pressed={!sound.muted}
      data-testid={testId}
      data-muted={sound.muted ? "" : undefined}
      className={className}
    >
      {sound.muted ? <VolumeX className="size-5" aria-hidden="true" /> : <Volume2 className="size-5" aria-hidden="true" />}
    </PictureOverlayButton>
  );
}

export function PictureFullscreenButton({ fullscreen, testId, className }: { fullscreen: { isFullscreen: boolean; toggle: () => void }; testId: string; className?: string }) {
  return (
    <PictureOverlayButton
      onClick={fullscreen.toggle}
      aria-label={fullscreen.isFullscreen ? "退出全屏" : "全屏播放"}
      data-testid={testId}
      className={className}
    >
      {fullscreen.isFullscreen ? <Minimize2 className="size-5" aria-hidden="true" /> : <Maximize2 className="size-5" aria-hidden="true" />}
    </PictureOverlayButton>
  );
}

/**
 * The picture's top-left settings button (user, 2026-09-26: "把画质切换和打洞
 * 选项以按钮的形式放在视频画面的左上角，点击后展开就行"). The button names the
 * current choice, so what is playing reads at a glance; the menu is part of
 * the picture's container, so it is there in fullscreen too. A tap elsewhere
 * or Escape closes it; `close` lets a row close it on a pick.
 *
 * Never taller than the picture: on a 360px phone the frame is ~200px, so the
 * menu scrolls rather than running off its bottom edge.
 */
export function PictureSettingsMenu({
  label,
  ariaLabel,
  testId,
  collapseOnNarrow = false,
  children,
}: {
  label: string;
  ariaLabel: string;
  testId: string;
  /** Below 400 px of viewport width only the icon is drawn (see globals.css); the aria-label still names the choice. */
  collapseOnNarrow?: boolean;
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = React.useState(false);
  const rootRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <Collapsible ref={rootRef} open={open} onOpenChange={setOpen} data-testid={testId} className="absolute left-3 top-3 z-20 flex max-h-[calc(100%-1.5rem)] max-w-[calc(100%-1.5rem)] flex-col items-start gap-2">
      <CollapsibleTrigger
        data-testid={`${testId}-toggle`}
        aria-label={ariaLabel}
        data-collapsible={collapseOnNarrow ? "" : undefined}
        className="flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-black/45 pl-3 pr-2.5 text-sm font-semibold text-white backdrop-blur-sm hover:bg-black/60 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]"
      >
        <SlidersHorizontal className="size-4" aria-hidden="true" />
        <span data-slot="picture-settings-label">{label}</span>
        <ChevronDown data-slot="picture-settings-chevron" className={cn("size-4 transition-transform duration-200 motion-reduce:transition-none", open && "rotate-180")} aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsibleContent className="min-h-0 shrink overflow-y-auto overscroll-contain rounded-[16px] bg-black/80 backdrop-blur-md">
        <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-2 p-2 pl-3">
          {children(() => setOpen(false))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** One labelled row inside PictureSettingsMenu. */
export function PictureSettingsRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <span className="text-xs font-semibold text-white/70">{label}</span>
      {children}
    </>
  );
}
