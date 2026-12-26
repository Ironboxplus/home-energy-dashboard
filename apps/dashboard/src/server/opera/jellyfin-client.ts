import "server-only";

import { readFileSync } from "node:fs";
import { cleanOperaTitle, collectionFromRelativePath, sortOperaCatalog } from "@/domain/opera/catalog-order";
import { getServerEnvironment } from "@/server/env";

/**
 * Jellyfin did not return a usable response -- covers a non-2xx status, a
 * transport-level failure (refused/timed out) and a malformed body. Named to
 * match server/home-assistant/client.ts's HomeAssistantUnavailableError and
 * server/agent-dvr/client.ts's AgentDvrUnavailableError: this is the third
 * upstream this dashboard depends on and callers already know the
 * vocabulary ("upstream is down right now", not a caller mistake).
 */
export class JellyfinUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JellyfinUnavailableError";
  }
}

export type JellyfinConfig = {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly userId: string;
  /** As `.11` (Jellyfin's own host) sees it, e.g. `D:\opera`. */
  readonly libraryRoot: string;
  readonly timeoutMs?: number;
  /** How long a catalog counts as fresh; default CATALOG_CACHE_TTL_MS. */
  readonly catalogTtlMs?: number;
};

/**
 * Reads OPERA_JELLYFIN_* and the mounted API key file. Returns null --
 * never throws -- when any piece is missing: "戏曲 service not configured
 * here" is this feature's normal off-by-default state (PLAN_GO2RTC_DATA.md
 * §2.5), not a startup failure, and every caller (the three /api/v1/opera/*
 * routes) turns null into the same 503 "戏曲服务暂时不可用".
 */
export function getJellyfinConfig(): JellyfinConfig | null {
  const environment = getServerEnvironment();
  if (!environment.OPERA_JELLYFIN_URL || !environment.OPERA_JELLYFIN_API_KEY_FILE || !environment.OPERA_JELLYFIN_USER_ID || !environment.OPERA_JELLYFIN_LIBRARY_ROOT) {
    return null;
  }
  let apiKey: string;
  try {
    apiKey = readFileSync(environment.OPERA_JELLYFIN_API_KEY_FILE, "utf8").trim();
  } catch {
    return null;
  }
  if (!apiKey) return null;
  return { baseUrl: environment.OPERA_JELLYFIN_URL, apiKey, userId: environment.OPERA_JELLYFIN_USER_ID, libraryRoot: environment.OPERA_JELLYFIN_LIBRARY_ROOT, timeoutMs: environment.OPERA_JELLYFIN_TIMEOUT_MS };
}

const TICKS_PER_SECOND = 10_000_000;

/** One trickplay resolution, Jellyfin's own field names decoded into this project's casing. */
export type JellyfinTrickplay = {
  readonly width: number;
  readonly height: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly thumbnailCount: number;
  /** Milliseconds, Jellyfin's own unit -- not converted here. */
  readonly interval: number;
};

export type JellyfinCatalogItem = {
  readonly id: string;
  readonly categoryName: string;
  /** The 合集 folder under the 剧种, "" when none (domain/opera/catalog-order.ts). */
  readonly collection: string;
  /** Cleaned for reading: no running number, no repeated 剧种 name. */
  readonly title: string;
  /** The uploader's running number, kept only for ordering. */
  readonly number: number | null;
  readonly overview: string;
  readonly durationSeconds: number;
  readonly positionSeconds: number;
  readonly playedPercentage: number;
  /** The configured user's Jellyfin favourite flag; false when UserData carries none. */
  readonly favorite: boolean;
  /** Relative to libraryRoot, forward-slash separated. Null when Path fell outside the configured root -- refused, not guessed at. */
  readonly relativePath: string | null;
  readonly trickplay: JellyfinTrickplay | null;
};

// Jellyfin's own /Items response shape (measured against the public API
// documentation, not a live server -- there is no Jellyfin instance in this
// sandbox to verify byte-for-byte; deploy/opera-jellyfin/README.md's
// verification step is what confirms this against the real deployment).
type RawTrickplayResolution = { Width: number; Height: number; TileWidth: number; TileHeight: number; ThumbnailCount: number; Interval: number };
type RawItem = {
  Id: string;
  Name: string;
  Path?: string;
  Overview?: string;
  RunTimeTicks?: number;
  // IsFavorite is UserItemDataDto.IsFavorite (MediaBrowser.Model/Dto/UserItemDataDto.cs).
  UserData?: { PlaybackPositionTicks?: number; PlayedPercentage?: number; IsFavorite?: boolean };
  Trickplay?: Record<string, Record<string, RawTrickplayResolution>>;
};
type RawItemsResponse = { Items?: RawItem[] };

/**
 * The first mediaSource's smallest-width trickplay resolution, per
 * PLAN_GO2RTC_DATA.md §2.5 ("取第一条 mediaSource 的最小宽度档"). Smallest,
 * not largest: the scrub preview is a small on-screen box, and the smallest
 * resolution Jellyfin generated is the one closest to that box's own size --
 * using a larger one would mean go2rtc reads and the browser decodes a
 * bigger sprite sheet than the preview will ever show.
 */
