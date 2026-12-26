import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// deploy/dashboard/release.sh turns the release procedure into code instead
// of hand-typed SSH commands. The same failure -- a gitignored private file
// that exists on the operator's machine, is absent on the host, is not in
// the image, and is invisible to every gate -- has recurred five times, most
// recently causing two minutes of HTTP 500 on `/` in production while every
// health check stayed green. These tests drive the real script through a
// real `sh` child process against real fixture trees (no mock shell), the
// same style as release-backup-script.test.ts, and prove PREFLIGHT actually
// catches what it claims to: six real reds, one for each required file
// missing in turn, plus a seventh for an over-permissioned token, plus one
// green for a complete tree.
//
// PREFLIGHT is deliberately the one stage of release.sh that never touches
// Docker -- that is what makes it possible to exercise from an ordinary test
// runner at all, here or in CI. DEPLOY/VERIFY/ROLLBACK are not covered here;
// they require a running container and are out of reach of this suite.
const deploymentDirectory = resolve(process.cwd(), "../../deploy/dashboard");
const scriptPath = resolve(deploymentDirectory, "release.sh");

const FAKE_IMAGE_REF = "ghcr.io/example/home-energy-dashboard@sha256:0000000000000000000000000000000000000000000000000000000000ab";

interface Fixture {
  root: string;
  composeDir: string;
  privateDir: string;
  stubBinDir: string;
}

// release.sh checks the HA token's permission bits with `stat -c '%a'`
// (falling back to `stat -f '%Lp'` for BSD). This test suite runs on
// Windows/NTFS, where that check cannot be exercised against a real,
// distinguishable permission bit: chmod 600 vs chmod 644 both read back as
// 644 through both git-bash's own `stat` and Node's fs.chmodSync +
// fs.statSync (verified directly before writing this suite). There is no
// way to build a fixture on this filesystem where "properly permissioned"
// and "too open" actually differ at the OS level.
//
// So every fixture here ships a stub `stat` on PATH, ahead of the real one,
// that just echoes an env-controlled mode string. This is not a mock of the
// script or the shell -- release.sh still runs for real under a real `sh`,
// and the stub only replaces one external command's output, the same way a
// test might stub a clock. It makes the six required-file tests and the
// "complete tree passes" test independent of a platform gap that has
// nothing to do with what they're checking, and it lets the two permission
// tests below exercise the real parsing/branching logic in
// check_token_permissions with a controlled, deterministic input. What it
// does NOT prove is that `stat -c '%a'` itself behaves as expected against a
// real Linux filesystem's real permission bits -- that is unverified here
// and should be sanity-checked once on the actual deploy host.
const STAT_STUB = '#!/bin/sh\necho "${STUB_STAT_MODE:-600}"\n';

async function buildCompleteFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "release-preflight-"));
  const composeDir = join(root, "compose");
  const privateDir = join(root, "private");
  const stubBinDir = join(root, "stubbin");
  await mkdir(composeDir, { recursive: true });
  await mkdir(privateDir, { recursive: true });
  await mkdir(stubBinDir, { recursive: true });

  await writeFile(join(composeDir, ".env"), "DASHBOARD_IMAGE=old-image\n");
  await writeFile(join(composeDir, ".env.production"), "DASHBOARD_RELEASE_ID=old-release\n");
  // Preflight derives which secret files are required from this file, so it
  // has to declare them the way the real one does -- see check_mounted_secret.
  await writeFile(
    join(composeDir, "compose.yaml"),
    [
      "services: {}",
      "secrets:",
      "  home_assistant_token:",
      "    file: /srv/home-energy/private/home_assistant_token",
      "  camera_narrative_ingest_token:",
      "    file: /srv/home-energy/private/camera_narrative_ingest_token",
      "  opera_turn_secret:",
      "    file: /srv/home-energy/private/opera_turn_secret",
      "  dashboard_session_secret:",
      "    file: /srv/home-energy/private/dashboard_session_secret",
      "  dashboard_camera_password:",
      "    file: /srv/home-energy/private/dashboard_camera_password",
      "",
    ].join("\n"),
  );
  await writeFile(join(privateDir, "entity-map.local.json"), '{"placeholder":true}\n');
  await writeFile(join(privateDir, "solar-config.local.json"), '{"placeholder":true}\n');
  await writeFile(join(privateDir, "home_assistant_token"), "not-a-real-token\n");
  // The remaining files compose.yaml mounts as Docker secrets. Compose refuses
  // to start a service whose `secrets: file:` target is absent, so each of
  // these is a hard release failure -- and one that would land during DEPLOY,
  // after the backup, rather than in this stage which mutates nothing.
  await writeFile(join(privateDir, "camera_narrative_ingest_token"), "not-a-real-token\n");
  await writeFile(join(privateDir, "opera_turn_secret"), "not-a-real-secret\n");
  await writeFile(join(privateDir, "dashboard_session_secret"), "not-a-real-secret\n");
  await writeFile(join(privateDir, "dashboard_camera_password"), "not-a-real-password\n");
  await writeFile(join(stubBinDir, "stat"), STAT_STUB);
  await chmod(join(stubBinDir, "stat"), 0o755);

  return { root, composeDir, privateDir, stubBinDir };
}

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<Fixture> {
  const built = await buildCompleteFixture();
  roots.push(built.root);
  return built;
}

