import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GET as locationCurrentGet } from "@/app/api/v1/location/current/route";
import { GET as locationStreamGet } from "@/app/api/v1/location/stream/route";
import { POST as locationSharingPost } from "@/app/api/v1/location/sharing/route";
import { campusLocationSnapshotSchema } from "@/contracts/campus-location";
import { createDatabase } from "@/server/db/connection";
import { migrateDatabase } from "@/server/db/migrate";
import { loadEntityMap } from "@/server/config/entity-map";
import {
  DEVICE_ID_COOKIE,
  SESSION_COOKIE,
  approveDevice,
  createPasswordSession,
  exchangeApprovalForCredential,
  registerDevice,
} from "@/server/services/device-access";
import { ingestLocationFromHaEntities } from "@/server/services/campus-location";
import { LocationStreamHub } from "@/server/services/location-stream";

const originalEnvironment = { ...process.env };
const tempDirs: string[] = [];
const PASSWORD = "campus-test-password-2026";
const ORIGIN = "https://home.example.com";

afterEach(async () => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnvironment)) delete process.env[key];
  }
  Object.assign(process.env, originalEnvironment);
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
});

async function setupIsolatedEnv(includeLocationEntities: boolean = true) {
  const dir = await mkdtemp(join(tmpdir(), "home-energy-campus-location-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "home-energy.db");
  const obsDbPath = join(dir, "observability.db");
  const secretPath = join(dir, "session.secret");
  const passwordPath = join(dir, "camera.password");
  const entityMapPath = join(dir, "entity-map.json");
  await writeFile(secretPath, "a".repeat(64));
  await writeFile(passwordPath, PASSWORD);
  await writeFile(
    entityMapPath,
    JSON.stringify({
      subject_id: "campus-test-subject",
      entities: {
        grid_daily: "sensor.test_grid_daily",
        grid_month_usage: "sensor.test_grid_month",
        grid_month_charge: "sensor.test_grid_charge",
        grid_current_month: "sensor.test_grid_current",
        solar_energy_today: "sensor.test_solar_today",
        solar_energy_month: "sensor.test_solar_month",
        solar_power_now: "sensor.test_solar_power",
        ...(includeLocationEntities
          ? {
              location_tracker: "device_tracker.test_phone",
              location_battery: "sensor.test_phone_battery",
              location_battery_state: "sensor.test_phone_battery_state",
              location_geocoded: "sensor.test_phone_geocoded",
              location_home_zone: "zone.home",
            }
          : {}),
      },
    }),
  );
  process.env.DASHBOARD_DB_PATH = dbPath;
  process.env.DASHBOARD_OBSERVABILITY_DB_PATH = obsDbPath;
  process.env.DASHBOARD_MIGRATIONS_DIR = resolve(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = entityMapPath;
  process.env.DASHBOARD_PUBLIC_ORIGIN = ORIGIN;
  process.env.DASHBOARD_SESSION_SECRET_FILE = secretPath;
  process.env.DASHBOARD_CAMERA_PASSWORD_FILE = passwordPath;
  process.env.REALTIME_ENABLED = "0";
  delete process.env.HA_BASE_URL;
  delete process.env.HA_TOKEN_FILE;

  const db = createDatabase(dbPath);
  migrateDatabase(db, process.env.DASHBOARD_MIGRATIONS_DIR);
  db.close();
  return { dir, dbPath, entityMapPath };
}

function mintApprovedViewerCookie(): string {
  expect(registerDevice("dev-viewer-1", "测试手机", "unknown")).toBe(true);
  expect(approveDevice("dev-viewer-1")).toBe(true);
  const cred = exchangeApprovalForCredential("dev-viewer-1");
  expect(cred).not.toBeNull();
  return `${DEVICE_ID_COOKIE}=dev-viewer-1; ${SESSION_COOKIE}=${cred!.token}`;
}

function mintAdminCookie(): string {
  const admin = createPasswordSession("测试管理员");
  expect(admin).not.toBeNull();
  return `${SESSION_COOKIE}=${admin!.token}`;
}

describe("campus location routes & ingestion", () => {
  it("refuses unauthenticated callers with 401 on current, stream, and sharing endpoints", async () => {
    await setupIsolatedEnv(true);
    const rCurrent = await locationCurrentGet(new Request(`${ORIGIN}/api/v1/location/current`));
    expect(rCurrent.status).toBe(401);
    const rStream = await locationStreamGet(new Request(`${ORIGIN}/api/v1/location/stream`));
    expect(rStream.status).toBe(401);
    const rShareCrossOrigin = await locationSharingPost(
      new Request(`${ORIGIN}/api/v1/location/sharing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ paused: true }),
      }),
    );
    expect(rShareCrossOrigin.status).toBe(403);
    const rShare = await locationSharingPost(
      new Request(`${ORIGIN}/api/v1/location/sharing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ paused: true }),
      }),
    );
    expect(rShare.status).toBe(401);
  });

  it("ingests real HA entity payloads into SQLite, serves campus building match & trail, and hides coords when paused", async () => {
    const { dbPath, entityMapPath } = await setupIsolatedEnv(true);
    const viewerCookie = mintApprovedViewerCookie();
    const adminCookie = mintAdminCookie();
    const entityMap = loadEntityMap(entityMapPath);
    const hub = new LocationStreamHub();
    const pushed: unknown[] = [];
    hub.subscribe((ev) => pushed.push(ev));

    const db = createDatabase(dbPath);
    try {
      // Point 1: near 主楼 H 楼
      const changed1 = ingestLocationFromHaEntities(
        db,
        entityMap,
        {
          "device_tracker.test_phone": {
            entity_id: "device_tracker.test_phone",
            state: "not_home",
            last_updated: "2026-12-17T08:00:00.000Z",
            attributes: { latitude: 37.5289, longitude: 122.07782, gps_accuracy: 18, speed: 1.1, course: 90 },
          },
          "sensor.test_phone_battery": { entity_id: "sensor.test_phone_battery", state: "82", last_updated: "2026-12-17T08:00:00.000Z", attributes: {} },
          "sensor.test_phone_battery_state": { entity_id: "sensor.test_phone_battery_state", state: "discharging", last_updated: "2026-12-17T08:00:00.000Z", attributes: {} },
          "sensor.test_phone_geocoded": { entity_id: "sensor.test_phone_geocoded", state: "山东省威海市环翠区", last_updated: "2026-12-17T08:00:00.000Z", attributes: {} },
          "zone.home": { entity_id: "zone.home", state: "0", last_updated: "2026-12-17T00:00:00.000Z", attributes: { latitude: 30.0, longitude: 120.0 } },
        },
        { hub, now: new Date("2026-12-17T08:01:00.000Z") },
      );
      expect(changed1).toBe(true);

      // Point 2: inside 图书馆
      const changed2 = ingestLocationFromHaEntities(
        db,
        entityMap,
        {
          "device_tracker.test_phone": {
            entity_id: "device_tracker.test_phone",
            state: "not_home",
            last_updated: "2026-12-17T08:10:00.000Z",
            attributes: { latitude: 37.5357548, longitude: 122.0790401, gps_accuracy: 15, speed: 0, course: 0 },
          },
          "sensor.test_phone_battery": { entity_id: "sensor.test_phone_battery", state: "80", last_updated: "2026-12-17T08:10:00.000Z", attributes: {} },
          "sensor.test_phone_battery_state": { entity_id: "sensor.test_phone_battery_state", state: "charging", last_updated: "2026-12-17T08:10:00.000Z", attributes: {} },
          "sensor.test_phone_geocoded": { entity_id: "sensor.test_phone_geocoded", state: "山东省威海市环翠区", last_updated: "2026-12-17T08:10:00.000Z", attributes: {} },
          "zone.home": { entity_id: "zone.home", state: "0", last_updated: "2026-12-17T00:00:00.000Z", attributes: { latitude: 30.0, longitude: 120.0 } },
        },
        { hub, now: new Date("2026-12-17T08:11:00.000Z") },
      );
      expect(changed2).toBe(true);
    } finally {
      db.close();
    }
    expect(pushed.length).toBe(2);

    // Approved viewer gets 200 with matched building & 2-point trail, and cannot manage sharing
    const res = await locationCurrentGet(
      new Request(`${ORIGIN}/api/v1/location/current`, { headers: { cookie: viewerCookie } }),
    );
    expect(res.status).toBe(200);
    const snap = campusLocationSnapshotSchema.parse(await res.json());
    expect(snap.configured).toBe(true);
    expect(snap.sharing_paused).toBe(false);
    expect(snap.can_manage_sharing).toBe(false);
    expect(snap.current?.presence).toBe("in_campus");
    expect(snap.current?.place_name).toContain("图书馆");
    expect(snap.current?.battery_pct).toBe(80);
    expect(snap.trail.length).toBe(2);

    // Approved viewer (non-admin) cannot toggle sharing pause -> 401
    const viewerToggle = await locationSharingPost(
      new Request(`${ORIGIN}/api/v1/location/sharing`, {
        method: "POST",
        headers: { cookie: viewerCookie, Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ paused: true }),
      }),
    );
    expect(viewerToggle.status).toBe(401);

    // Admin can pause sharing -> viewer subsequently receives null current & empty trail
    const adminPause = await locationSharingPost(
      new Request(`${ORIGIN}/api/v1/location/sharing`, {
        method: "POST",
        headers: { cookie: adminCookie, Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ paused: true }),
      }),
    );
    expect(adminPause.status).toBe(200);
    const pausedSnap = campusLocationSnapshotSchema.parse(await adminPause.json());
    expect(pausedSnap.sharing_paused).toBe(true);
    expect(pausedSnap.current).toBeNull();
    expect(pausedSnap.trail).toEqual([]);

    const viewerAfterPause = await locationCurrentGet(
      new Request(`${ORIGIN}/api/v1/location/current`, { headers: { cookie: viewerCookie } }),
    );
    const viewerPausedSnap = campusLocationSnapshotSchema.parse(await viewerAfterPause.json());
    expect(viewerPausedSnap.sharing_paused).toBe(true);
    expect(viewerPausedSnap.current).toBeNull();
  });

  it("streams initial snapshot and live updates over authenticated SSE", async () => {
    const { dbPath, entityMapPath } = await setupIsolatedEnv(true);
    const viewerCookie = mintApprovedViewerCookie();
    const entityMap = loadEntityMap(entityMapPath);
    const controller = new AbortController();
    const res = await locationStreamGet(
      new Request(`${ORIGIN}/api/v1/location/stream`, {
        headers: { cookie: viewerCookie },
        signal: controller.signal,
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    const secondChunk = await reader.read();
    const text = decoder.decode(firstChunk.value) + decoder.decode(secondChunk.value);
    expect(text).toContain("event: snapshot");
    expect(text).toContain('"configured":true');

    // Push a real location update through the global hub and confirm it arrives
    const db = createDatabase(dbPath);
    try {
      ingestLocationFromHaEntities(db, entityMap, {
        "device_tracker.test_phone": {
          entity_id: "device_tracker.test_phone",
          state: "not_home",
          last_updated: "2026-12-17T09:00:00.000Z",
          attributes: { latitude: 37.5357548, longitude: 122.0790401, gps_accuracy: 12 },
        },
      });
    } finally {
      db.close();
    }
    const updateChunk = await reader.read();
    const updateText = decoder.decode(updateChunk.value);
    expect(updateText).toContain("event: update");
    expect(updateText).toContain("图书馆");
    controller.abort();
    await reader.cancel().catch(() => undefined);
  });

  it("degrades cleanly to configured=false when location entities are omitted from entity-map", async () => {
    await setupIsolatedEnv(false);
    const viewerCookie = mintApprovedViewerCookie();
    const res = await locationCurrentGet(
      new Request(`${ORIGIN}/api/v1/location/current`, { headers: { cookie: viewerCookie } }),
    );
    expect(res.status).toBe(200);
    const snap = campusLocationSnapshotSchema.parse(await res.json());
    expect(snap.configured).toBe(false);
    expect(snap.current).toBeNull();
    expect(snap.trail).toEqual([]);
  });
});