export function firstTrickplayResolution(trickplay: RawItem["Trickplay"]): JellyfinTrickplay | null {
  if (!trickplay) return null;
  const firstSource = Object.values(trickplay)[0];
  if (!firstSource) return null;
  let smallest: RawTrickplayResolution | null = null;
  for (const resolution of Object.values(firstSource)) {
    if (!smallest || resolution.Width < smallest.Width) smallest = resolution;
  }
  if (!smallest) return null;
  return { width: smallest.Width, height: smallest.Height, tileWidth: smallest.TileWidth, tileHeight: smallest.TileHeight, thumbnailCount: smallest.ThumbnailCount, interval: smallest.Interval };
}

/**
 * `absolutePath` (as Jellyfin's own host reports it, backslashes and all)
 * relative to `libraryRoot`, forward-slash separated -- or null when it is
 * not actually under that root. Refusing rather than best-effort-stripping a
 * prefix matters here: an item whose Path escaped the configured root must
 * never be turned into a data-session scope entry (PLAN_GO2RTC_DATA.md
 * §0.3①'s "go2rtc still re-validates independently" backstop starts with
 * this server never handing it a path outside the root to begin with).
 */
export function relativeToLibraryRoot(absolutePath: string, libraryRoot: string): string | null {
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedPath = normalize(absolutePath);
  const normalizedRoot = normalize(libraryRoot);
  if (normalizedPath.toLowerCase() === normalizedRoot.toLowerCase()) return null;
  const prefix = `${normalizedRoot}/`;
  if (normalizedPath.toLowerCase().startsWith(prefix.toLowerCase())) {
    return normalizedPath.slice(prefix.length);
  }
  return null;
}

/** The top-level directory a relative path lives under -- this project's category name (京剧/豫剧/河北梆子). */
export function categoryFromRelativePath(relativePath: string): string {
  const [first] = relativePath.split("/");
  return first && first.length > 0 ? first : "戏曲";
}

/** relativePath with its extension removed, for building the sibling `.trickplay/` directory Jellyfin writes next to the source file. */
export function relativePathWithoutExtension(relativePath: string): string {
  const lastDot = relativePath.lastIndexOf(".");
  const lastSlash = relativePath.lastIndexOf("/");
  return lastDot > lastSlash ? relativePath.slice(0, lastDot) : relativePath;
}

/** How many indexed sprite-sheet tiles a trickplay resolution's own thumbnail count spreads across (Jellyfin packs tileWidth*tileHeight thumbnails per sheet). */
export function trickplaySheetCount(trickplay: JellyfinTrickplay): number {
  const perSheet = trickplay.tileWidth * trickplay.tileHeight;
  if (perSheet <= 0 || trickplay.thumbnailCount <= 0) return 0;
  return Math.ceil(trickplay.thumbnailCount / perSheet);
}

/**
 * One sprite-sheet tile's path relative to libraryRoot, matching Jellyfin's
 * own "save trickplay with media" layout: `<video dir>/<video name without
 * extension>.trickplay/<width> - <tileW>x<tileH>/<index>.jpg`.
 */
export function trickplayTileRelativePath(relativePath: string, trickplay: JellyfinTrickplay, index: number): string {
  const withoutExtension = relativePathWithoutExtension(relativePath);
  return `${withoutExtension}.trickplay/${trickplay.width} - ${trickplay.tileWidth}x${trickplay.tileHeight}/${index}.jpg`;
}

let cachedCatalog: { at: number; items: JellyfinCatalogItem[] } | null = null;
let catalogInFlight: Promise<JellyfinCatalogItem[]> | null = null;
const CATALOG_CACHE_TTL_MS = 60_000;

/** Test-only: clears the process-wide 60s catalog cache so a test does not depend on Date.now() drift across the suite's own wall-clock time. */
export function resetJellyfinCatalogCacheForTests(): void {
  cachedCatalog = null;
  catalogInFlight = null;
}

export class JellyfinClient {
  constructor(
    private readonly config: JellyfinConfig,
    private readonly timeoutMs = config.timeoutMs ?? 5_000,
  ) {}

  private authHeader(): string {
    return `MediaBrowser Token="${this.config.apiKey}"`;
  }