function runPreflight(built: Fixture, options: { imageRef?: string | null; stubStatMode?: string } = {}) {
  const { imageRef = FAKE_IMAGE_REF, stubStatMode } = options;
  const args = imageRef === null ? ["preflight"] : ["preflight", imageRef];
  return spawnSync("sh", [scriptPath, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${built.stubBinDir}${delimiter}${process.env.PATH}`,
      COMPOSE_DIR: built.composeDir,
      PRIVATE_DIR: built.privateDir,
      ...(stubStatMode ? { STUB_STAT_MODE: stubStatMode } : {}),
    },
  });
}

describe("release.sh preflight -- required file existence", () => {
  it("passes against a complete fixture tree", async () => {
    const built = await fixture();
    const result = runPreflight(built);
    expect(result.stderr).toContain("PREFLIGHT: ok.");
    expect(result.status).toBe(0);
  });

  it("fails and names the entity map when it is missing", async () => {
    const built = await fixture();
    await rm(join(built.privateDir, "entity-map.local.json"));
    const result = runPreflight(built);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("entity-map.local.json");
    expect(result.stderr).toContain("entity map");
  });

  it("fails and names the solar config when it is missing", async () => {
    const built = await fixture();
    await rm(join(built.privateDir, "solar-config.local.json"));
    const result = runPreflight(built);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("solar-config.local.json");
  });

  it("fails and names the HA token when it is missing", async () => {
    const built = await fixture();
    await rm(join(built.privateDir, "home_assistant_token"));
    const result = runPreflight(built);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("home_assistant_token");
  });

  it("fails and names .env when it is missing", async () => {
    const built = await fixture();
    await rm(join(built.composeDir, ".env"));
    const result = runPreflight(built);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/\.env is missing/);
  });

  it("fails and names .env.production when it is missing", async () => {
    const built = await fixture();
    await rm(join(built.composeDir, ".env.production"));
    const result = runPreflight(built);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(".env.production");
  });

  it("fails and names compose.yaml when it is missing", async () => {
    const built = await fixture();
    await rm(join(built.composeDir, "compose.yaml"));
    const result = runPreflight(built);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("compose.yaml");
  });

  it("fails on an empty required file, not just a missing one", async () => {
    const built = await fixture();
    await writeFile(join(built.privateDir, "solar-config.local.json"), "");
    const result = runPreflight(built);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("solar config is empty");
  });

  it("reports every missing file in one run, not just the first", async () => {
    // The exact defect this script exists to prevent: an operator who fixes
    // one missing file and reruns only to hit the next one, burning
    // production minutes one problem at a time.
    const built = await fixture();
    await rm(join(built.privateDir, "entity-map.local.json"));
    await rm(join(built.composeDir, ".env"));
    await rm(join(built.composeDir, "compose.yaml"));
    const result = runPreflight(built);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("entity-map.local.json");
    expect(result.stderr).toContain(".env is missing");
    expect(result.stderr).toContain("compose.yaml");
    expect(result.stderr).toContain("3 problem(s) found");
  });

  // PLAN_CAMERA.md §7.3 shipped two new mounted secrets, and the two that
  // were already mounted had never been checked here at all. All four are a
  // hard `docker compose up` failure when absent, so the stage that exists to
  // catch a missing private file has to know about them.
  it.each([
    ["camera_narrative_ingest_token", "camera narrative ingest token"],
    ["opera_turn_secret", "opera TURN secret"],
    ["dashboard_session_secret", "dashboard session secret"],
    ["dashboard_camera_password", "camera password"],
  ])("fails and names %s when it is missing", async (filename, label) => {
    const built = await fixture();
    await rm(join(built.privateDir, filename));
    const result = runPreflight(built);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(filename);
    expect(result.stderr).toContain(label);
  });

  it("does not require a secret this host's compose.yaml does not mount", async () => {
    // The real deploy host is exactly this case: the committed compose
    // template carries opera_turn_secret, but the host does not mount it
    // because opera video is not enabled in production, and the file is not
    // there. Hardcoding the list would have demanded a file nothing reads and
    // failed every release -- found by reading the host's compose.yaml rather
    // than assuming it matched the template.
    const built = await fixture();
    const composePath = join(built.composeDir, "compose.yaml");
    const withoutTurn = (await readFile(composePath, "utf8"))
      .split("\n")
      .filter((line) => !line.includes("opera_turn_secret"))
      .join("\n");
    await writeFile(composePath, withoutTurn);
    await rm(join(built.privateDir, "opera_turn_secret"));

    const result = runPreflight(built);
    expect(result.stderr).toContain("PREFLIGHT: ok.");
    expect(result.status).toBe(0);
  });

  it("refuses a world-readable camera password, the single root of trust for camera access", async () => {
    // Same check the HA token gets. This one guards the one secret a person
    // types: everything else in §7.3 derives from it, so a readable copy on
    // the host is equivalent to handing over every camera endpoint.
    const built = await fixture();
    const result = runPreflight(built, { stubStatMode: "644" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("camera password is group- or world-readable");
    expect(result.stderr).toContain("dashboard_session_secret");
  });

  it("fails when no image ref is supplied", async () => {
    const built = await fixture();
    const result = runPreflight(built, { imageRef: null });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no new image ref supplied");
  });
});

describe("release.sh preflight -- HA token permission check", () => {
  it("fails and names permissions when the token is group- or world-readable", async () => {
    const built = await fixture();
    const result = runPreflight(built, { stubStatMode: "644" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("HA token is group- or world-readable");
    expect(result.stderr).toContain("home_assistant_token");
  });

  it("passes when the token is owner-only (600)", async () => {
    const built = await fixture();
    const result = runPreflight(built, { stubStatMode: "600" });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("PREFLIGHT: ok.");
  });

  it("fails on a group-readable-only mode (640), not just world-readable", async () => {
    const built = await fixture();
    const result = runPreflight(built, { stubStatMode: "640" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("HA token is group- or world-readable");
  });

  // The real deploy host reports the token as mode 400 (owner read-only, no
  // write bit), confirmed by running `stat -c '%a'` against it directly.
  // 400 is stricter than 600 and must pass -- the group_world extraction
  // takes the last two characters of the mode string regardless of whether
  // it printed 3 digits or 4, so this is not a special case in the script,
  // but it is worth a permanent regression test given how badly a false
  // reject here would go: it would block every future release on the very
  // first PREFLIGHT run against production's real token file.
  it("passes on the real deploy host's mode (400), not just 600", async () => {
    const built = await fixture();
    const result = runPreflight(built, { stubStatMode: "400" });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("PREFLIGHT: ok.");
  });
});

describe("release.sh syntax", () => {
  it("parses as valid POSIX sh", () => {
    const result = spawnSync("sh", ["-n", scriptPath], { encoding: "utf8" });
    expect(result.status).toBe(0);
  });
});
