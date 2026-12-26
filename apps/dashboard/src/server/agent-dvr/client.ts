import "server-only";

import { unixMillisFromDotNetTicks } from "@/domain/camera/dotnet-ticks";

/**
 * Agent DVR did not return a usable snapshot -- covers a non-2xx response, a
 * transport-level failure (refused/timed out), and an empty body. Named to
 * mirror server/home-assistant/client.ts's HomeAssistantUnavailableError:
 * callers already know that vocabulary ("upstream is down right now", not a
 * caller mistake) and should not have to learn a second one for the second
 * upstream this dashboard depends on.
 */
export class AgentDvrUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentDvrUnavailableError";
  }
}

/**
 * One row of `/q/getEvents`'s JSON array, decoded. PLAN_REF.MD §2 (candidate
 * A, revived): earlier probing missed this endpoint entirely -- it lives
 * under `/q/`, not `/command.cgi` or `/api/*` -- and its own summary text
 * documents its shape only informally ("Return json array"), so this is
 * reverse-engineered from one measured real page (team-lead, 2026-09-10:
 * `{"ot":2,"oid":2,"c":"639246256719347428","d":16,"dd":16,
 * "fn":"2_2026-09-10_16-27-52_636.mkv","sb":5758160,"tg":"detected","ca":0,
 * "ai":0}`), not from a published schema.
 *
 * `filename` is carried here (unlike `AgentDvrRecordingRow`'s SQLite
 * counterpart, which at least has a stable-since-2026 module contract) but is
 * NOT re-exposed by anything above this client -- see
 * services/camera-recording-timeline.ts's Agent-DVR-API-backed function,
 * which drops it immediately after mapping. Same boundary
 * agent-dvr-recording-repository.ts's module doc states for the direct SQLite
 * read: Agent DVR's own filename never crosses this dashboard's public wire
 * contract, whether it arrived via a disk read or, as here, an HTTP response.
 *
 * `d` (not `dd`) is read as the segment's duration in seconds, matching
 * `AgentFile.DurationSeconds`'s role in the direct-read path. Team-lead
 * measured this across the REAL, FULL history for this camera on 2026-09-10
 * (all 988 rows, not just one sample): `d == dd` for every single row, with
 * byte-identical distributions (15s x280, 16s x273, 17s x117, 18s x34,
 * 21s x27, 19s x24; neither field is ever 0). Conclusion, written down so a
 * future reader does not have to re-derive it: **the distinction between `d`
 * and `dd` is unobservable on this camera's data, so nothing here may depend
 * on which one was picked.** `d` is read because it matches
 * `DurationSeconds`'s role by name; `dd` is left unread, not because a
 * semantic difference was found (988/988 agreement found none), but because
 * inventing one neither the spec nor the data supports would be a guess
 * wearing a measurement's clothes. If a future row is ever observed where
 * they disagree, THAT is new evidence this comment's premise no longer
 * holds -- re-open the question then, do not silently keep reading `d`.
 *
 * `sb` is read as `AgentFile.SizeBytes` -- the same field, same name, the
 * direct SQLite path already reads (agent-dvr-recording-repository.ts's
 * `AgentDvrPlaybackRow.sizeBytes`), present in the one measured sample
 * (`"sb":5758160`, PLAN_REF.MD §2.4.2) and in that section's own enumeration
 * of every key this endpoint returns. Unlike `d`/`dd` this has exactly one
 * known real value, not 988, so it is held to a lower evidentiary bar and a
 * future full-history measurement could still narrow it -- but there is no
 * competing field name to confuse it with the way `d`/`dd` confuse each
 * other. Missing or unparseable reads as `0`, the SAME safe direction the
 * SQLite repository already chose for the identical failure (a missing/NULL
 * `SizeBytes` there also reads as 0): "not finalised" costs a viewer a
 * retryable "still recording" message, where the other direction risks
 * handing a demuxer a file that is still being written.
 */
export interface AgentDvrEventRow {
  readonly filename: string;
  readonly createdTicks: bigint;
  readonly durationSeconds: number;
  readonly containsAlert: boolean;
  readonly containsAiAlert: boolean;
  readonly sizeBytes: number;
}

/** Convenience projection most callers actually want. */
export interface AgentDvrEventRowMs {
  readonly filename: string;
  readonly startMs: number;
  readonly durationSeconds: number;
  readonly containsAlert: boolean;
  readonly containsAiAlert: boolean;
  readonly sizeBytes: number;
}

export function toEventRowMs(row: AgentDvrEventRow): AgentDvrEventRowMs {
  return {
    filename: row.filename,
    startMs: unixMillisFromDotNetTicks(row.createdTicks),
    durationSeconds: row.durationSeconds,
    containsAlert: row.containsAlert,
    containsAiAlert: row.containsAiAlert,
    sizeBytes: row.sizeBytes,
  };
}

