import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// This closes the general class of bug behind the incident this whole
// release-tooling package exists to prevent, not just the one instance we
// happened to notice: "the app needs a private file that compose does not
// supply." The most recent occurrence was inverted from how it first
// looked -- the real production compose.yaml on the host DID mount
// solar-config.local.json (it was hand-patched during the d5a0e83 release),
// but the REPO copy of deploy/dashboard/compose.yaml never was, which meant
// deploying from a fresh checkout of this repo would have started a
// container with no solar config at all and produced the exact HTTP 500
// this package exists to prevent. release.sh's PREFLIGHT can only check
// that private files exist on the HOST; it has no way to know whether the
// compose file that will actually run the container wires them up. This
// test needs no host access at all -- it reads the committed compose.yaml
// as plain text and checks it against the paths the application itself
// requires.
//
// The required set is deliberately curated, not "every *_PATH var in
// env.ts": DASHBOARD_MIGRATIONS_DIR is baked into the image at build time
// (Dockerfile: COPY --from=build /app/migrations) and correctly has no
// compose mount; DASHBOARD_DB_PATH and DASHBOARD_OBSERVABILITY_DB_PATH live
// under the single /data volume the app itself writes to, not a per-file
// private config supply; DASHBOARD_APK_PATH is a published public artifact
// with its own separate governance in RELEASE.md ("Stable APK
// publication"), not a gitignored per-household secret. What's left is
// exactly the three files this task's "host layout" described as private:
// entity-map.local.json and solar-config.local.json (bind-mounted
// read-only), and the HA token (a Docker secret, not a bind mount). If a
// fourth private file is ever added, it belongs in this list too --
// REQUIRED_BIND_MOUNTS or the token block below, whichever shape it takes.
const REQUIRED_BIND_MOUNTS: ReadonlyArray<{ envVar: string; filename: string }> = [
  { envVar: "DASHBOARD_ENTITY_MAP_PATH", filename: "entity-map.local.json" },
  { envVar: "DASHBOARD_SOLAR_CONFIG_PATH", filename: "solar-config.local.json" },
];

const REQUIRED_DOCKER_SECRETS: ReadonlyArray<{ envVar: string; secret: string; containerPath: string }> = [
  { envVar: "HA_TOKEN_FILE", secret: "home_assistant_token", containerPath: "/run/secrets/home_assistant_token" },
  { envVar: "OPERA_TURN_SECRET_FILE", secret: "opera_turn_secret", containerPath: "/run/secrets/opera_turn_secret" },
];

