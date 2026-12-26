import "server-only";

import type { CampusLocationSnapshot } from "@/contracts/campus-location";

export type LocationStreamEvent = {
  readonly event: "snapshot" | "update";
  readonly data: CampusLocationSnapshot;
};

export type LocationStreamListener = (frame: LocationStreamEvent) => void;

/**
 * Authenticated SSE fan-out for live campus location updates
 * (PLAN-2026-12-17-campus-live-location.md §2.2).
 *
 * Kept strictly separate from the public `/api/v1/events` EventBroker so
 * personal location data can never leak to unauthenticated energy viewers.
 */
export class LocationStreamHub {
  readonly #listeners = new Set<LocationStreamListener>();

  publish(snapshot: CampusLocationSnapshot): void {
    for (const listener of this.#listeners) {
      listener({ event: "update", data: snapshot });
    }
  }

  subscribe(listener: LocationStreamListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get listenerCount(): number {
    return this.#listeners.size;
  }
}

const hubKey = "__homeEnergyCampusLocationStreamHub";

export function getLocationStreamHub(): LocationStreamHub {
  const holder = globalThis as typeof globalThis & { [hubKey]?: LocationStreamHub };
  holder[hubKey] ??= new LocationStreamHub();
  return holder[hubKey];
}