/**
 * `/q/getEvents`'s real top-level shape, measured against the live `.11`
 * server from inside the production container on 2026-09-11:
 *
 *     {"events": [{"ot":2,"oid":2,"c":"6392466990693791 07", "fn":"...", ...}, ...]}
 *
 * -- an OBJECT with an `events` array (1336 rows for this camera that day),
 * not the bare array the endpoint's own one-line summary ("Return json
 * array") describes and that this client used to require. That mismatch was
 * not theoretical: it made `GET /api/v1/camera/recordings` answer 503 on
 * EVERY request in production, because the route's catch-all turns any client
 * throw into "暂时无法读取摄像头录像索引". A public black-box run from a real
 * public vantage point (deploy/camera-accept/public-blackbox.sh, from
 * txcloud) is what surfaced it; no unit test could, because every fixture in
 * this repo was written from the same wrong assumption the client was.
 *
 * Both shapes are accepted rather than swapping one hard assumption for
 * another: the endpoint is undocumented and reverse-engineered, this build
 * returns the envelope, and a build that returns the bare array would
 * otherwise re-break the route the same silent way. Anything else is still a
 * hard error -- an unrecognised shape must not degrade to "zero recordings",
 * which is indistinguishable from a camera that recorded nothing.
 */
function eventRowsFromResponseBody(body: unknown): unknown[] | null {
  if (Array.isArray(body)) return body;
  if (typeof body === "object" && body !== null) {
    const events = (body as Record<string, unknown>).events;
    if (Array.isArray(events)) return events;
  }
  return null;
}

function toEventRow(raw: unknown): AgentDvrEventRow | null {
  if (typeof raw !== "object" || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const filename = row.fn;
  if (typeof filename !== "string" || filename.length === 0) return null;
  const createdRaw = row.c;
  if (typeof createdRaw !== "string" && typeof createdRaw !== "number") return null;
  let createdTicks: bigint;
  try {
    // `c` arrives as a JSON STRING in the measured sample
    // ("639246256719347428") -- almost certainly because, like
    // CreatedDateTicksUTC on the SQLite side, its magnitude is past
    // Number.MAX_SAFE_INTEGER and a JSON *number* would have silently lost
    // precision. BigInt(string) parses it exactly; BigInt(number) would only
    // be reached if some future Agent DVR version ever emits it unquoted.
    createdTicks = BigInt(createdRaw);
  } catch {
    return null;
  }
  const durationSeconds = Number(row.d);
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0) return null;
  // See this interface's own doc comment for why 0 (not finalised) is the
  // fallback for a missing/unparseable `sb`, rather than dropping the row.
  const sizeBytesRaw = Number(row.sb);
  const sizeBytes = Number.isFinite(sizeBytesRaw) && sizeBytesRaw > 0 ? sizeBytesRaw : 0;
  return {
    filename,
    createdTicks,
    durationSeconds,
    containsAlert: row.ca === 1 || row.ca === "1" || row.ca === true,
    containsAiAlert: row.ai === 1 || row.ai === "1" || row.ai === true,
    sizeBytes,
  };
}

/**
 * PLAN_CAM_NEXT.md WP-5 (team-lead review, 2026-09-11): the whitelisted
 * subset of `/q/getObjects`'s per-device `data` object this dashboard is
 * ever allowed to surface -- `connected`/`online`/`recording`/`detected`/
 * `width`/`height`, nothing else. Measured against the REAL `.11` device
 * (not guessed from the plan's description): a real GET to `q/getObjects`
 * returns `{settings, directories, locations, alertGroups, objectList:
 * [{id, typeID, name, directory, function, data: {online, recording, width,
 * height, connected, detected, ...many PTZ/schedule/UI-only fields...}}],
 * profiles, layouts}` -- `objectList[].data` is where every one of the six
 * whitelisted fields actually lives, alongside a much larger set of fields
 * (`name`, `directory`, `ptzid`, `alertsActive`, `mjpegStreamWidth`, ...)
 * this type deliberately never reads. There is no `fn`/`filename` anywhere
 * in this endpoint's real response at all (unlike `/q/getEvents`'s rows),
 * but the SAME discipline this file's `AgentDvrEventRow` already follows
 * (§1: Agent DVR's `fn` never crosses this dashboard's public wire contract)
 * applies here too: read by field NAME, never pass the raw `data` object
 * through -- tests/integration/agent-dvr-client-get-objects.test.ts asserts
 * this against a real HTTP server whose `data` object carries decoy
 * `fn`/`filename` keys, proving they cannot leak even if a future Agent DVR
 * build ever added one to this endpoint.
 */
