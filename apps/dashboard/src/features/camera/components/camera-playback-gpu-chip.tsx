"use client";

import { Badge } from "@/components/ui/badge";
import type { CameraGpuSample } from "@/contracts/camera-gpu";
import { gpuChipDetail, gpuChipLabel, gpuIsBusy } from "@/domain/camera/gpu-load";

/**
 * 「显卡 N%」 at the top left of the picture, clear of the toolbar on the right: how busy the home computer's graphics
 * card is, the largest of decode, encode and overall. Amber from 90%. Not a
 * button, so it takes no taps; the breakdown is its tooltip and accessible
 * name. Nothing is drawn without a reading.
 */
export function CameraPlaybackGpuChip({ sample }: { sample: CameraGpuSample | null }) {
  if (!sample) return null;
  const busy = gpuIsBusy(sample);
  return (
    <Badge
      variant={busy ? "warning" : "neutral"}
      data-testid="camera-playback-gpu"
      data-busy={busy ? "true" : "false"}
      data-sampled-at={sample.at}
      title={gpuChipDetail(sample)}
      aria-label={`${gpuChipLabel(sample)}，${gpuChipDetail(sample)}`}
      className={busy ? "tabular-nums" : "bg-black/45 tabular-nums text-white backdrop-blur-sm"}
    >
      {gpuChipLabel(sample)}
    </Badge>
  );
}

/** Where the chip sits: the picture's top left corner. */
export function CameraPlaybackGpuSlot({ sample }: { sample: CameraGpuSample | null }) {
  if (!sample) return null;
  return (
    <div data-testid="camera-playback-gpu-slot" className="pointer-events-none absolute left-3 top-[3.75rem] z-10 min-[480px]:top-4">
      <CameraPlaybackGpuChip sample={sample} />
    </div>
  );
}
