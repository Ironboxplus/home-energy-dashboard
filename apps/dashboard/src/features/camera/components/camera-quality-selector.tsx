"use client";

import * as React from "react";
import { LayoutGroup, motion } from "motion/react";
import { Button } from "@/components/ui/button";
import { PictureSettingsMenu, PictureSettingsRow } from "@/features/camera/components/camera-picture-chrome";
import { motionTransition } from "@/components/motion/transitions";
import { cn } from "@/lib/cn";
import { CAMERA_CONNECTION_ROUTES, type CameraConnectionRoute } from "@/domain/camera/connection-route";

/**
 * The four rung0 quality tiers PLAN_CAMERA_QUALITY.md ships: three go2rtc
 * nvenc transcode targets (each opens at its own bitrate -- 3M/1.5M/800k --
 * and is then steered by go2rtc's nvenc control loop within the deployed
 * `nvenc:` floor/ceiling, verified in `.11`'s go2rtc.yaml 2026-09-26) plus the
 * original zero-transcode passthrough. This tuple is the single source of
 * truth for the LABEL map below and for camera-live-preview.tsx's
 * localStorage validation -- both read it rather than each hardcoding their
 * own copy of these four strings. The server route
 * (app/api/v1/camera/signal/route.ts) keeps its OWN independent allowlist
 * rather than importing this "use client" module into a server route; the
 * two are required to agree by the integration test, not by a shared import.
 */
export const CAMERA_PREVIEW_QUALITIES = ["480", "720", "1080", "passthrough"] as const;
export type CameraPreviewQuality = (typeof CAMERA_PREVIEW_QUALITIES)[number];

// PLAN_CAMERA_QUALITY.md §3's own wording, verbatim -- this table IS the
// spec, not a paraphrase of it.
// PLAN_REF.MD §5, 2026-09-10: the default moved from 720p to 1080p (task #5),
// and this label has to move with it -- a viewer sees this text and the
// selected pill in the SAME row, so leaving "（默认）" on 720p while 1080p is
// what actually loads on a fresh device would put the screen at odds with
// itself the moment it renders. §5's own risk note still applies here too:
// 1080p@3000k (deploy/camera-go2rtc/go2rtc.yaml.example) is a judgment call,
// not a measured tier the way 720p@1500k is (production-decode.test.mjs).
const QUALITY_LABEL: Record<CameraPreviewQuality, string> = {
  "480": "流畅 480p",
  "720": "标准 720p",
  "1080": "高清 1080p（默认）",
  passthrough: "原画 · 直通不转码",
};

/**
 * PLAN_CAM_NEXT.md WP-6: the plain word camera-live-preview.tsx's
 * "正在切换到…" loading sentence uses for each tier while it waits for a
 * cold-started producer's first real frame. QUALITY_LABEL above is built for
 * sitting next to a pill (resolution numbers, the "（默认）" qualifier); none
 * of that reads naturally inside a sentence, so this is a separate, shorter
 * vocabulary rather than a substring of QUALITY_LABEL's values. Exported so
 * this file stays the one place that owns quality-tier wording, matching
 * QUALITY_LABEL's own reasoning above it -- camera-live-preview.tsx imports
 * this rather than keeping its own copy of the same four words.
 */
export const CAMERA_QUALITY_SWITCH_LABEL: Record<CameraPreviewQuality, string> = {
  "480": "流畅",
  "720": "标准",
  "1080": "高清",
  passthrough: "原画",
};

// PLAN_CAMERA_QUALITY.md §3 once asked for a small line under passthrough
// ("画质最好，但对网络要求最高；卡住就选标准。"). Removed 2026-09-25 under the
// user's rule against captions that tell the viewer what to do: the preview
// now detects the stall itself and offers "切到标准" as a button over the
// picture (domain/camera/media-loading-status.ts suggestLowerQuality).

