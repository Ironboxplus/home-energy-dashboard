"use client";

import { RotateCw, X } from "lucide-react";
import { PictureFullscreenButton, PictureOverlayButton, PictureSoundButton } from "@/features/camera/components/camera-picture-chrome";
import { CameraPlaybackSpeedMenu } from "@/features/camera/components/camera-playback-speed";
import type { PlaybackSpeed } from "@/domain/camera/playback-speed";

/**
 * The picture's top-right buttons, left to right: 倍速, sound (when the stream
 * has any), enlarge, refresh, close. In fullscreen there is no close: the
 * shrink button moves into the corner the X had.
 */
export function CameraPlaybackToolbar({
  speed,
  onSpeedChange,
  speedDisabled,
  speedContainer,
  sound,
  fullscreen,
  onRefresh,
  onClose,
}: {
  speed: PlaybackSpeed;
  onSpeedChange: (next: PlaybackSpeed) => void;
  speedDisabled: boolean;
  speedContainer: HTMLElement | null;
  sound: { hasAudio: boolean; muted: boolean; toggle: () => void };
  fullscreen: { supported: boolean; isFullscreen: boolean; toggle: () => void };
  onRefresh: () => void;
  onClose?: () => void;
}) {
  const fullscreenButton = <PictureFullscreenButton fullscreen={fullscreen} testId="camera-playback-fullscreen-toggle" />;
  return (
    <div data-testid="camera-playback-toolbar" className="absolute right-3 top-3 z-10 flex [&>*+*]:ml-2">
      <CameraPlaybackSpeedMenu value={speed} onChange={onSpeedChange} disabled={speedDisabled} container={speedContainer} />
      {sound.hasAudio ? <PictureSoundButton sound={sound} testId="camera-playback-sound" /> : null}
      {fullscreen.supported && !fullscreen.isFullscreen ? fullscreenButton : null}
      <PictureOverlayButton onClick={onRefresh} aria-label="刷新回放" data-testid="camera-playback-refresh">
        <RotateCw className="size-5" aria-hidden="true" />
      </PictureOverlayButton>
      {fullscreen.supported && fullscreen.isFullscreen ? fullscreenButton : null}
      {onClose && !fullscreen.isFullscreen ? (
        <PictureOverlayButton onClick={onClose} aria-label="关闭回放" data-testid="camera-playback-close">
          <X className="size-5" aria-hidden="true" />
        </PictureOverlayButton>
      ) : null}
    </div>
  );
}
