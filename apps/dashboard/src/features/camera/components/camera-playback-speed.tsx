"use client";

import * as React from "react";
import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "@/components/ui/menu";
import { PLAYBACK_SPEEDS, PLAYBACK_SPEED_MENU_LABEL, playbackSpeedButtonLabel, type PlaybackSpeed } from "@/domain/camera/playback-speed";

/**
 * Playback speed as one small control, the way video players do it
 * (PLAN_PLAYBACK_SPEED.md): a button that reads 「倍速」 at normal speed and the
 * current rate otherwise, opening a short list, fastest first, with the
 * current one checked. The list lives in a portal so the picture's rounded
 * overflow cannot clip it; `container` moves it into the fullscreen element
 * while the picture is fullscreen. Built from the shared Menu, with no flex
 * gap or other modern-only utility, because the oldest phones run Chrome 74.
 */
export function CameraPlaybackSpeedMenu({ value, onChange, container, disabled = false }: {
  value: PlaybackSpeed;
  onChange: (next: PlaybackSpeed) => void;
  container?: HTMLElement | null;
  /** True while a previous change is still being carried out: a second pick must not restart the session again. */
  disabled?: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        data-testid="camera-playback-speed"
        disabled={disabled}
        aria-label={value === 1 ? "倍速" : `倍速，当前 ${value} 倍`}
        className="flex h-10 min-w-10 shrink-0 items-center justify-center whitespace-nowrap rounded-full bg-black/45 px-2.5 text-sm font-bold tabular-nums text-white backdrop-blur-sm hover:bg-black/60 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]"
      >
        {playbackSpeedButtonLabel(value)}
      </MenuTrigger>
      <MenuContent container={container} data-testid="camera-playback-speed-menu" aria-label="播放速度">
        <MenuRadioGroup value={String(value)} onValueChange={(next) => { setOpen(false); onChange(Number(next) as PlaybackSpeed); }}>
          {[...PLAYBACK_SPEEDS].reverse().map((speed) => (
            <MenuRadioItem key={speed} value={String(speed)} data-testid={`camera-playback-speed-${speed}`}>
              {PLAYBACK_SPEED_MENU_LABEL[speed]}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}
