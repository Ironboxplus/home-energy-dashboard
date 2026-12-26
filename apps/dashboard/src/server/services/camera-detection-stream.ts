import "server-only";

import type { CameraDetectionMark } from "@/contracts/camera-detections";

export type DetectionStreamListener = (mark: CameraDetectionMark) => void;

/**
 * The toast feed's hub (PLAN_CAM_YOLO.md §5.2): marks that are new AND fresh
 * go in from the PUT route, every open camera page comes out. Memory only --
 * what a page missed while closed is the stored marks' business, not a replay
 * queue. One instance per server process.
 */
export class DetectionStreamHub {
  readonly #listeners = new Set<DetectionStreamListener>();

  publish(mark: CameraDetectionMark): void {
    for (const listener of this.#listeners) listener(mark);
  }

  subscribe(listener: DetectionStreamListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get listenerCount(): number {
    return this.#listeners.size;
  }
}

const hubKey = "__homeEnergyDetectionStreamHub";

/** The process-wide hub, kept on globalThis so a dev-mode module reload does not split it in two. */
export function getDetectionStreamHub(): DetectionStreamHub {
  const holder = globalThis as typeof globalThis & { [hubKey]?: DetectionStreamHub };
  holder[hubKey] ??= new DetectionStreamHub();
  return holder[hubKey];
}
