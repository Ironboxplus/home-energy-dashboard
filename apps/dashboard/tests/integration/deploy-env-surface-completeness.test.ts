import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SERVER_ENVIRONMENT_KEYS } from "@/server/env";

/**
 * task #12 found CAMERA_PLAYBACK_* (F3's control-plane identity, shipped in
 * tasks #3/#5) had never been wired into deploy/dashboard/compose.yaml or
 * .env.production.example -- silently, because CAMERA_PLAYBACK_ENABLED
 * defaults to "0", so the gap never surfaced as a startup failure. It was
 * found by hand, by someone reading server/env.ts side by side with both
 * deploy files.
 *
 * compose-private-file-completeness.test.ts could not have caught it: that
 * file builds its expectation set by regexing compose.yaml itself (its own
 * REQUIRED_DOCKER_SECRETS list and its generic *_FILE scanner both start from
 * "what's already in the file"), so it is structurally incapable of noticing
 * a variable that was never added -- the thing it would need to notice the
 * absence of is the same thing it reads to know what to look for. It can
 * only find inconsistencies *within* compose.yaml, never an omission from
 * both files at once.
 *
 * This file is the check that starts from the other end: server/env.ts's
 * own schema (SERVER_ENVIRONMENT_KEYS, read as a runtime value -- a
 * hand-maintained copy of that list would be the identical trap one layer
 * up) is compared against every name mentioned in compose.yaml and
 * .env.production.example, in both directions:
 *
 *   - in the schema, named in neither deploy file -- the CAMERA_PLAYBACK_*
 *     shape.
 *   - named in a deploy file, read by no code -- the DASHBOARD_SESSION_SECRET
 *     shape from the local-e2e-fixture task: a variable that *looks*
 *     configured because a name resembling it appears somewhere, but that
 *     the schema does not define at all, so nothing ever reads it.
 *
 * Some variables legitimately live on only one side. Those go in the
 * allowlists below, each with its own reason -- a name with no reason is not
 * a documented exemption, it is a guess wearing a documented exemption's
 * clothes. New entries need a real reason, and the two "moving surface"
 * entries currently allowlisted here are explicitly provisional (see their
 * comments) rather than a claim that they're settled.
 */

// --- Direction 1: in server/env.ts, absent from both deploy files. ---------

/**
 * Every entry here is checked (see the "every allowlisted name is real"
 * tests below) to still be a real schema key that is genuinely absent from
 * both deploy files -- an allowlist entry that's gone stale (because someone
 * later added the var to compose.yaml or .env.production.example, or
 * because the var was removed from the schema entirely) is itself a finding,
 * not a permanent grant.
 */
const CODE_ONLY_ALLOWLIST: ReadonlyArray<{ readonly name: string; readonly reason: string }> = [
  {
    name: "BROWSER_TELEMETRY_WRITE_LIMIT",
    reason: "server/env.ts's own comment: raised only for shared merged-acceptance Playwright runs sharing one process; production keeps the schema default (120).",
  },
  {
    name: "BROWSER_TELEMETRY_WINDOW_SECONDS",
    reason: "same acceptance-run-only knob as BROWSER_TELEMETRY_WRITE_LIMIT; production keeps the schema default (60).",
  },
  {
    name: "CAMERA_DETECTION_FRESH_WINDOW_SECONDS",
    reason: "server/env.ts's own comment: widened only for a local acceptance run so a mark inside a real recorded visit can raise a toast; production keeps the schema default (600).",
  },
  {
    name: "HA_TOKEN",
    reason: "apps/dashboard/.env.example's own comment: 'accepted only for short-lived local development and never has a NEXT_PUBLIC prefix'. Production uses HA_TOKEN_FILE (in compose.yaml) instead.",
  },
  {
    name: "OPEN_METEO_BASE_URL",
    reason: "the real public Open-Meteo API; every deployment uses the same address, so the schema default is the correct production value, not a placeholder.",
  },
  {
    name: "OPEN_METEO_TIMEOUT_MS",
    reason: "timeout tuning for the same public API; schema default (15000ms) is a reasonable production value with no home-specific reason to override it.",
  },
  {
    name: "SOLAR_FORECAST_REFRESH_INTERVAL_SECONDS",
    reason: "internal poll cadence; schema default (10800s / 3h, chosen to undercut Open-Meteo's own ~hourly update rate per server/env.ts's comment) applies to every deployment identically.",
  },
  {
    name: "SOLAR_FORECAST_STALE_AFTER_SECONDS",
    reason: "internal staleness threshold paired with the refresh interval above; same reasoning.",
  },
  {
    name: "AGENT_DVR_TIMEOUT_MS",
    reason: "timeout tuning for the Agent DVR HTTP client; schema default (8000ms) is a reasonable production value.",
  },
  {
    name: "CAMERA_SIGNAL_TIMEOUT_MS",
    reason: "timeout tuning for the camera WHEP signalling relay; schema default (20000ms) is a reasonable production value.",
  },
  {
    name: "REFRESH_MIN_INTERVAL_SECONDS",
    reason: "SQLite-persisted minimum spacing for the public refresh endpoint; schema default (60s) applies to every deployment identically.",
  },
  {
    name: "AGENT_DVR_FILEDB_PATH",
    reason: "known, already-documented-in-code unsolved deployment gap, not an oversight this check should re-discover: server/db/repositories/agent-dvr-recording-repository.ts's module doc and services/camera-playback-resolver.ts both state the .11-to-.88 cross-host filesystem access this path needs has no solution yet (network mount or sync job), which is exactly why /api/v1/camera/recordings answers 503 in production today.",
  },
  // Opera P0's own /opera/lab trial is retired outright
  // (PLAN_GO2RTC_DATA.md §2.2), superseded by /opera (Jellyfin-backed,
  // OPERA_JELLYFIN_* below) -- there is no successor var for any of
  // OPERA_LAB_*/OPERA_VIDEO_ENABLED/OPERA_TURN_URLS to be allowlisted as,
  // they were simply deleted from the schema along with the feature.
  {
    name: "OPERA_TURN_TTL_SECONDS",
    reason: "TTL for the shared Coturn secret (OPERA_TURN_SECRET_FILE, IS in compose.yaml, consumed by the camera media path -- see compose.yaml's comment on that var). Schema default (600s) applies to every deployment identically; opera/lab used to also read this same var, but retiring that feature (PLAN_GO2RTC_DATA.md §2.2) does not change this one's own default-is-fine status.",
  },
];

