import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// deploy/dashboard/build.sh is the half of the release that used to be hand
// typed over SSH -- git archive, upload, extract, docker build -- while
// release.sh covered only preflight/backup/deploy/verify/rollback. Hand
// typing is how ui-811d581 shipped with no OCI labels while ui-6ed9cc2 had
// them: neither build was broken, they just were not the same build.
//
// These tests run the real script through a real `sh`, extract a real
// tarball, and inspect the real context directory it produces. The only
// stubbed thing is the `docker` binary itself, reached through build.sh's
// own DOCKER variable -- an external command this suite cannot run, replaced
// the same way release-preflight.test.ts replaces `stat`. Everything the
// script decides (hash gate, archive shape check, context layout, which
// flags docker is invoked with) is exercised for real.
const deploymentDirectory = resolve(process.cwd(), "../../deploy/dashboard");
const scriptPath = resolve(deploymentDirectory, "build.sh");

const FAKE_IMAGE_ID = "sha256:1111111111111111111111111111111111111111111111111111111111111111";

// Records its own argv, then answers the two `image inspect` reads build.sh
// makes afterwards. Deliberately fails loudly on any other subcommand so a
// future change to build.sh cannot silently go unobserved by these tests.
const DOCKER_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_STUB_LOG"
case "$1 $2" in
  "image inspect")
    case "$*" in
      *RootFS*) echo "layerdigest-a,layerdigest-b" ;;
      *) echo "${FAKE_IMAGE_ID}" ;;
    esac
    ;;
  "build "*) : ;;
  *) echo "docker stub: unexpected subcommand: $*" >&2; exit 3 ;;