export interface AgentDvrObjectStatus {
  readonly connected: boolean;
  readonly online: boolean;
  readonly recording: boolean;
  readonly detected: boolean;
  readonly width: number;
  readonly height: number;
}

function toObjectStatus(raw: unknown): AgentDvrObjectStatus | null {
  if (typeof raw !== "object" || raw === null) return null;
  const data = (raw as Record<string, unknown>).data;
  if (typeof data !== "object" || data === null) return null;
  const d = data as Record<string, unknown>;
  if (typeof d.connected !== "boolean" || typeof d.online !== "boolean" || typeof d.recording !== "boolean" || typeof d.detected !== "boolean") return null;
  if (typeof d.width !== "number" || typeof d.height !== "number") return null;
  return { connected: d.connected, online: d.online, recording: d.recording, detected: d.detected, width: d.width, height: d.height };
}

export interface AgentDvrSnapshotCredentials {
  readonly username: string;
  readonly password: string;
}

export interface AgentDvrSnapshot {
  readonly bytes: Buffer;
  readonly contentType: string;
}

/**
 * A requested pixel box for `grab.jpg`'s `size=WxH` parameter -- see
 * getSnapshot's own doc comment for what Agent DVR actually does with it
 * (PLAN_GO2RTC.md §7.3.1, measured against the real `.11` device). Named for
 * the parameter itself rather than "resolution": Agent DVR does not preserve
 * aspect ratio, so this is a box to stretch into, not a quality target.
 */
export interface AgentDvrSnapshotSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Talks to Agent DVR's own HTTP API on `.11` (LAN-only, PLAN_CAMERA.md §2.2)
 * over HTTP Basic auth -- the "Protect API" flag stage 0 turned on, see
 * deploy/agent-dvr-config. `grab.jpg` (PLAN_CAMERA.md §4, live snapshot) and
 * `/q/getEvents` (PLAN_REF.MD §2, the recording index) are wired up here --
 * one client, because both are the same authenticated third-party API, not
 * two independent upstreams.
 */
export class AgentDvrClient {
  constructor(
    private readonly baseUrl: string,
    private readonly credentials: AgentDvrSnapshotCredentials,
    private readonly timeoutMs: number,
    private readonly eventsTimeoutMs: number = timeoutMs,
  ) {}

