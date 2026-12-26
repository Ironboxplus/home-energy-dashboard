import type { CameraGpuSample } from "@/contracts/camera-gpu";

/** From this share on the chip turns amber: the card is close to what it can do. */
export const GPU_BUSY_PERCENT = 90;

/** The one number on the chip: whichever of decoder, encoder and whole card is busiest. */
export function gpuLoadPercent(sample: Pick<CameraGpuSample, "gpu" | "enc" | "dec">): number {
  return Math.max(sample.dec, sample.enc, sample.gpu);
}

export function gpuChipLabel(sample: CameraGpuSample): string {
  return `显卡 ${gpuLoadPercent(sample)}%`;
}

export function gpuChipDetail(sample: CameraGpuSample): string {
  return `解码 ${sample.dec}% · 编码 ${sample.enc}% · 整体 ${sample.gpu}%`;
}

export function gpuIsBusy(sample: CameraGpuSample): boolean {
  return gpuLoadPercent(sample) >= GPU_BUSY_PERCENT;
}

/**
 * Takes the bytes of an SSE body piece by piece and returns the `data:` lines
 * that are complete. A line cut in two by a network read is held back until
 * its newline arrives. Comments, `event:` lines and blank lines are not data.
 */
export class SseDataLines {
  #pending = "";

  push(chunk: string): string[] {
    this.#pending += chunk;
    const lines = this.#pending.split(/\r?\n/);
    this.#pending = lines.pop() ?? "";
    const out: string[] = [];
    for (const line of lines) {
      if (line.startsWith("data:")) out.push(line.slice(5).trimStart());
    }
    return out;
  }
}
