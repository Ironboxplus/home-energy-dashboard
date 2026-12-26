import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const deploymentDirectory = resolve(process.cwd(), "../../deploy/dashboard");
const scriptPath = resolve(deploymentDirectory, "backup-before-release.sh");

describe("release backup script path contract", () => {
  it("parses the deployed shell script and writes through the Compose-mounted /backups path", () => {
    execFileSync("sh", ["-n", scriptPath], { stdio: "pipe" });
    const script = readFileSync(scriptPath, "utf8");
    const compose = readFileSync(resolve(deploymentDirectory, "compose.yaml"), "utf8");

    expect(script).toContain("container_backup_dir=/backups");
    expect(script).toContain("$container_backup_dir/$label-$timestamp.db");
    expect(script).toContain("Persistent host path: $host_backup_dir/$label-$timestamp.db");
    // The container writes to its own /backups mount and lets Compose place
    // the file on the host; it must never reach for the host path directly,
    // which would resolve to nothing inside the container.
    expect(script).not.toContain("db.backup('/srv/home-energy/backups");
    expect(compose).toContain("/srv/home-energy/backups:/backups");
  });

  // Every SQLite database the server declares must be backed up before a
  // release, not just whichever one somebody remembered. The observability
  // database went unbacked from the day it was introduced: its schema had
  // never changed, so nothing was ever lost, right up until the release that
  // added source/metric/failure_kind to observability_events -- the first one
  // whose pre-release state could not have been restored.
  //
  // Deriving the expected set from env.ts rather than listing it here is the
  // point: a third database added later fails this test until it is backed up
  // too, which is exactly the notice that was missing the first time.
  it("backs up every *_DB_PATH database the server environment declares", () => {
    const script = readFileSync(scriptPath, "utf8");
    const environmentSource = readFileSync(resolve(process.cwd(), "src/server/env.ts"), "utf8");

    const declared = [...environmentSource.matchAll(/^\s{2}(DASHBOARD_\w*DB_PATH):/gm)].map((match) => match[1]);
    expect(declared).toContain("DASHBOARD_DB_PATH");
    expect(declared).toContain("DASHBOARD_OBSERVABILITY_DB_PATH");

    const backedUp = [...script.matchAll(/^backup_database \S+ (\w+)$/gm)].map((match) => match[1]);
    expect(backedUp.slice().sort()).toEqual(declared.slice().sort());
  });
});