// --- Direction 2: named in a deploy file, read by no code. ------------------

const DEPLOY_ONLY_ALLOWLIST: ReadonlyArray<{ readonly name: string; readonly reason: string }> = [
  {
    name: "DASHBOARD_IMAGE",
    reason: "docker-compose's own image-selection variable (compose.yaml's `image: ${DASHBOARD_IMAGE:?...}`), resolved by the `docker compose` CLI before the container ever starts. The Node process never sees it via process.env in a way server/env.ts's schema would parse -- it is a deployment concern, not an application one.",
  },
];

const CODE_ONLY_ALLOWLIST_NAMES = new Set(CODE_ONLY_ALLOWLIST.map((entry) => entry.name));
const DEPLOY_ONLY_ALLOWLIST_NAMES = new Set(DEPLOY_ONLY_ALLOWLIST.map((entry) => entry.name));

/**
 * Names declared under compose.yaml's service-level `environment:` block
 * (the container's own env vars), scoped between that key and the next
 * service-level key (`volumes:`) so a name appearing elsewhere in the file
 * -- a secret name under `secrets:`, for instance -- is never counted here.
 * Both are real, fixed keys in the current file; if compose.yaml's own
 * structure changes shape, this extraction needs revisiting alongside it,
 * same as any other test that reads a real file rather than a fixture.
 */
function namesInComposeEnvironmentBlock(rawComposeText: string): Set<string> {
  // A Windows working copy (core.autocrlf=true) holds this file as CRLF; the
  // committed blob -- what build.sh's `git archive` ships -- is LF either way.
  const composeText = rawComposeText.replaceAll("\r\n", "\n");
  const start = composeText.indexOf("\n    environment:\n");
  const end = composeText.indexOf("\n    volumes:\n", start);
  if (start === -1 || end === -1) throw new Error("compose.yaml's environment:/volumes: block markers were not found -- extraction needs updating");
  const block = composeText.slice(start, end);
  const names = new Set<string>();
  for (const match of block.matchAll(/^\s+([A-Z][A-Z0-9_]*):/gm)) names.add(match[1]!);
  return names;
}

/**
 * Names on the left of `NAME=value` in .env.production.example, live or
 * commented out. A commented-out line (CAMERA_SIGNAL_RUNG1_URL,
 * CAMERA_PLAYBACK_ENABLED) is still a *named, documented* variable -- this
 * file's own established convention is "commented out until ready, with the
 * exact activation precondition written above it", not "absent". Only a line
 * that never mentions the name at all counts as unnamed.
 */