// The curated list above says "these specific secrets must be present". It
// cannot catch the opposite drift, which is the one that actually happened:
// on 2026-09-09 this compose.yaml set DASHBOARD_SESSION_SECRET_FILE and
// DASHBOARD_CAMERA_PASSWORD_FILE to /run/secrets/... paths while listing
// NEITHER secret under the service or the top-level block. Docker reports
// nothing for that -- the container starts healthy and the first request
// that reads the secret throws ENOENT, so the failure surfaces as a runtime
// 500 on the camera login rather than as a deploy error. This check is the
// general form: whatever *_FILE variables exist, if one points into
// /run/secrets it must be supplied. Adding a new secret needs no edit here.
function checkEverySecretFileVarIsSupplied(composeText: string): string[] {
  const problems: string[] = [];
  const referenced = new Map<string, string>(); // secret name -> env var that referenced it
  for (const line of composeText.split("\n")) {
    const match = line.match(/^\s*([A-Z0-9_]+_FILE):\s*\/run\/secrets\/(\S+?)\s*$/);
    if (match) referenced.set(match[2]!, match[1]!);
  }
  for (const [secret, envVar] of referenced) {
    if (!new RegExp(`^\\s+-\\s*${escapeRegExp(secret)}\\s*$`, "m").test(composeText)) {
      problems.push(`${secret}: ${envVar} points at /run/secrets/${secret} but the dashboard service does not list it under secrets:`);
    }
    if (!new RegExp(`^\\s+${escapeRegExp(secret)}:\\s*$`, "m").test(composeText)) {
      problems.push(`${secret}: ${envVar} points at /run/secrets/${secret} but no top-level secrets: entry defines it`);
    }
  }
  return problems;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface ComposeCheck {
  ok: boolean;
  problems: string[];
}

function checkComposeSuppliesRequiredPrivateFiles(composeText: string): ComposeCheck {
  const problems: string[] = [];

  for (const { envVar, filename } of REQUIRED_BIND_MOUNTS) {
    const envMatch = composeText.match(new RegExp(`^\\s*${escapeRegExp(envVar)}:\\s*(\\S+)\\s*$`, "m"));
    if (!envMatch) {
      problems.push(`${filename}: compose.yaml does not set ${envVar} under environment:`);
      continue;
    }
    const containerPath = envMatch[1]!;
    const volumeLine = new RegExp(
      `^\\s*-\\s*\\S*${escapeRegExp("/" + filename)}:${escapeRegExp(containerPath)}:ro\\s*$`,
      "m",
    );
    if (!volumeLine.test(composeText)) {
      problems.push(`${filename}: compose.yaml does not bind-mount it read-only to ${containerPath} (the value of ${envVar})`);
    }
  }

  for (const { envVar, secret, containerPath } of REQUIRED_DOCKER_SECRETS) {
    if (!new RegExp(`^\\s*${escapeRegExp(envVar)}:\\s*${escapeRegExp(containerPath)}\\s*$`, "m").test(composeText)) {
      problems.push(`${secret}: compose.yaml does not set ${envVar} to ${containerPath} under environment:`);
    }
    if (!new RegExp(`^\\s+-\\s*${escapeRegExp(secret)}\\s*$`, "m").test(composeText)) {
      problems.push(`${secret}: the dashboard service does not list ${secret} under its own secrets:`);
    }
    // Top-level `secrets:` (column 0) is a different block from the
    // service's own `secrets:` (indented under `dashboard:`) -- the service
    // list only names the secret, this block is what actually supplies it.
    if (!/^secrets:\s*$/m.test(composeText) || !new RegExp(`^\\s+${escapeRegExp(secret)}:\\s*$`, "m").test(composeText) || !new RegExp(`^\\s+file:\\s*\\S*${escapeRegExp(secret)}\\s*$`, "m").test(composeText)) {
      problems.push(`${secret}: compose.yaml has no top-level secrets: block defining ${secret}'s file: path`);
    }
  }

  problems.push(...checkEverySecretFileVarIsSupplied(composeText));

  return { ok: problems.length === 0, problems };
}

const composePath = resolve(process.cwd(), "../../deploy/dashboard/compose.yaml");
const realComposeText = readFileSync(composePath, "utf8");

describe("deploy/dashboard/compose.yaml supplies every private file the app requires", () => {
  it("passes against the real, committed compose.yaml", () => {
    const result = checkComposeSuppliesRequiredPrivateFiles(realComposeText);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("fails and names entity-map.local.json when its bind mount is deleted", () => {
    const mutated = realComposeText
      .split("\n")
      .filter((line) => !line.includes("entity-map.local.json:/run/config/entity-map.local.json:ro"))
      .join("\n");
    const result = checkComposeSuppliesRequiredPrivateFiles(mutated);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("entity-map.local.json");
  });

  it("fails and names solar-config.local.json when its bind mount is deleted", () => {
    // The exact mutation that produced the real drift this test exists to
    // catch: DASHBOARD_SOLAR_CONFIG_PATH and its bind mount were present on
    // the live host but absent from this repo's committed compose.yaml.
    const mutated = realComposeText
      .split("\n")
      .filter((line) => !line.includes("solar-config.local.json:/run/config/solar-config.local.json:ro"))
      .join("\n");
    const result = checkComposeSuppliesRequiredPrivateFiles(mutated);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("solar-config.local.json");
  });

  it("fails and names solar-config.local.json when only the environment var is deleted (mount left dangling)", () => {
    const mutated = realComposeText
      .split("\n")
      .filter((line) => !line.trim().startsWith("DASHBOARD_SOLAR_CONFIG_PATH:"))
      .join("\n");
    const result = checkComposeSuppliesRequiredPrivateFiles(mutated);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("solar-config.local.json");
  });

  it("fails and names the HA token when its secret is not listed on the service", () => {
    const mutated = realComposeText
      .split("\n")
      .filter((line) => line.trim() !== "- home_assistant_token")
      .join("\n");
    const result = checkComposeSuppliesRequiredPrivateFiles(mutated);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("home_assistant_token");
  });

  it("fails and names the HA token when the top-level secrets: block is deleted", () => {
    // \r? because git checks this file out with CRLF on Windows under the
    // default autocrlf: a bare "\nsecrets:\n" then matches nothing and this
    // test fails on a fresh clone while the checker it exercises is fine.
    // Found in a clean worktree on 2026-09-08; the main tree happened to hold
    // an LF copy, which is exactly why it stayed hidden.
    const secretsBlockIndex = realComposeText.search(/\r?\nsecrets:\r?\n/);
    expect(secretsBlockIndex).toBeGreaterThan(-1);
    const mutated = realComposeText.slice(0, secretsBlockIndex);
    const result = checkComposeSuppliesRequiredPrivateFiles(mutated);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("home_assistant_token");
  });

  it("names a *_FILE variable whose secret is listed nowhere, without that secret being in any curated list", () => {
    // dashboard_camera_password is deliberately NOT in REQUIRED_DOCKER_SECRETS
    // above -- this asserts the generic check, which is what the real drift
    // needed. Removing both its service entry and its top-level definition
    // reproduces the state this file was actually in.
    const mutated = realComposeText
      .split("\n")
      .filter((line, index, lines) => {
        if (line.trim() === "- dashboard_camera_password") return false;
        if (line.trim() === "dashboard_camera_password:") return false;
        return !(lines[index - 1]?.trim() === "dashboard_camera_password:" && line.trim().startsWith("file:"));
      })
      .join("\n");
    const result = checkComposeSuppliesRequiredPrivateFiles(mutated);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("dashboard_camera_password");
    expect(result.problems.join("\n")).toContain("DASHBOARD_CAMERA_PASSWORD_FILE");
  });

  it("fails closed when the Opera TURN secret mount is removed", () => {
    const mutated = realComposeText
      .split("\n")
      .filter((line) => line.trim() !== "- opera_turn_secret")
      .join("\n");
    const result = checkComposeSuppliesRequiredPrivateFiles(mutated);
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("opera_turn_secret");
  });
});
