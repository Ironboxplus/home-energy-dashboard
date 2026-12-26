// PLAN_GO2RTC.md §9: prove a live go2rtc host actually serves every stream
// the dashboard's quality picker can ask for, BEFORE the new dashboard is
// deployed in front of it. §9.3's mandated order is:
//
//   1. add cam158_1080/cam158_720/cam158_480 to `.11`'s real go2rtc.yaml,
//      restart go2rtc, run THIS SCRIPT against it and get a clean pass.
//   2. only then deploy the new dashboard.
//
// Reversing that order is the near-miss this exists to prevent: on
// 2026-09-09 the dashboard's default quality tier pointed at `cam158_720`
// while `.11` still ran the old single-stream go2rtc.yaml with no such
// name -- confirmed by hand, hitting the real API (`cam158` -> 200,
// `cam158_480`/`cam158_720`/`cam158_1080` -> 404). Production was fine that
// day only because the container image happened to predate the feature by
// 2.5 hours. Ship the new dashboard first in a world without that accident
// and every viewer's default tier 404s -- a blackout, not a degradation.
//
// The required stream names are IMPORTED from
// domain/camera/go2rtc-quality-streams.ts -- the exact module the signal
// route itself imports -- not re-typed here. Re-listing them would rebuild
// the identical self-referential trap task #15 diagnosed for
// compose.yaml/env.ts: a check that hand-copies its own expectation set
// can never notice that copy silently drifting from the real source, and a
// preflight script is exactly a check.
//
// Usage:
//   node --import tsx scripts/preflight-go2rtc-streams.ts [base-url]
//
// `base-url` defaults to $GO2RTC_API_BASE_URL, then to
// http://192.168.4.100:1984 (go2rtc.yaml.example's own `api.listen`
// address -- the address this script is MOST useful pointed at, since it's
// the one a browser can never reach directly and the one every real
// incident so far has involved).
//
// Rung 1 (go2rtc's own nvenc stream) is checked too, but ONLY if
// $CAMERA_SIGNAL_RUNG1_URL is set in this process's environment -- read the
// same env var the dashboard itself reads, and derive the required stream
// name from its own `?src=` query parameter, exactly as
// app/api/v1/camera/signal/route.ts does at request time. Unset is
// production's real state today (PLAN_GO2RTC.md §9.3 step 3 is a separate,
// later deploy step), so unset must mean "not required", not "warn every
// time": a preflight that cries wolf about a rung nobody has turned on yet
// is a preflight people learn to ignore, and then it isn't there for the
// one run where rung 1 actually is configured and actually is broken.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { QUALITY_TO_STREAM } from "@/domain/camera/go2rtc-quality-streams";

const DEFAULT_BASE_URL = "http://192.168.4.100:1984";
const PROBE_TIMEOUT_MS = 5_000;

type Check = {
  readonly rung: 0 | 1;
  readonly quality: string; // the QUALITY_TO_STREAM key for rung 0, or "n/a" for rung 1
  readonly stream: string;
};

type CheckResult = Check & { readonly ok: boolean; readonly detail: string };

/**
 * A raw node:http/node:https request, deliberately NOT `fetch`. This is the
 * one thing this script must get right or it is worse than useless: go2rtc
 * on `.11` is loopback/LAN-only, and a corporate/system HTTP(S) proxy
 * intercepts a request to a private address and answers with something like
 * a 503 of its own -- the probe then reports "stream missing" for every
 * name, indistinguishable from a real outage, on a host that is actually
 * fine. apps/dashboard/scripts/run-camera-playback-e2e.ps1 hit exactly this
 * with PowerShell's Invoke-WebRequest (fixed there with -NoProxy) -- same
 * failure mode, different HTTP client. node:http/node:https's own
 * `request()` never consults HTTP_PROXY/HTTPS_PROXY/NO_PROXY or any
 * OS-level proxy setting on its own; only an explicitly supplied `agent`
 * (e.g. an https-proxy-agent) could route through one, and this file never
 * supplies one. That is a stronger guarantee than avoiding a *conditionally*
 * proxy-aware client: Node's global `fetch` is a moving target here (recent
 * Node versions can opt `fetch` into honouring HTTP_PROXY/HTTPS_PROXY
 * automatically, via a flag/env var that could be set somewhere in a
 * deployer's shell without this script's knowledge), so this deliberately
 * does not use it.
 */