  private async request(path: string, init: RequestInit & { params?: Record<string, string> } = {}, readJson = false): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const url = new URL(path, this.config.baseUrl);
      for (const [key, value] of Object.entries(init.params ?? {})) url.searchParams.set(key, value);
      const response = await fetch(url, {
        ...init,
        headers: { Authorization: this.authHeader(), ...(init.headers ?? {}) },
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok) throw new JellyfinUnavailableError(`Jellyfin returned HTTP ${response.status}`);
      // Keep the timeout active until the catalog body has arrived too.
      return readJson ? await response.json() : undefined;
    } catch (error) {
      if (error instanceof JellyfinUnavailableError) throw error;
      if (error instanceof SyntaxError) throw new JellyfinUnavailableError("Jellyfin returned invalid JSON");
      throw new JellyfinUnavailableError("Jellyfin did not respond before the configured timeout");
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Every playable item Jellyfin's library knows about, mapped to this
   * project's own shape -- Path never leaves this method un-normalized (an
   * item whose Path is missing or escapes libraryRoot is dropped, not
   * passed through with a null path the caller might forget to check).
   * Cached in-process for 60s (PLAN_GO2RTC_DATA.md §2.5): a poster wall
   * re-render is not a reason to re-hit Jellyfin. Returned in 换台 order
   * (剧种, 合集, running number), with titles cleaned for reading.
   */
  async listCatalog(): Promise<JellyfinCatalogItem[]> {
    // Older than the TTL, the last catalog still answers at once while a
    // fresh one is read behind it (user, 2026-10-07: opera "响应慢"): every
    // minute, one visit used to wait on Jellyfin walking the whole library.
    // Only the very first read after a restart waits. One read at a time.
    if (cachedCatalog) {
      if (Date.now() - cachedCatalog.at >= (this.config.catalogTtlMs ?? CATALOG_CACHE_TTL_MS)) void this.refreshCatalog().catch(() => undefined);
      return cachedCatalog.items;
    }
    return this.refreshCatalog();
  }

  private refreshCatalog(): Promise<JellyfinCatalogItem[]> {
    catalogInFlight ??= this.readCatalog().finally(() => { catalogInFlight = null; });
    return catalogInFlight;
  }

  private async readCatalog(): Promise<JellyfinCatalogItem[]> {
    // UserData rides along with no extra Fields entry: in the v12.1 source,
    // DtoOptions() starts with EnableUserData = true and ItemsController only
    // overrides it when the caller passes `enableUserData` (AddAdditionalDto-
    // Options in Jellyfin.Api/Extensions/DtoExtensions.cs), which this read does
    // not; DtoService fills UserData whenever a user is given and EnableUserData
    // holds (Emby.Server.Implementations/Dto/DtoService.cs). `userId` below is
    // what supplies the user -- so IsFavorite is that user's own flag.
    const body = await this.request("/Items", {
      params: {
        userId: this.config.userId,
        Recursive: "true",
        IncludeItemTypes: "Movie,Video,Episode",
        Fields: "Path,Overview,Trickplay",
        SortBy: "SortName",
      },
    }, true) as RawItemsResponse;
    const items: JellyfinCatalogItem[] = [];
    for (const item of body.Items ?? []) {
      if (!item.Path) continue;
      const relativePath = relativeToLibraryRoot(item.Path, this.config.libraryRoot);
      if (relativePath === null) continue;
      const categoryName = categoryFromRelativePath(relativePath);
      const { title, number } = cleanOperaTitle(item.Name, categoryName);
      items.push({
        id: item.Id,
        categoryName,
        collection: collectionFromRelativePath(relativePath),
        title,
        number,
        overview: item.Overview ?? "",
        durationSeconds: item.RunTimeTicks ? item.RunTimeTicks / TICKS_PER_SECOND : 0,
        positionSeconds: item.UserData?.PlaybackPositionTicks ? item.UserData.PlaybackPositionTicks / TICKS_PER_SECOND : 0,
        playedPercentage: item.UserData?.PlayedPercentage ?? 0,
        favorite: item.UserData?.IsFavorite === true,
        relativePath,
        trickplay: firstTrickplayResolution(item.Trickplay),
      });
    }
    // The 换台 order, fixed here once so the shelf and the feed never disagree.
    // (The parts of one play run in part order, whatever the uploader numbered them.)
    const ordered = sortOperaCatalog(items, (item) => ({ category: item.categoryName, collection: item.collection, number: item.number, title: item.title }));
    cachedCatalog = { at: Date.now(), items: ordered };
    return ordered;
  }

  async findItem(itemId: string): Promise<JellyfinCatalogItem | null> {
    const items = await this.listCatalog();
    return items.find((item) => item.id === itemId) ?? null;
  }

  /**
   * Stores where the viewer is in `itemId`, as the configured user's own
   * resume point -- the `UserData.PlaybackPositionTicks` listCatalog reads
   * back for 继续观看.
   *
   * Not /Sessions/Playing{,/Progress,/Stopped}: checked against the v12.1
   * source, a request made with an API key carries no user, so the session
   * those calls create has none either, and SessionManager.OnPlaybackStopped
   * saves the position for each of the session's users -- i.e. nobody. They
   * answer 204 and remember nothing. /UserItems/{id}/UserData names the user
   * explicitly (an API key counts as an administrator, which may write
   * another user's data) and saves only the fields sent, so play counts and
   * everything else are left alone.
   */
  async savePosition(itemId: string, positionSeconds: number): Promise<void> {
    await this.request(`/UserItems/${encodeURIComponent(itemId)}/UserData`, {
      method: "POST",
      params: { userId: this.config.userId },
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ PlaybackPositionTicks: Math.round(positionSeconds * TICKS_PER_SECOND) }),
    });
  }

  /** The anonymous primary-image endpoint go2rtc reads over loopback (PLAN_GO2RTC_DATA.md §0.3④) -- never fetched by this server. */
  posterPath(itemId: string): string {
    return `/Items/${itemId}/Images/Primary`;
  }
}