  /**
   * `size`, when given, is sent as Agent DVR's `size=WxH` query parameter --
   * measured (PLAN_GO2RTC.md §7.3.1, 2026-09-10, against the real `.11`
   * device) to be the ONLY size parameter Agent DVR honours (`w=` is
   * silently ignored, still returning the server's own default 320x240) and
   * to be a hard stretch target, not an aspect-ratio-preserving resize:
   * Agent DVR crops nothing and pads nothing, it scales to exactly the
   * requested box (confirmed via `size=3840x2160` returning 3000x2160 -- the
   * per-side cap, not the 3000x1688 a preserved-aspect resize would give).
   * Callers must therefore request a box already matching the source's own
   * aspect ratio (2560x1440, 16:9 -- PLAN_CAMERA.md:61) or reintroduce the
   * exact distortion this parameter exists to fix. Omitted, this call keeps
   * Agent DVR's undocumented default (320x240) unchanged, for callers with
   * no opinion on size.
   */
  async getSnapshot(objectId: number, size?: AgentDvrSnapshotSize): Promise<AgentDvrSnapshot> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const url = new URL("grab.jpg", this.baseUrl);
      url.searchParams.set("oid", String(objectId));
      if (size) url.searchParams.set("size", `${size.width}x${size.height}`);
      const basic = Buffer.from(`${this.credentials.username}:${this.credentials.password}`).toString("base64");
      const response = await fetch(url, {
        headers: { Authorization: `Basic ${basic}` },
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AgentDvrUnavailableError(`Agent DVR returned HTTP ${response.status}`);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.byteLength === 0) {
        // A 200 with an empty body is Agent DVR's real behaviour for an
        // object id it doesn't recognise -- treated the same as "unavailable"
        // rather than served as a zero-byte "image" the browser would just
        // render as a broken-image icon with no explanation.
        throw new AgentDvrUnavailableError("Agent DVR returned an empty snapshot body");
      }
      return { bytes, contentType: response.headers.get("content-type") ?? "image/jpeg" };
    } catch (error) {
      if (error instanceof AgentDvrUnavailableError) throw error;
      throw new AgentDvrUnavailableError("Agent DVR did not respond before the configured timeout");
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One page of `/q/getEvents` for one device, newest-first. `beforeTicksExclusive`,
   * when given, is sent as `enddate` -- measured against the real server
   * (team-lead, 2026-09-10, by isolating one pivot row and diffing the
   * filtered/unfiltered counts): `enddate=X` returns only rows with `c < X`,
   * strictly exclusive of X itself. That is the property this client's caller
   * depends on for correct pagination: feeding the last-received `c` back in
   * as the next `enddate` can neither re-deliver that row nor skip the one
   * right after it. Omitted (null) asks for the most recent history with no
   * upper bound.
   *
   * Deliberately does NOT loop internally, and deliberately does not stop at
   * any particular row count. PLAN_REF.MD §2 (measured 2026-09-10 against the
   * real server, all 988 rows for this camera): this build returns everything
   * in ONE response, contradicting the spec's own documented "400 events per
   * page" -- so a `while (page.length === 400)` loop would work on paper and
   * silently never paginate at all in production, then truncate history
   * without any error the day a build that DOES enforce a cap ships. The
   * pagination DECISION -- whether a page indicates more history remains --
   * belongs entirely to the caller (services/camera-recording-timeline.ts),
   * which must detect "more may remain" from whether backward progress was
   * made (the page's oldest `c` is older than the cursor that produced it),
   * never from a row-count constant this server does not actually enforce.
   */
  async getEvents(objectId: number, objectTypeId: number, beforeTicksExclusive: bigint | null): Promise<AgentDvrEventRow[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.eventsTimeoutMs);
    try {
      const url = new URL("q/getEvents", this.baseUrl);
      url.searchParams.set("oid", String(objectId));
      url.searchParams.set("ot", String(objectTypeId));
      if (beforeTicksExclusive !== null) url.searchParams.set("enddate", beforeTicksExclusive.toString());
      const basic = Buffer.from(`${this.credentials.username}:${this.credentials.password}`).toString("base64");
      const response = await fetch(url, {
        headers: { Authorization: `Basic ${basic}` },
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AgentDvrUnavailableError(`Agent DVR returned HTTP ${response.status}`);
      }
      const body: unknown = await response.json();
      const rows = eventRowsFromResponseBody(body);
      if (rows === null) {
        throw new AgentDvrUnavailableError("Agent DVR's /q/getEvents returned neither a JSON array nor an {events: [...]} envelope");
      }
      return rows.map(toEventRow).filter((row): row is AgentDvrEventRow => row !== null);
    } catch (error) {
      if (error instanceof AgentDvrUnavailableError) throw error;
      throw new AgentDvrUnavailableError("Agent DVR did not respond before the configured timeout");
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * PLAN_CAM_NEXT.md WP-5's "后端视频状态" node (team-lead review,
   * 2026-09-11): a whitelisted read of one device's live status from
   * `/q/getObjects`. Same authenticated third-party API this class already
   * talks to for `grab.jpg`/`q/getEvents` -- this class's own doc comment
   * ("one client, because both are the same authenticated third-party API,
   * not two independent upstreams") is exactly the reasoning for adding a
   * method here instead of a second client.
   *
   * Returns `null` (never throws) when `objectId`/`objectTypeId` do not
   * match any entry in `objectList`, or when the matched entry's `data`
   * object is missing one of the six whitelisted fields -- both are "this
   * device cannot answer that question right now", not a transport failure,
   * and the caller (media-chain.ts's backend-video-status node) treats
   * `null` as `unknown`, the same as every other node in that diagram.
   * Throws `AgentDvrUnavailableError` only for actual transport/HTTP
   * failures, matching `getSnapshot`/`getEvents`'s own convention.
   */
  async getObjects(objectId: number, objectTypeId: number): Promise<AgentDvrObjectStatus | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const url = new URL("q/getObjects", this.baseUrl);
      const basic = Buffer.from(`${this.credentials.username}:${this.credentials.password}`).toString("base64");
      const response = await fetch(url, {
        headers: { Authorization: `Basic ${basic}` },
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AgentDvrUnavailableError(`Agent DVR returned HTTP ${response.status}`);
      }
      const body: unknown = await response.json();
      const objectList = typeof body === "object" && body !== null ? (body as Record<string, unknown>).objectList : undefined;
      if (!Array.isArray(objectList)) {
        throw new AgentDvrUnavailableError("Agent DVR's /q/getObjects did not return an objectList array");
      }
      const match = objectList.find(
        (entry) => typeof entry === "object" && entry !== null && (entry as Record<string, unknown>).id === objectId && (entry as Record<string, unknown>).typeID === objectTypeId,
      );
      return match === undefined ? null : toObjectStatus(match);
    } catch (error) {
      if (error instanceof AgentDvrUnavailableError) throw error;
      throw new AgentDvrUnavailableError("Agent DVR did not respond before the configured timeout");
    } finally {
      clearTimeout(timer);
    }
  }
}
