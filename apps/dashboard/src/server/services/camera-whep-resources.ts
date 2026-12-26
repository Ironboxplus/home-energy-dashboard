import "server-only";

import { randomUUID } from "node:crypto";

/**
 * The WHEP resources this server has opened on `.11`'s go2rtc on a browser's
 * behalf, so the browser can trickle its ICE candidates to them (PATCH) and
 * release them (DELETE) -- PLAN_CAM_ICE_TRICKLE: POST the offer at once and
 * send candidates as they are found, instead of waiting up to 15s for
 * gathering to finish before saying anything.
 *
 * go2rtc's own Location header names an address on `.11`, which the browser
 * must never learn (signal/route.ts's original reason for dropping it). So
 * the browser gets an opaque id instead, and the real URL stays here, bound
 * to the X-Camera-Session-ID that created it: a different tab (or anyone who
 * merely saw the id) cannot touch someone else's connection.
 *
 * In memory only, like cameraIceSessions: a process restart forgets every
 * entry, which costs at most the rest of an in-flight trickle -- the
 * connection itself does not depend on it, since go2rtc also learns the
 * browser's addresses from the connectivity checks those addresses send.
 */

export type WhepResource = {
  readonly upstreamUrl: string;
  readonly ownerSessionId: string;
  readonly etag: string | null;
  readonly expiresAt: number;
};

/** Long enough for a trickle and a normal viewing session's DELETE; the entry
 * is only a forwarding address, the media session does not depend on it. */
export const WHEP_RESOURCE_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_RESOURCES = 256;

export class WhepResourceRegistry {
  private readonly entries = new Map<string, WhepResource>();

  constructor(private readonly now: () => number = Date.now, private readonly newId: () => string = randomUUID) {}

  /**
   * Older entries for the same ownerSessionId are deliberately kept: a rung
   * escalation or a lock-screen resume reuses the session id while the
   * previous connection is still open, and dropping its entry here would turn
   * that connection's later DELETE into a no-op that never reaches go2rtc. An
   * entry orphaned by a tab that died without DELETE costs one map slot until
   * the TTL or the MAX_RESOURCES cap removes it.
   */
  register(upstreamUrl: string, ownerSessionId: string, etag: string | null): string {
    this.sweep();
    if (this.entries.size >= MAX_RESOURCES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    const id = this.newId();
    this.entries.set(id, { upstreamUrl, ownerSessionId, etag, expiresAt: this.now() + WHEP_RESOURCE_TTL_MS });
    return id;
  }

  /** The resource, only for the session that created it and only while fresh. */
  lookup(id: string, requesterSessionId: string | null): WhepResource | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(id);
      return null;
    }
    return requesterSessionId !== null && requesterSessionId === entry.ownerSessionId ? entry : null;
  }

  updateEtag(id: string, etag: string | null): void {
    const entry = this.entries.get(id);
    if (entry && etag) this.entries.set(id, { ...entry, etag });
  }

  forget(id: string): void {
    this.entries.delete(id);
  }

  get size(): number {
    return this.entries.size;
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(id);
  }
}

export const cameraWhepResources = new WhepResourceRegistry();

export const WHEP_RESOURCE_PATH_PREFIX = "/api/v1/camera/signal/resource/";