function rawGet(url: URL): Promise<{ status: number }> {
  const requestFn = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolvePromise, reject) => {
    const req = requestFn(url, { method: "GET", timeout: PROBE_TIMEOUT_MS }, (res) => {
      res.resume(); // drain the body; only the status code matters here
      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0 }));
    });
    req.on("timeout", () => req.destroy(new Error(`no response within ${PROBE_TIMEOUT_MS}ms`)));
    req.on("error", reject);
    req.end();
  });
}

/** Every rung-0 stream QUALITY_TO_STREAM can ask for -- the same map the signal route imports, deduplicated. */
function requiredRung0Checks(): Check[] {
  const seen = new Set<string>();
  const checks: Check[] = [];
  for (const [quality, stream] of Object.entries(QUALITY_TO_STREAM)) {
    if (typeof stream !== "string" || seen.has(stream)) continue;
    seen.add(stream);
    checks.push({ rung: 0, quality, stream });
  }
  return checks;
}

/**
 * Rung 1's stream name is not a fixed map entry -- it's whatever
 * CAMERA_SIGNAL_RUNG1_URL's own `?src=` query parameter names (exactly how
 * serveCameraSignal reads it back, route.ts's `mappedStream` on the rung===1
 * branch). Returns null (not required) when the env var is unset/empty, or
 * when it's set but carries no `src=` at all -- the latter is itself a
 * misconfiguration, but not one THIS script's job to diagnose; it just has
 * nothing to check in that case, and says so rather than guessing.
 */
function requiredRung1Check(): Check | null {
  const raw = process.env.CAMERA_SIGNAL_RUNG1_URL;
  if (!raw) return null;
  let stream: string | null;
  try {
    stream = new URL(raw).searchParams.get("src");
  } catch {
    console.error(`preflight-go2rtc-streams: CAMERA_SIGNAL_RUNG1_URL is set but is not a valid URL (${JSON.stringify(raw)}) -- skipping rung 1`);
    return null;
  }
  if (!stream) {
    console.error(`preflight-go2rtc-streams: CAMERA_SIGNAL_RUNG1_URL is set but has no ?src= (${raw}) -- skipping rung 1, nothing to check`);
    return null;
  }
  return { rung: 1, quality: "n/a", stream };
}

async function runCheck(baseUrl: URL, check: Check): Promise<CheckResult> {
  const probeUrl = new URL("/api/streams", baseUrl);
  probeUrl.searchParams.set("src", check.stream);
  try {
    const { status } = await rawGet(probeUrl);
    return { ...check, ok: status === 200, detail: `HTTP ${status}` };
  } catch (error) {
    return { ...check, ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function main(): Promise<void> {
  const baseUrlArg = process.argv[2] ?? process.env.GO2RTC_API_BASE_URL ?? DEFAULT_BASE_URL;
  let baseUrl: URL;
  try {
    baseUrl = new URL(baseUrlArg);
  } catch {
    console.error(`preflight-go2rtc-streams: not a valid URL: ${baseUrlArg}`);
    process.exit(2);
  }

  const rung1Check = requiredRung1Check();
  const checks = [...requiredRung0Checks(), ...(rung1Check ? [rung1Check] : [])];

  // Must-get-right #2: this can never report success having checked
  // nothing. requiredRung0Checks() is derived from an imported map that is
  // never empty in practice, but "never in practice" is exactly the
  // assumption a preflight exists to stop trusting -- if a future refactor
  // ever left it empty, this refuses to print a hollow "all clear" and
  // exits as a hard configuration error instead.
  if (checks.length === 0) {
    console.error("preflight-go2rtc-streams: derived zero required stream names -- refusing to report a vacuous pass. This is a bug in this script or its import, not a healthy go2rtc.");
    process.exit(2);
  }

  const results = await Promise.all(checks.map((check) => runCheck(baseUrl, check)));
  const failures = results.filter((r) => !r.ok);

  console.log(
    JSON.stringify(
      {
        baseUrl: baseUrl.toString(),
        rung1Configured: rung1Check !== null,
        results: results.map((r) => ({ rung: r.rung, quality: r.quality, stream: r.stream, ok: r.ok, detail: r.detail })),
      },
      null,
      2,
    ),
  );

  if (failures.length > 0) {
    console.error(`preflight-go2rtc-streams: ${failures.length}/${results.length} required stream(s) not served: ${failures.map((f) => f.stream).join(", ")}`);
    process.exit(1);
  }
}

// Not top-level `await`: this file is transformed as CJS (no "type":
// "module" in package.json, same as every other script in this directory),
// which esbuild/tsx rejects top-level await under -- `void main()` is the
// established pattern here (capture-ha-rest-fixture.ts does the same).
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
