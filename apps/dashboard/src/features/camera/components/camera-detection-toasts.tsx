"use client";

import * as React from "react";
import { Toast } from "@base-ui/react/toast";
import type { CameraDetectionMark } from "@/contracts/camera-detections";
import { MAX_TOASTS_AT_ONCE, TOAST_TIMEOUT_MS, markToastText } from "@/domain/camera/detection-marks";
import { useDetectionStream } from "@/features/camera/use-detection-stream";

/**
 * "A new yellow mark" toasts (PLAN_CAM_YOLO.md §5.5): only while the camera
 * view is open with permission (`enabled`). One big tappable block per mark,
 * ten seconds, at most three stacked. Tapping hands the mark's instant to
 * `onJump`, which the timeline turns into "that day, that moment, playing";
 * swiping it to the left dismisses it (user, 2026-10-31: "有人出现的badge应该是
 * 可以左滑删除的").
 *
 * Opacity and a `transform` written as an arbitrary property only: no
 * translate/scale utilities (the old WebView), and `motion-reduce` drops both
 * transitions, so a dismissed toast simply goes.
 */
export function CameraDetectionToasts({ enabled, onJump }: {
  enabled: boolean;
  onJump: (mark: CameraDetectionMark) => void;
}) {
  return (
    <Toast.Provider limit={MAX_TOASTS_AT_ONCE} timeout={TOAST_TIMEOUT_MS}>
      <ToastFeed enabled={enabled} />
      <ToastStack onJump={onJump} />
    </Toast.Provider>
  );
}

type ToastData = { readonly mark: CameraDetectionMark };

function ToastFeed({ enabled }: { enabled: boolean }) {
  const manager = Toast.useToastManager<ToastData>();
  const add = manager.add;
  useDetectionStream(enabled, React.useCallback((marks: CameraDetectionMark[]) => {
    for (const mark of marks) {
      add({ title: markToastText(mark), data: { mark }, timeout: TOAST_TIMEOUT_MS, priority: "high" });
    }
  }, [add]));
  return null;
}

/** A press that travels further than this is a swipe (or a scroll), not a tap. */
const TAP_SLOP_PX = 10;

function ToastStack({ onJump }: { onJump: (mark: CameraDetectionMark) => void }) {
  const manager = Toast.useToastManager<ToastData>();
  const pressStart = React.useRef<{ readonly x: number; readonly y: number } | null>(null);
  return (
    <Toast.Portal>
      <Toast.Viewport
        data-testid="camera-detection-toasts"
        // Above the camera dialog and its pinned title row; the viewport itself lets taps through.
        className="pointer-events-none fixed inset-x-0 top-3 z-[120] flex flex-col items-center px-3 [&>*+*]:mt-2"
      >
        {manager.toasts.map((toast) => {
          const open = () => {
            const mark = toast.data?.mark;
            manager.close(toast.id);
            if (mark) onJump(mark);
          };
          return (
            // The WHOLE toast is the tap target AND the swipe surface. Base UI
            // never starts a swipe on a button inside the toast (it treats any
            // button, link or role=button under the pointer as "the user is
            // pressing that"), so the tap cannot be a button child; it is the
            // root's own click, and a press that travelled is not a tap. The
            // root is already focusable (tabIndex 0) and Esc already closes
            // it; Enter / Space open it, and Toast.Close below is the one
            // explicit close for a screen reader.
            <Toast.Root
              key={toast.id}
              toast={toast}
              swipeDirection="left"
              data-testid="camera-detection-toast"
              onPointerDown={(event) => { pressStart.current = { x: event.clientX, y: event.clientY }; }}
              onClick={(event) => {
                const from = pressStart.current;
                pressStart.current = null;
                if (from && (Math.abs(event.clientX - from.x) > TAP_SLOP_PX || Math.abs(event.clientY - from.y) > TAP_SLOP_PX)) return;
                if ((event.target as HTMLElement).closest("button")) return;
                open();
              }}
              onKeyDown={(event) => {
                // Base UI closes the toast on Esc but lets the key travel on, and the camera dialog around it would close too.
                if (event.key === "Escape") event.stopPropagation();
                if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
                event.preventDefault();
                open();
              }}
              // transform / opacity only, and written as arbitrary `transform` (not Tailwind's translate-x-*, which emits the
              // CSS `translate` property an older WebView ignores). While the finger is down Base UI sets the transform itself;
              // let go past the threshold and it leaves toward the side it was dragged to.
              className="pointer-events-auto relative w-full max-w-[28rem] cursor-pointer touch-pan-y rounded-[18px] bg-[var(--mark)] text-[var(--mark-ink)] shadow-[var(--shadow-overlay)] outline-none transition-[opacity,transform] duration-200 [transform:translateX(var(--toast-swipe-movement-x,0px))] focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)] data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 data-[ending-style]:data-[swipe-direction=left]:[transform:translateX(calc(var(--toast-swipe-movement-x)-100%-1.5rem))] motion-reduce:transition-none motion-reduce:data-[ending-style]:data-[swipe-direction=left]:[transform:translateX(var(--toast-swipe-movement-x))] data-[limited]:hidden"
            >
              <Toast.Title data-testid="camera-detection-toast-open" className="block px-4 py-4 text-lg font-bold leading-snug" />
              <Toast.Close className="sr-only" aria-label="关闭这条提醒">关闭</Toast.Close>
            </Toast.Root>
          );
        })}
      </Toast.Viewport>
    </Toast.Portal>
  );
}