/**
 * The shared "选择器 UI" shape (PLAN_CAMERA_QUALITY.md §3), parameterized
 * (PLAN_GO2RTC.md 任务 #14) rather than copied: live's quality rungs and
 * playback's raw/encoded tiers are two different controls with two
 * different vocabularies, but the same DECISIONS make them work --
 * deliberately NOT a native <select> (a <select> reads as a form field that
 * must be resolved before moving on, wrong for an optional control), and a
 * segmented row of always-visible options so the highlighted pill already
 * shows the answer without the viewer having to understand the control
 * ("老人看的是默认档，不需要看懂这个控件").
 *
 * Colours reuse the Badge component's own "camera" pairing
 * (components/ui/badge.tsx: bg-[var(--camera-soft)] text-[var(--camera-ink)])
 * rather than a plain solid fill + white text: that pairing is already the
 * one proven accessible across both themes elsewhere in this codebase, and
 * --camera's raw lightness moves between light/dark theme (tokens.css) in a
 * way that would need its own contrast check against flat white.
 *
 * PLAN_REF.MD §12.1/§12.4, 2026-09-10: this used to be a hand-rolled
 * `<button>` row with the selected pill painted by a conditional class --
 * hard constraint #6's shadcn+motion requirement was entirely unmet here.
 * Each option is now the shared `Button` primitive (role="radio"/aria-checked
 * pass straight through to Base UI's underlying real <button>, verified
 * against its own source -- nothing here changes accessible role, name, or
 * any existing data-testid), and the selected background is a single
 * `motion.span` sharing one `layoutId` across all options: only the CURRENTLY
 * selected option ever renders it, so switching selection makes Motion FLIP
 * the same element from one button to the next -- the sliding-pill morph
 * this file's target row calls "motion 选中态过渡". This is the same
 * LayoutGroup+layoutId+layout vocabulary as the domain-card shell morph
 * (dashboard-overview.tsx/energy-domain-card.tsx), reused rather than
 * reinvented, and it goes through `motionTransition()` -- never a hand-
 * written tween -- so it collapses to an instant snap under reduced motion
 * exactly like every other morph in the app. `LayoutGroup id={testId}` scopes
 * the shared layoutId to THIS selector instance, so the live-quality selector
 * and the playback-tier selector (the two callers below) never cross-animate
 * even though both reuse this same generic component.
 */
function SegmentedTierSelector<T extends string>({
  testId,
  itemTestIdPrefix,
  ariaLabel,
  options,
  labels,
  value,
  onChange,
  disabledOptions,
  busy = false,
  reducedMotion = false,
  accessibleLabels,
  tone = "surface",
}: {
  testId: string;
  itemTestIdPrefix: string;
  ariaLabel: string;
  options: readonly T[];
  labels: Record<T, string>;
  /** The full name of each option when `labels` is a short form (the on-picture menu). */
  accessibleLabels?: Record<T, string>;
  /** "overlay" draws the row for a dark, translucent panel over the video. */
  tone?: "surface" | "overlay";
  value: T;
  onChange: (next: T) => void;
  /**
   * An option this device is known, in advance, to be unable to use, mapped
   * to the one-line reason why. Rendered as `disabled` rather than a normal
   * clickable pill that would always refuse: the same call
   * camera-timeline.tsx already made for a timeline row with nothing behind
   * it ("a tap that always refuses would just be a confusing extra step on
   * a row that already says so in words") -- a certain, known-in-advance
   * refusal is not a choice to offer and immediately reject, it is not a
   * choice at all. The reason renders unconditionally while the option is
   * disabled (a disabled option can never become the selection).
   */
  disabledOptions?: Partial<Record<T, string>>;
  /**
   * PLAN_CAM_NEXT.md WP-6: true while a PREVIOUS onChange is still being
   * carried out (camera-live-preview.tsx's "switching" state -- waiting for
   * the newly picked tier's first real frame, up to the full ~4s cold-start
   * GOP wait BUG-2 measured). Disables every option, including the one
   * already selected, so a second click here cannot tear down the pending
   * attempt and start a THIRD cold start on top of the one already in
   * flight -- each restart pays the full wait over again from zero. Distinct
   * from disabledOptions: that map names options this DEVICE can never use
   * and prints a reason; this is a temporary, whole-row hold with nothing to
   * explain (an elderly viewer just waits for the picture, same as any other
   * loading state) so it reuses that branch's dimmed styling without its
   * per-option reason paragraph.
   */
  busy?: boolean;
  /**
   * Resolved by the caller's own caller (ultimately dashboard-overview.tsx's
   * `useReducedMotion() ?? false`) and threaded down as a prop, the same
   * division energy-domain-card.tsx documents -- this leaf never calls the
   * hook itself. Defaults to false (motion-on) so a caller that predates this
   * prop -- there is none left in this repo, but the type stays optional --
   * keeps compiling.
   */
  reducedMotion?: boolean;
}) {
  const transition = motionTransition(reducedMotion);
  const overlay = tone === "overlay";
  return (
    <div data-testid={testId} className={cn("flex flex-col gap-1.5", overlay ? "items-start" : "items-center")}>
      <LayoutGroup id={testId}>
        <div
          role="radiogroup"
          aria-label={ariaLabel}
          className={cn("inline-flex flex-wrap gap-1.5 p-1", overlay ? "rounded-[12px] bg-white/10" : "justify-center rounded-[var(--radius-control)] bg-[var(--surface-muted)]")}
        >
          {options.map((option) => {
            const selected = option === value;
            const disabledReason = disabledOptions?.[option];
            const unavailable = disabledReason !== undefined || busy;
            return (
              <Button
                key={option}
                type="button"
                variant="ghost"
                role="radio"
                aria-checked={selected}
                aria-label={accessibleLabels?.[option]}
                disabled={unavailable}
                data-testid={`${itemTestIdPrefix}-${option}`}
                onClick={() => onChange(option)}
                className={cn(
                  "relative isolate min-h-0 gap-0 rounded-[10px] px-3 py-1.5 text-sm font-semibold",
                  overlay
                    ? unavailable
                      ? "cursor-not-allowed text-white/40 hover:bg-transparent"
                      : selected
                        ? "text-slate-950 hover:bg-transparent"
                        : "text-white/85 hover:bg-white/15 hover:text-white"
                    : unavailable
                      ? "cursor-not-allowed text-[var(--muted)] opacity-50 hover:bg-transparent"
                      : selected
                        ? "text-[var(--camera-ink)] hover:bg-transparent"
                        : "text-[var(--muted)] hover:bg-[var(--surface-strong)]",
                )}
              >
                {selected ? (
                  <motion.span
                    layoutId={`${testId}-pill`}
                    transition={transition}
                    className={cn("absolute inset-0 -z-10 rounded-[10px]", overlay ? "bg-white" : "bg-[var(--camera-soft)]")}
                  />
                ) : null}
                {labels[option]}
              </Button>
            );
          })}
        </div>
      </LayoutGroup>
      {options.map((option) => {
        const disabledReason = disabledOptions?.[option];
        return disabledReason !== undefined ? (
          <p key={option} data-testid={`${itemTestIdPrefix}-${option}-disabled-reason`} className={cn("text-xs", overlay ? "text-white/70" : "text-center text-[var(--muted)]")}>
            {disabledReason}
          </p>
        ) : null;
      })}
    </div>
  );
}