function namesInEnvProductionExample(envText: string): Set<string> {
  const names = new Set<string>();
  for (const match of envText.matchAll(/^#?([A-Z][A-Z0-9_]*)=/gm)) names.add(match[1]!);
  return names;
}

const dashboardRoot = resolve(process.cwd());
const composePath = resolve(dashboardRoot, "../../deploy/dashboard/compose.yaml");
const envProductionExamplePath = resolve(dashboardRoot, "../../deploy/dashboard/.env.production.example");

function readRealDeployNames(): { composeNames: Set<string>; envNames: Set<string>; deployNames: Set<string> } {
  const composeNames = namesInComposeEnvironmentBlock(readFileSync(composePath, "utf8"));
  const envNames = namesInEnvProductionExample(readFileSync(envProductionExamplePath, "utf8"));
  return { composeNames, envNames, deployNames: new Set([...composeNames, ...envNames]) };
}

/** The two live/allowlist-aware findings, computed the same way the real assertions below compute them -- shared so the mutation tests exercise the identical logic, not a re-implementation of it. */
function findMismatches(schemaKeys: readonly string[], deployNames: ReadonlySet<string>) {
  const inCodeNotInDeploy = schemaKeys.filter((name) => !deployNames.has(name) && !CODE_ONLY_ALLOWLIST_NAMES.has(name));
  const inDeployNotInCode = [...deployNames].filter((name) => !schemaKeys.includes(name) && !DEPLOY_ONLY_ALLOWLIST_NAMES.has(name));
  return { inCodeNotInDeploy, inDeployNotInCode };
}

describe("server/env.ts's schema, compose.yaml, and .env.production.example name the same variables", () => {
  it("passes against the real, committed deploy files (every schema key is named somewhere, or allowlisted; every deploy-file name is a real schema key, or allowlisted)", () => {
    const { deployNames } = readRealDeployNames();
    const { inCodeNotInDeploy, inDeployNotInCode } = findMismatches(SERVER_ENVIRONMENT_KEYS, deployNames);
    expect(inCodeNotInDeploy, `in server/env.ts's schema but named in neither deploy file, and not allowlisted: ${inCodeNotInDeploy.join(", ")}`).toEqual([]);
    expect(inDeployNotInCode, `named in a deploy file but read by no code (not in server/env.ts's schema), and not allowlisted: ${inDeployNotInCode.join(", ")}`).toEqual([]);
  });

  it("every CODE_ONLY_ALLOWLIST entry is a real schema key genuinely absent from both deploy files -- a stale exemption is itself a finding", () => {
    const { deployNames } = readRealDeployNames();
    const staleBecauseNotInSchema = CODE_ONLY_ALLOWLIST.filter((entry) => !SERVER_ENVIRONMENT_KEYS.includes(entry.name));
    const staleBecauseNowInDeploy = CODE_ONLY_ALLOWLIST.filter((entry) => deployNames.has(entry.name));
    expect(staleBecauseNotInSchema.map((entry) => entry.name), "allowlisted but no longer a schema key -- remove from CODE_ONLY_ALLOWLIST").toEqual([]);
    expect(staleBecauseNowInDeploy.map((entry) => entry.name), "allowlisted as code-only but now named in a deploy file -- remove from CODE_ONLY_ALLOWLIST, it's wired now").toEqual([]);
  });

  it("every DEPLOY_ONLY_ALLOWLIST entry is genuinely named in a deploy file and genuinely not a schema key", () => {
    const { deployNames } = readRealDeployNames();
    const staleBecauseNotNamed = DEPLOY_ONLY_ALLOWLIST.filter((entry) => !deployNames.has(entry.name));
    const staleBecauseNowInSchema = DEPLOY_ONLY_ALLOWLIST.filter((entry) => SERVER_ENVIRONMENT_KEYS.includes(entry.name));
    expect(staleBecauseNotNamed.map((entry) => entry.name), "allowlisted as deploy-only but not actually named in either deploy file -- remove from DEPLOY_ONLY_ALLOWLIST").toEqual([]);
    expect(staleBecauseNowInSchema.map((entry) => entry.name), "allowlisted as deploy-only but now a real schema key -- remove from DEPLOY_ONLY_ALLOWLIST, it's read now").toEqual([]);
  });

  describe("mutation checks -- a guard that has never been shown to reject something is not yet a guard", () => {
    // These mutate the real FILE TEXT, not the already-parsed name sets, so
    // the extraction regexes (namesInComposeEnvironmentBlock/
    // namesInEnvProductionExample) are exercised under mutation too, not
    // just findMismatches's set arithmetic -- the same discipline
    // compose-private-file-completeness.test.ts's own mutation tests use.
    // LF, as committed -- the mutations below edit by "\n"-terminated lines.
    const realComposeText = readFileSync(composePath, "utf8").replaceAll("\r\n", "\n");
    const realEnvText = readFileSync(envProductionExamplePath, "utf8").replaceAll("\r\n", "\n");

    it("fails and names HA_TOKEN_FILE when its line is deleted from compose.yaml", () => {
      const mutatedComposeText = realComposeText.split("\n").filter((line) => !line.includes("HA_TOKEN_FILE:")).join("\n");
      const deployNames = new Set([...namesInComposeEnvironmentBlock(mutatedComposeText), ...namesInEnvProductionExample(realEnvText)]);
      const { inCodeNotInDeploy } = findMismatches(SERVER_ENVIRONMENT_KEYS, deployNames);
      expect(inCodeNotInDeploy).toContain("HA_TOKEN_FILE");
    });

    it("fails and names a made-up variable when a line for it is added to compose.yaml's environment: block", () => {
      const mutatedComposeText = realComposeText.replace(
        "    environment:\n",
        "    environment:\n      CAMERA_PLAYBACK_TOTALLY_MADE_UP_VAR: /run/secrets/nonexistent\n",
      );
      const deployNames = new Set([...namesInComposeEnvironmentBlock(mutatedComposeText), ...namesInEnvProductionExample(realEnvText)]);
      const { inDeployNotInCode } = findMismatches(SERVER_ENVIRONMENT_KEYS, deployNames);
      expect(inDeployNotInCode).toContain("CAMERA_PLAYBACK_TOTALLY_MADE_UP_VAR");
    });

    it("fails and names DASHBOARD_PUBLIC_ORIGIN when its line is deleted from .env.production.example", () => {
      const mutatedEnvText = realEnvText.split("\n").filter((line) => !line.startsWith("DASHBOARD_PUBLIC_ORIGIN=")).join("\n");
      const deployNames = new Set([...namesInComposeEnvironmentBlock(realComposeText), ...namesInEnvProductionExample(mutatedEnvText)]);
      const { inCodeNotInDeploy } = findMismatches(SERVER_ENVIRONMENT_KEYS, deployNames);
      expect(inCodeNotInDeploy).toContain("DASHBOARD_PUBLIC_ORIGIN");
    });

    it("fails and names a made-up variable when a line for it is added to .env.production.example", () => {
      const mutatedEnvText = `${realEnvText}\nDASHBOARD_TOTALLY_MADE_UP_VAR=1\n`;
      const deployNames = new Set([...namesInComposeEnvironmentBlock(realComposeText), ...namesInEnvProductionExample(mutatedEnvText)]);
      const { inDeployNotInCode } = findMismatches(SERVER_ENVIRONMENT_KEYS, deployNames);
      expect(inDeployNotInCode).toContain("DASHBOARD_TOTALLY_MADE_UP_VAR");
    });

    // The original task #12 finding this reproduced (CAMERA_PLAYBACK_*'s
    // control-plane identity, shipped but never wired into either deploy
    // file) no longer has a live schema key to mutate against: that whole
    // route tree was retired outright (PLAN_GO2RTC_DATA.md §2.2), not just
    // re-wired -- so the finding this test protects against is reproduced
    // here instead against OPERA_JELLYFIN_*, the var this task added in its
    // place, wired into both deploy files above.
    it("reproduces the task #12 finding shape: deleting OPERA_JELLYFIN_*'s lines from both real files is caught, not allowlisted away", () => {
      const mutatedComposeText = realComposeText.split("\n").filter((line) => !line.includes("OPERA_JELLYFIN_API_KEY_FILE:")).join("\n");
      const mutatedEnvText = realEnvText
        .split("\n")
        .filter((line) => !["OPERA_JELLYFIN_URL", "OPERA_JELLYFIN_USER_ID", "OPERA_JELLYFIN_LIBRARY_ROOT"].some((name) => line.includes(`${name}=`)))
        .join("\n");
      const deployNames = new Set([...namesInComposeEnvironmentBlock(mutatedComposeText), ...namesInEnvProductionExample(mutatedEnvText)]);
      const { inCodeNotInDeploy } = findMismatches(SERVER_ENVIRONMENT_KEYS, deployNames);
      expect(inCodeNotInDeploy).toEqual(
        expect.arrayContaining(["OPERA_JELLYFIN_URL", "OPERA_JELLYFIN_USER_ID", "OPERA_JELLYFIN_API_KEY_FILE", "OPERA_JELLYFIN_LIBRARY_ROOT"]),
      );
    });
  });
});
