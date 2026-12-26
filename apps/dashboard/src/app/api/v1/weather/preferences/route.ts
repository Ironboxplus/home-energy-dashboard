import "server-only";
import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { weatherPreferencesSchema } from "@/contracts/weather-intelligence";
import { inQuietHours } from "@/domain/weather-intelligence";
import { getServerEnvironment } from "@/server/env";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { WeatherRepository } from "@/server/db/repositories/weather-repository";
import {
  resolveDeviceAccess,
  readRequestCookie,
  SESSION_COOKIE,
} from "@/server/services/device-access";
import { assertSameOrigin } from "@/server/security/public-request";
import { buildSolarForecastAssemblyInput } from "@/server/services/get-solar-forecast";
import { buildWeatherIntelligence } from "@/server/services/weather-intelligence";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
function deviceKey(request: Request): string | null {
  if (!resolveDeviceAccess(request).allow) return null;
  const token = readRequestCookie(request, SESSION_COOKIE);
  return token ? createHash("sha256").update(token).digest("hex") : null;
}
export async function GET(request: Request) {
  const key = deviceKey(request);
  if (!key)
    return NextResponse.json(
      { authorized: false },
      { headers: { "Cache-Control": "no-store" } },
    );
  const env = getServerEnvironment(),
    db = createDatabase(env.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(db, env.DASHBOARD_MIGRATIONS_DIR);
    const repo = new WeatherRepository(db),
      now = new Date();
    const preferences = repo.preferences(key),
      intelligence = buildWeatherIntelligence(
        db,
        env,
        buildSolarForecastAssemblyInput(db, env, now),
        now,
        key,
      );
    intelligence.events = intelligence.events.filter(
      (e) =>
        e.kind === "official" ||
        (preferences.reminders && !inQuietHours(now, preferences)),
    );
    return NextResponse.json(
      { authorized: true, preferences, intelligence },
      { headers: { "Cache-Control": "no-store" } },
    );
  } finally {
    db.close();
  }
}
const action = z.union([
  z.object({ preferences: weatherPreferencesSchema }).strict(),
  z
    .object({
      acknowledge: z.string().min(1).max(256),
      revision: z.number().int().positive(),
    })
    .strict(),
]);
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
  } catch {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const key = deviceKey(request);
  if (!key)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  let body: z.infer<typeof action>;
  try {
    body = action.parse(await request.json());
  } catch {
    return NextResponse.json({ error: "validation_error" }, { status: 400 });
  }
  const env = getServerEnvironment(),
    db = createDatabase(env.DASHBOARD_DB_PATH);
  try {
    migrateDatabase(db, env.DASHBOARD_MIGRATIONS_DIR);
    const repo = new WeatherRepository(db);
    if ("preferences" in body)
      repo.setPreferences(key, body.preferences, new Date());
    else if (
      !repo.acknowledge(key, body.acknowledge, body.revision, new Date())
    )
      return NextResponse.json({ error: "event_changed" }, { status: 409 });
    return NextResponse.json(
      { ok: true },
      { headers: { "Cache-Control": "no-store" } },
    );
  } finally {
    db.close();
  }
}