const CONNECTION_ROUTE_LABEL: Record<CameraConnectionRoute, string> = {
  auto: "自动",
  direct: "只走直连",
  relay: "只走中转",
};

const CONNECTION_ROUTE_SHORT_LABEL: Record<CameraConnectionRoute, string> = {
  auto: "自动",
  direct: "直连",
  relay: "中转",
};

/**
 * 画质 and 连接线路 (domain/camera/connection-route.ts) behind the picture's
 * settings button (camera-picture-chrome.tsx's PictureSettingsMenu, shared
 * with recording playback). They used to be two full-width rows under the
 * picture that every viewer scrolled past; the default path never needs them.
 */
export function CameraLiveSettings({
  quality,
  onQualityChange,
  passthroughDisabledReason,
  route,
  onRouteChange,
  switching,
  reducedMotion,
}: {
  quality: CameraPreviewQuality;
  onQualityChange: (next: CameraPreviewQuality) => void;
  /**
   * PLAN_GO2RTC.md §7.8: a one-line, honest reason to disable "原画 · 直通不
   * 转码" on THIS device, or undefined when it is usable -- a browser this was
   * never measured against must default to offering the option.
   */
  passthroughDisabledReason?: string;
  route: CameraConnectionRoute;
  onRouteChange: (next: CameraConnectionRoute) => void;
  /** See SegmentedTierSelector's own `busy` doc comment -- camera-live-preview.tsx's "switching" state. */
  switching?: boolean;
  reducedMotion?: boolean;
}) {
  return (
    <PictureSettingsMenu testId="camera-live-settings" label={CAMERA_QUALITY_SWITCH_LABEL[quality]} ariaLabel={`画质与连接线路，当前${CAMERA_QUALITY_SWITCH_LABEL[quality]}`}>
      {(close) => (
        <>
          <PictureSettingsRow label="画质">
            <SegmentedTierSelector
              testId="camera-quality-selector"
              itemTestIdPrefix="camera-quality"
              ariaLabel="直播画质"
              options={CAMERA_PREVIEW_QUALITIES}
              labels={CAMERA_QUALITY_SWITCH_LABEL}
              accessibleLabels={QUALITY_LABEL}
              value={quality}
              onChange={(next) => { close(); onQualityChange(next); }}
              disabledOptions={passthroughDisabledReason !== undefined ? { passthrough: passthroughDisabledReason } : undefined}
              busy={switching}
              reducedMotion={reducedMotion}
              tone="overlay"
            />
          </PictureSettingsRow>
          <PictureSettingsRow label="线路">
            <SegmentedTierSelector
              testId="camera-route-selector"
              itemTestIdPrefix="camera-route"
              ariaLabel="连接线路"
              options={CAMERA_CONNECTION_ROUTES}
              labels={CONNECTION_ROUTE_SHORT_LABEL}
              accessibleLabels={CONNECTION_ROUTE_LABEL}
              value={route}
              onChange={(next) => { close(); onRouteChange(next); }}
              busy={switching}
              reducedMotion={reducedMotion}
              tone="overlay"
            />
          </PictureSettingsRow>
        </>
      )}
    </PictureSettingsMenu>
  );
}
