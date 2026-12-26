import type { StreamSpeed, StreamVariant } from "@/domain/opera/protocol";

export type PlaybackSpeed = 1 | 2 | 4 | 10 | 100;

export const PLAYBACK_SPEEDS: readonly PlaybackSpeed[] = [1, 2, 4, 10, 100];
export const DEFAULT_PLAYBACK_SPEED: PlaybackSpeed = 1;

/** The rows of the speed menu. */
export const PLAYBACK_SPEED_MENU_LABEL: Record<PlaybackSpeed, string> = { 1: "1.0×（正常）", 2: "2×", 4: "4×", 10: "10×", 100: "100×" };

/** What the speed button reads: the word at normal speed, the rate otherwise. */
export function playbackSpeedButtonLabel(speed: PlaybackSpeed): string {
  return speed === 1 ? "倍速" : `${speed}×`;
}

/** 1× and 2× play a speed-1 stream faster in the <video>; higher speeds use a server-transcoded h264 stream. */
export function streamPlanFor(speed: PlaybackSpeed, preferred: StreamVariant): { variant: StreamVariant; streamSpeed: StreamSpeed; playbackRate: number } {
  if (speed > 2) return { variant: "h264", streamSpeed: speed as StreamSpeed, playbackRate: 1 };
  return { variant: preferred, streamSpeed: 1, playbackRate: speed };
}
