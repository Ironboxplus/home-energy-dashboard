import type { WatchHistory } from "@/domain/opera/recommend";

const STORAGE_KEY = "opera-watch-history";
/** Enough for months of watching; the oldest go first. */
const MAX_ENTRIES = 400;

/**
 * What was watched on this device and when, for 为您推荐
 * (domain/opera/recommend.ts). Kept on the device only: it says which 剧种
 * this viewer returns to, nothing the server needs. Private mode, or storage
 * refused: an empty history, and recommendations by catalogue order alone.
 */
export function readWatchHistory(): WatchHistory {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object") return {};
    const history: Record<string, { at: number; finished: boolean }> = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      const value = entry as { at?: unknown; finished?: unknown } | null;
      if (value && typeof value.at === "number" && Number.isFinite(value.at)) history[id] = { at: value.at, finished: value.finished === true };
    }
    return history;
  } catch {
    return {};
  }
}

export function noteWatched(id: string, finished: boolean): void {
  try {
    const history = { ...readWatchHistory() };
    history[id] = { at: Date.now(), finished: finished || history[id]?.finished === true };
    const kept = Object.entries(history).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_ENTRIES);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Private mode: nothing remembered.
  }
}
