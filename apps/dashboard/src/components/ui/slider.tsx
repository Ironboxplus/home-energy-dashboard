"use client";

import { useRef } from "react";
import { Slider as SliderPrimitive } from "@base-ui/react/slider";
import { cn } from "@/lib/cn";

/**
 * PLAN_REF.MD §12.4: "extend the library if a primitive is close but not
 * right; never fall back to hand-rolled markup". No slider existed in
 * `components/ui/` yet -- the library (`references/shadcn-ui/apps/v4/
 * registry/bases/base/ui/slider.tsx`, the variant already written against
 * Base UI rather than Radix, matching every other wrapper in this directory)
 * has one; this ports it onto this repo's own token set instead of inventing
 * pointer/drag/keyboard handling a second time.
 *
 * Single-thumb only (no `defaultValue`/`value` array handling): every caller
 * in this codebase picks one instant on one timeline, never a range, so the
 * reference implementation's multi-thumb loop is dropped rather than carried
 * over unused.
 */
function Slider({ className, ...props }: SliderPrimitive.Root.Props<number>) {
  const committed = useRef(true);
  return (
    <SliderPrimitive.Root
      data-slot="slider"
      className={cn("relative flex w-full touch-none select-none items-center", className)}
      {...props}
      onPointerDownCapture={(event) => {
        props.onPointerDownCapture?.(event);
        if (event.button === 0 && !event.defaultPrevented && !props.disabled) committed.current = false;
      }}
      onPointerCancel={(event) => {
        committed.current = true;
        props.onPointerCancel?.(event);
      }}
      onValueCommitted={(value, details) => {
        committed.current = true;
        props.onValueCommitted?.(value, details);
      }}
      onClick={(event) => {
        props.onClick?.(event);
        if (event.defaultPrevented || event.button !== 0 || event.detail === 0 || props.disabled || committed.current) return;
        // Base UI commits changes, but a tap at the existing value makes no
        // change. Seeking must still work there, including after closing a
        // recording. Read its native input so rounding stays library-owned.
        committed.current = true;
        const input = event.currentTarget.querySelector<HTMLInputElement>('input[type="range"]');
        if (input && Number.isFinite(input.valueAsNumber)) {
          props.onValueCommitted?.(input.valueAsNumber, { reason: "track-press", event: event.nativeEvent });
        }
      }}
    />
  );
}

function SliderControl({ className, ...props }: SliderPrimitive.Control.Props) {
  return <SliderPrimitive.Control data-slot="slider-control" className={cn("relative flex w-full touch-none items-center select-none", className)} {...props} />;
}

function SliderTrack({ className, ...props }: SliderPrimitive.Track.Props) {
  return (
    <SliderPrimitive.Track
      data-slot="slider-track"
      className={cn("relative h-10 w-full grow overflow-hidden rounded-[var(--radius-control)] bg-[var(--surface-muted)]", className)}
      {...props}
    />
  );
}

/** The filled part of the track, from `min` to the thumb -- what makes a
 * progress bar read as "played so far" (camera recording playback). */
function SliderIndicator({ className, ...props }: SliderPrimitive.Indicator.Props) {
  return <SliderPrimitive.Indicator data-slot="slider-indicator" className={cn("bg-[var(--foreground)]", className)} {...props} />;
}

function SliderThumb(props: SliderPrimitive.Thumb.Props) {
  const { className, style, ...rest } = props;
  return (
    <SliderPrimitive.Thumb
      data-slot="slider-thumb"
      className={cn(
        "block size-7 shrink-0 rounded-full border-[3px] border-[var(--page)] bg-[var(--foreground)] shadow-[var(--shadow-card)] outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)] data-dragging:ring-2 data-dragging:ring-[var(--focus-ring)]",
        className,
      )}
      {...rest}
      style={(state) => ({
        ...(typeof style === "function" ? style(state) : style),
        // Base UI writes translate + insetInlineStart at runtime. The APK's
        // old WebView ignores both; PostCSS cannot compile inline styles.
        insetInlineStart: undefined,
        left: state.orientation === "horizontal"
          ? `${Math.min(1, Math.max(0, ((state.values[0] ?? state.min) - state.min) / (state.max - state.min || 1))) * 100}%`
          : "50%",
        translate: undefined,
        transform: state.orientation === "horizontal" ? "translate(-50%, -50%)" : "translate(-50%, 50%)",
      })}
    />
  );
}

export { Slider, SliderControl, SliderTrack, SliderIndicator, SliderThumb };
