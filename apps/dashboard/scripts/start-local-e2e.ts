// `pnpm start` (`next start`) needs to bind to the exact port that
// DASHBOARD_PUBLIC_ORIGIN names, because src/server/security/public-request.ts's
// assertSameOrigin() compares every browser-originated POST's real `Origin`
// header against that one configured value. Getting the two out of sync
// doesn't fail loudly: it silently 403s POST /api/v1/observability/browser-events
// and POST /api/v1/refresh on every single request, which then shows up three
// files away as a spurious "no console errors" e2e failure -- exactly what
// happened running the real gate suite on an ad hoc port that didn't match
// .env.local's DASHBOARD_PUBLIC_ORIGIN=http://127.0.0.1:3100 (2026-09-02).
//
// Next.js cannot close this gap on its own: PORT cannot be set from a .env
// file because the HTTP server boots before .env processing (Next's own CLI
// docs are explicit about this), so the port must come from the real shell
// environment or a `-p` flag. This script is the one place that derives it,
// so a human never has to keep two numbers in sync by hand again -- set
// DASHBOARD_PUBLIC_ORIGIN once (in .env.local for local/e2e use), and the
// bound port always follows it.
//
// Local/e2e only. Production never runs this: deploy/dashboard/compose.yaml
// starts the container's own `next start` directly and always binds Next's
// internal default port, reaching the public internet through a separate
// reverse proxy -- there DASHBOARD_PUBLIC_ORIGIN is a public HTTPS origin
// with no relationship to the container's internal port, so deriving one
// from the other would be actively wrong there. Do not wire this script into
// the shared "start" script.
import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";

function readDashboardPublicOrigin(): string {
  if (process.env.DASHBOARD_PUBLIC_ORIGIN) return process.env.DASHBOARD_PUBLIC_ORIGIN;
  const envLocalPath = ".env.local";
  if (!existsSync(envLocalPath)) {
    throw new Error(
      "DASHBOARD_PUBLIC_ORIGIN is not set and .env.local does not exist. " +
        "Set DASHBOARD_PUBLIC_ORIGIN in the shell or in .env.local before running this script.",
    );
  }
  const match = readFileSync(envLocalPath, "utf8").match(/^DASHBOARD_PUBLIC_ORIGIN=(.+)$/m);
  if (!match) throw new Error(".env.local does not define DASHBOARD_PUBLIC_ORIGIN.");
  return match[1]!.trim();
}

const origin = readDashboardPublicOrigin();
const url = new URL(origin);
const port = url.port || (url.protocol === "https:" ? "443" : "80");

process.stdout.write(`start-local-e2e: DASHBOARD_PUBLIC_ORIGIN=${origin} -> binding next start to port ${port}\n`);

// A single command string (not an argv array) with shell:true, per Node's own
// guidance -- an argv array is concatenated back into a string for the shell
// anyway, so passing one directly avoids the ambiguous-escaping deprecation
// warning. `port` is a numeric string parsed out of a trusted local
// .env.local value, never untrusted input, so this is safe to interpolate.
const child = spawn(`npx next start -p ${port}`, { stdio: "inherit", shell: true });
child.on("exit", (code) => process.exit(code ?? 1));
