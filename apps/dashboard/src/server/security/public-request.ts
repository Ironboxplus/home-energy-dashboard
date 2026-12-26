import "server-only";

import { createHash } from "node:crypto";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { getServerEnvironment } from "@/server/env";

export function requestSubject(request: Request): string {
  return createHash("sha256").update(clientEgressIp(request) ?? "unknown-client").digest("hex");
}

/**
 * The caller's public egress address, or null when it cannot be determined.
 *
 * **Trust boundary, and the load this header carries.** X-Forwarded-For is
 * client-controlled data; it is believable here only because this app is
 * reached exclusively through our own reverse proxy, which overwrites the
 * first entry. That assumption is what makes PLAN_CAMERA.md §7.3's
 * registration admission filter meaningful -- anyone who could reach the Node
 * process directly could forge this header and put themselves into the user's
 * approval list.
 *
 * **This comment used to say "it never issues a credential by itself", and
 * that stopped being true.** PLAN_CAMERA_MEDIA.md §4 S3 grants a credential
 * outright when this value matches home's observed egress, so forging this
 * header now buys access, not merely a line in a list. What bounds the
 * exposure is no longer the shape of the flow; it is the three properties
 * below, each measured on the real deployment on 2026-09-08 rather than
 * assumed:
 *
 *   1. The Node process is published on 127.0.0.1:3010 only (`docker ps`
 *      reports `127.0.0.1:3010->3000/tcp`), so nothing on the host's LAN can
 *      reach it directly and set its own header.
 *   2. The only public entry is traefik:443 -- frps' HTTP vhost port 18080 is
 *      not published -- and traefik's static config sets no `forwardedHeaders`,
 *      `trustedIPs` or `insecure` key, so it takes the default and strips
 *      client-supplied X-Forwarded-* before setting its own.
 *   3. The first entry does in fact vary per client: production's rate_limits
 *      table held 13 rows under 13 distinct subject hashes, which are sha256
 *      of exactly this value.
 *
 * Any change that publishes this process on an interface other than loopback,
 * or that adds a trusted-forwarder exception in traefik, turns the S3 grant
 * into an open door. That is the trade S3 made; it is written here because
 * this function is where the assumption lives.
 *
 * Returns null rather than a placeholder when the header is absent, because
 * evaluateRegistrationEndorsement fails closed on null and a placeholder would
 * quietly become a value that could match something.
 */
export function clientEgressIp(request: Request): string | null {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded && forwarded.length > 0 ? forwarded : null;
}

export function assertSameOrigin(request: Request): void {
  if (request.headers.get("origin") !== getServerEnvironment().DASHBOARD_PUBLIC_ORIGIN) {
    throw new Error("forbidden");
  }
}

export function consumePublicRefreshRateLimit(subject: string): boolean {
  const environment = getServerEnvironment();
  const database = createDatabase(environment.DASHBOARD_DB_PATH);
  const now = new Date();
  const windowMs = environment.REFRESH_MIN_INTERVAL_SECONDS * 1_000;
  const scope = "refresh_public";
  try {
    migrateDatabase(database, environment.DASHBOARD_MIGRATIONS_DIR);
    return database.transaction(() => {
      const previous = database.prepare("select window_started_at, attempts from rate_limits where scope = ? and subject_hash = ?")
        .get(scope, subject) as { window_started_at: string; attempts: number } | undefined;
      const outsideWindow = !previous || now.getTime() - new Date(previous.window_started_at).getTime() >= windowMs;
      if (!outsideWindow && previous.attempts >= 1) return false;
      database.prepare(`
        insert into rate_limits (scope, subject_hash, window_started_at, attempts) values (?, ?, ?, 1)
        on conflict(scope, subject_hash) do update set window_started_at = excluded.window_started_at, attempts = excluded.attempts
      `).run(scope, subject, now.toISOString());
      return true;
    })();
  } finally {
    database.close();
  }
}