esac
`;

interface Fixture {
  root: string;
  tarball: string;
  buildRoot: string;
  stubBinDir: string;
  dockerLog: string;
}

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// This suite runs on Windows but drives a POSIX script. Every path handed to
// `sh` or to `tar` has to be POSIX: GNU tar reads a leading `C:` as a remote
// host ("Cannot connect to C: resolve failed"), which is a property of this
// test host, not of build.sh -- on the deploy host the paths are already
// POSIX and the script passes them through untouched.
function toShellPath(path: string): string {
  if (process.platform !== "win32") return path;
  const converted = spawnSync("cygpath", ["-u", path], { encoding: "utf8" });
  expect(converted.status).toBe(0);
  return converted.stdout.trim();
}

/**
 * A real gzipped tar laid out exactly as `git archive <rev> apps/dashboard
 * deploy/dashboard` produces one, built with the same `tar` the host uses.
 */
async function fixture(options: { includeDockerfile?: boolean; crlf?: boolean } = {}): Promise<Fixture> {
  const { includeDockerfile = true, crlf = false } = options;
  const eol = (text: string) => (crlf ? text.replace(/\n/g, "\r\n") : text);
  const root = await mkdtemp(join(tmpdir(), "release-build-"));
  roots.push(root);

  const tree = join(root, "tree");
  await mkdir(join(tree, "apps", "dashboard", "src"), { recursive: true });
  await mkdir(join(tree, "deploy", "dashboard"), { recursive: true });
  await writeFile(join(tree, "apps", "dashboard", "package.json"), '{"name":"dashboard"}\n');
  await writeFile(join(tree, "apps", "dashboard", ".npmrc"), "fake=1\n");
  await writeFile(join(tree, "apps", "dashboard", "src", "marker.ts"), "export const marker = 1;\n");
  if (includeDockerfile) await writeFile(join(tree, "deploy", "dashboard", "Dockerfile"), eol("FROM scratch\nWORKDIR /app\n"));
  else await writeFile(join(tree, "deploy", "dashboard", "compose.yaml"), "services: {}\n");

  const tarball = join(root, "source.tar.gz");
  const packed = spawnSync("tar", ["-czf", toShellPath(tarball), "-C", toShellPath(tree), "apps", "deploy"], { encoding: "utf8" });
  expect(packed.stderr).toBe("");
  expect(packed.status).toBe(0);

  const stubBinDir = join(root, "stubbin");
  await mkdir(stubBinDir, { recursive: true });
  await writeFile(join(stubBinDir, "docker"), DOCKER_STUB.replace("${FAKE_IMAGE_ID}", FAKE_IMAGE_ID));
  await chmod(join(stubBinDir, "docker"), 0o755);

  return { root, tarball, buildRoot: join(root, "builds"), stubBinDir, dockerLog: join(root, "docker.log") };
}

function sha256Of(path: string): string {
  const hashed = spawnSync("sha256sum", [toShellPath(path)], { encoding: "utf8" });
  expect(hashed.status).toBe(0);
  return hashed.stdout.split(" ")[0]!;
}

function runBuild(built: Fixture, args: string[], env: Record<string, string> = {}) {
  // Only the first argument is a path; the revision and the expected hash
  // must reach the script exactly as the operator typed them.
  const [tarball, ...rest] = args;
  return spawnSync("sh", [scriptPath, toShellPath(tarball!), ...rest], {
    encoding: "utf8",
    env: {
      ...process.env,
      BUILD_ROOT: toShellPath(built.buildRoot),
      DOCKER: toShellPath(join(built.stubBinDir, "docker")),
      DOCKER_STUB_LOG: toShellPath(built.dockerLog),
      ...env,
    },
  });
}

async function contextDirectory(built: Fixture): Promise<string> {
  const builds = await readdir(built.buildRoot);
  expect(builds).toHaveLength(1);
  return join(built.buildRoot, builds[0]!, "src");
}

describe("build.sh -- source integrity gate", () => {
  it("refuses to build when the tarball's SHA-256 does not match the operator's", async () => {
    const built = await fixture();
    const result = runBuild(built, [built.tarball, "abc1234", "0".repeat(64)]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("SHA-256 mismatch");
    // The point of the gate: docker is never reached with a bad context.
    expect(await readFile(built.dockerLog, "utf8").catch(() => "")).toBe("");
  });

  it("builds when the SHA-256 matches", async () => {
    const built = await fixture();
    const result = runBuild(built, [built.tarball, "abc1234", sha256Of(built.tarball)]);

    expect(result.stderr).toContain("SHA-256 matches");
    expect(result.status).toBe(0);
  });

  it("warns rather than silently accepting an unverified upload", async () => {
    const built = await fixture();
    const result = runBuild(built, [built.tarball, "abc1234"]);

    expect(result.stderr).toContain("no expected SHA-256 given");
    expect(result.status).toBe(0);
  });

  // Found on 2026-09-02 by rebuilding 811d581 through this script and
  // diffing its context against the hand-typed build's: 217 of 218 files
  // matched, and the Dockerfile differed by exactly one byte per line. The
  // operator's Git has core.autocrlf=true and the repo has no .gitattributes,
  // so `git archive` had been silently CRLF-converting every text file in
  // every release tarball. Harmless for the parsers involved, but it means
  // the image never contained the bytes the repository stores, and it busts
  // the Docker layer cache on every single release.
  it("refuses an archive whose text files were CRLF-mangled by the operator's git", async () => {
    const built = await fixture({ crlf: true });
    const result = runBuild(built, [built.tarball, "abc1234"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("CRLF");
    expect(result.stderr).toContain("core.autocrlf=false");
    expect(await readFile(built.dockerLog, "utf8").catch(() => "")).toBe("");
  });

  it("rejects an archive that is not the two-directory release archive", async () => {
    const built = await fixture({ includeDockerfile: false });
    const result = runBuild(built, [built.tarball, "abc1234"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("git archive <rev> apps/dashboard deploy/dashboard");
  });
});

describe("build.sh -- context layout reproduces the hand-typed builds", () => {
  it("flattens apps/dashboard's CONTENTS into the context and copies the Dockerfile to its root", async () => {
    const built = await fixture();
    const result = runBuild(built, [built.tarball, "abc1234"]);
    expect(result.status).toBe(0);

    const context = await contextDirectory(built);
    const entries = await readdir(context);
    // The Dockerfile's own `COPY . ./` copies the Dockerfile too, so its
    // presence here is part of the image's content. Moving it out would be
    // tidier and would change every image ID.
    expect(entries.sort()).toEqual([".npmrc", "Dockerfile", "package.json", "src"]);
    expect(await readFile(join(context, "src", "marker.ts"), "utf8")).toContain("marker");
  });

  it("never reuses a directory between two builds of the same revision", async () => {
    const built = await fixture();
    expect(runBuild(built, [built.tarball, "abc1234"]).status).toBe(0);
    // Same revision, second run: a shared directory would let one build's
    // leftovers become part of the next build's context.
    expect(runBuild(built, [built.tarball, "abc1234"], { BUILD_ROOT: toShellPath(join(built.buildRoot, "second")) }).status).toBe(0);

    const first = await readdir(built.buildRoot);
    expect(first.filter((entry) => entry.startsWith("abc1234-"))).toHaveLength(1);
  });
});

describe("build.sh -- docker invocation", () => {
  it("labels the image with the revision and release id, and returns the immutable id on stdout", async () => {
    const built = await fixture();
    const result = runBuild(built, [built.tarball, "abc1234"]);

    expect(result.status).toBe(0);
    // stdout is the machine-readable handoff to release.sh and must carry
    // nothing else -- `image=$(build.sh ...)` is the documented usage.
    expect(result.stdout.trim()).toBe(FAKE_IMAGE_ID);

    const invocations = await readFile(built.dockerLog, "utf8");
    expect(invocations).toContain("--label org.opencontainers.image.revision=abc1234");
    expect(invocations).toContain("--label release=ui-abc1234");
    expect(invocations).toContain("-t home-energy-dashboard:ui-abc1234");
  });

  it("omits labels under BUILD_LABELS=0, so a pre-label build can be reproduced for comparison", async () => {
    const built = await fixture();
    const result = runBuild(built, [built.tarball, "abc1234"], { BUILD_LABELS: "0" });

    expect(result.status).toBe(0);
    expect(await readFile(built.dockerLog, "utf8")).not.toContain("--label");
  });

  it("passes no proxy build-arg at all when BUILD_PROXY is unset, because an empty one still changes the cache key", async () => {
    const built = await fixture();
    expect(runBuild(built, [built.tarball, "abc1234"]).status).toBe(0);

    expect(await readFile(built.dockerLog, "utf8")).not.toContain("PROXY");
  });

  it("forwards BUILD_PROXY as BuildKit's predefined proxy args on the host network", async () => {
    const built = await fixture();
    const result = runBuild(built, [built.tarball, "abc1234"], { BUILD_PROXY: "http://127.0.0.1:10808" });

    expect(result.status).toBe(0);
    const invocations = await readFile(built.dockerLog, "utf8");
    expect(invocations).toContain("--build-arg HTTPS_PROXY=http://127.0.0.1:10808");
    expect(invocations).toContain("--network=host");
  });
});
