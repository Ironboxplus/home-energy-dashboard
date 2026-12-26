import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressInfo } from "node:net";
import { serveOperaCatalog } from "@/app/api/v1/opera/catalog/route";
import { serveOperaProgress } from "@/app/api/v1/opera/progress/route";
import { serveOperaSignal } from "@/app/api/v1/opera/signal/route";
import { resetJellyfinCatalogCacheForTests } from "@/server/opera/jellyfin-client";
import { operaCatalogSchema } from "@/contracts/opera";
import { requestId } from "@/server/observability/request-id";

// PLAN_GO2RTC_DATA.md §2.5: the 戏曲 demo's three routes, exercised against a
// real local Jellyfin stand-in (and, for /signal, a real go2rtc stand-in too)
// -- same "stubbing fetch would test the mock" discipline the camera routes'
// own tests already use.

const originalEnvironment = { ...process.env };
const temporaryDirectories: string[] = [];
let jellyfin: Server | null = null;
let go2rtc: Server | null = null;

const API_KEY = "test-jellyfin-api-key";
const USER_ID = "user-1234";
const ITEM_ID = "11111111111111111111111111111111";

type RecordedCall = { url: string; method: string; body: string; authorization: string | undefined };

function fakeItemsBody() {
  return {
    Items: [
      {
        Id: ITEM_ID,
        Name: "秦香莲",
        Path: "D:\\opera\\京剧\\秦香莲.mp4",
        Overview: "经典唱段",
        RunTimeTicks: 3_600 * 10_000_000, // 1 hour
        UserData: { PlaybackPositionTicks: 600 * 10_000_000, PlayedPercentage: 16.6 },
        Trickplay: {
          "media-source-1": {
            "80": { Width: 80, Height: 45, TileWidth: 10, TileHeight: 10, ThumbnailCount: 240, Interval: 10_000 },
          },
        },
      },
    ],
  };
}

async function startFakeJellyfin(itemsBody: unknown = fakeItemsBody()): Promise<{ baseUrl: string; calls: RecordedCall[] }> {
  const calls: RecordedCall[] = [];
  jellyfin = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const url = new URL(incoming.url ?? "", "http://127.0.0.1");
      calls.push({ url: incoming.url ?? "", method: (incoming.method ?? "GET").toUpperCase(), body: Buffer.concat(chunks).toString("utf8"), authorization: incoming.headers.authorization });
      if (incoming.headers.authorization !== `MediaBrowser Token="${API_KEY}"`) { response.writeHead(401); response.end(); return; }
      if (url.pathname === "/Items") { response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify(itemsBody)); return; }
      // v12.1's UpdateItemUserData answers 200 with the saved UserItemDataDto.
      if (incoming.method === "POST" && url.pathname === `/UserItems/${ITEM_ID}/UserData` && url.searchParams.get("userId") === USER_ID) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ PlaybackPositionTicks: (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { PlaybackPositionTicks: number }).PlaybackPositionTicks, Played: false, Key: ITEM_ID, ItemId: ITEM_ID }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
  });
  await new Promise<void>((ready) => jellyfin!.listen(0, "127.0.0.1", ready));
  return { baseUrl: `http://127.0.0.1:${(jellyfin.address() as AddressInfo).port}`, calls };
}

async function startFakeGo2rtc(): Promise<{ baseUrl: string; calls: RecordedCall[] }> {
  const calls: RecordedCall[] = [];
  go2rtc = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      calls.push({ url: incoming.url ?? "", method: (incoming.method ?? "GET").toUpperCase(), body: Buffer.concat(chunks).toString("utf8"), authorization: undefined });
      response.writeHead(201, { "Content-Type": "application/sdp", Location: "/api/webrtc/opera-resource", ETag: '"opera-etag"' });
      response.end("v=0\r\n");
    });
  });
  await new Promise<void>((ready) => go2rtc!.listen(0, "127.0.0.1", ready));
  return { baseUrl: `http://127.0.0.1:${(go2rtc.address() as AddressInfo).port}/api/webrtc?src=opera`, calls };
}

async function configureEnvironment(jellyfinBaseUrl: string, go2rtcUrl?: string): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "opera-routes-"));
  temporaryDirectories.push(directory);
  const keyPath = join(directory, "jellyfin-key");
  await writeFile(keyPath, `${API_KEY}\n`);

  process.env.DASHBOARD_DB_PATH = ":memory:";
  process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
  process.env.DASHBOARD_ENTITY_MAP_PATH = join(process.cwd(), "config/entity-map.example.json");
  process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
  process.env.OPERA_JELLYFIN_URL = jellyfinBaseUrl;
  process.env.OPERA_JELLYFIN_API_KEY_FILE = keyPath;
  process.env.OPERA_JELLYFIN_USER_ID = USER_ID;
  process.env.OPERA_JELLYFIN_LIBRARY_ROOT = "D:\\opera";
  if (go2rtcUrl) {
    process.env.CAMERA_SIGNAL_RUNG0_URL = go2rtcUrl;
    process.env.CAMERA_SIGNAL_TIMEOUT_MS = "8000";
  } else {
    delete process.env.CAMERA_SIGNAL_RUNG0_URL;
  }
  resetJellyfinCatalogCacheForTests();
}

afterEach(async () => {
  if (jellyfin) { await new Promise<void>((closed) => jellyfin!.close(() => closed())); jellyfin = null; }
  if (go2rtc) { await new Promise<void>((closed) => go2rtc!.close(() => closed())); go2rtc = null; }
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
  resetJellyfinCatalogCacheForTests();
});

describe("GET /api/v1/opera/catalog", () => {
  it("maps Jellyfin's /Items into categories, never a Path", async () => {
    const { baseUrl, calls } = await startFakeJellyfin();
    await configureEnvironment(baseUrl);

    const response = await serveOperaCatalog(requestId());
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(raw).not.toContain("D:\\opera");
    expect(raw).not.toContain("Path");
    const body = operaCatalogSchema.parse(JSON.parse(raw));
    expect(body.categories).toEqual([
      {
        name: "京剧",
        items: [
          {
            id: ITEM_ID,
            title: "秦香莲",
            collection: "",
            overview: "经典唱段",
            durationSeconds: 3_600,
            positionSeconds: 600,
            playedPercentage: 16.6,
            favorite: false,
            trickplay: { width: 80, height: 45, tileWidth: 10, tileHeight: 10, thumbnailCount: 240, interval: 10_000 },
          },
        ],
      },
    ]);
    expect(calls.some((call) => call.url.startsWith("/Items"))).toBe(true);
  });

  it("hands out cleaned titles in 换台 order: 剧种, then 合集 (上/下集 volumes merged into one), then the uploader's number", async () => {
    const video = (id: string, path: string, name: string) => ({ Id: id.repeat(32), Name: name, Path: path, RunTimeTicks: 60 * 10_000_000 });
    const { baseUrl } = await startFakeJellyfin({
      Items: [
        video("a", "D:\\opera\\豫剧\\豫剧大合集\\001豫剧《洛阳桥》曾广兰.mp4", "001豫剧《洛阳桥》曾广兰"),
        video("b", "D:\\opera\\河北梆子\\中国戏曲：河北梆子大合集（下集）\\61河北梆子《柜中缘》.mp4", "61河北梆子《柜中缘》"),
        video("c", "D:\\opera\\河北梆子\\中国戏曲：河北梆子大合集（上）\\12河北梆子 陈妙常（上）.mp4", "12河北梆子 陈妙常（上）"),
        video("d", "D:\\opera\\河北梆子\\中国戏曲：河北梆子大合集（上）\\00河北梆子  打金枝全剧.mp4", "00河北梆子  打金枝全剧"),
      ],
    });
    await configureEnvironment(baseUrl);

    const body = operaCatalogSchema.parse(await (await serveOperaCatalog(requestId())).json());
    expect(body.categories.map((category) => [category.name, category.items.map((item) => [item.collection, item.title])])).toEqual([
      ["河北梆子", [["河北梆子大合集", "打金枝"], ["河北梆子大合集", "陈妙常（上）"], ["河北梆子大合集", "柜中缘"]]],
      ["豫剧", [["豫剧大合集", "洛阳桥 曾广兰"]]],
    ]);
  });

  // NB: like the rest of this file, this runs against a local fake Jellyfin HTTP
  // server: it proves the mapping of UserData.IsFavorite and the ordering, not
  // what a real Jellyfin returns.
  it("carries Jellyfin's UserData.IsFavorite as `favorite`, false when absent", async () => {
    const video = (id: string, name: string, userData?: unknown) => ({ Id: id.repeat(32), Name: name, Path: `D:\\opera\\豫剧\\${name}.mp4`, RunTimeTicks: 60 * 10_000_000, ...(userData ? { UserData: userData } : {}) });
    const { baseUrl } = await startFakeJellyfin({
      Items: [video("a", "01豫剧《大登殿》", { IsFavorite: true }), video("b", "02豫剧《花为媒》", { IsFavorite: false, PlayedPercentage: 0 }), video("c", "03豫剧《朝阳沟》")],
    });
    await configureEnvironment(baseUrl);

    const body = operaCatalogSchema.parse(await (await serveOperaCatalog(requestId())).json());
    expect(body.categories[0]!.items.map((item) => [item.title, item.favorite])).toEqual([["大登殿", true], ["花为媒", false], ["朝阳沟", false]]);
  });

  it("orders 蝴蝶杯's halves 前五堂 then 后五堂 although the uploader numbered 后五堂 first", async () => {
    const video = (id: string, number: string, name: string) => ({ Id: id.repeat(32), Name: `${number}河北梆子 ${name}`, Path: `D:\\opera\\河北梆子\\中国戏曲：河北梆子大合集（上）\\${number}河北梆子 ${name}.mp4`, RunTimeTicks: 60 * 10_000_000 });
    const { baseUrl } = await startFakeJellyfin({
      Items: [video("a", "25", "另一出"), video("b", "23", "蝴蝶杯 全剧 后五堂"), video("c", "24", "蝴蝶杯 全剧 前五堂"), video("d", "22", "某出")],
    });
    await configureEnvironment(baseUrl);

    const body = operaCatalogSchema.parse(await (await serveOperaCatalog(requestId())).json());
    expect(body.categories[0]!.items.map((item) => item.title)).toEqual(["某出", "蝴蝶杯 前五堂", "蝴蝶杯 后五堂", "另一出"]);
  });

  it("answers 503 rather than throwing when Jellyfin is not configured", async () => {
    delete process.env.OPERA_JELLYFIN_URL;
    delete process.env.OPERA_JELLYFIN_API_KEY_FILE;
    delete process.env.OPERA_JELLYFIN_USER_ID;
    delete process.env.OPERA_JELLYFIN_LIBRARY_ROOT;
    process.env.DASHBOARD_DB_PATH = ":memory:";
    process.env.DASHBOARD_MIGRATIONS_DIR = join(process.cwd(), "migrations");
    process.env.DASHBOARD_ENTITY_MAP_PATH = join(process.cwd(), "config/entity-map.example.json");
    process.env.DASHBOARD_PUBLIC_ORIGIN = "http://127.0.0.1:3199";
    const response = await serveOperaCatalog(requestId());
    expect(response.status).toBe(503);
  });
});

describe("POST /api/v1/opera/progress", () => {
  it("stores a progress event as the configured user's resume point, in ticks", async () => {
    const { baseUrl, calls } = await startFakeJellyfin();
    await configureEnvironment(baseUrl);

    const response = await serveOperaProgress(
      new Request("http://localhost/api/v1/opera/progress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemId: ITEM_ID, positionSeconds: 12.5, event: "progress", paused: false }),
      }),
      requestId(),
    );
    expect(response.status).toBe(200);
    // Not /Sessions/Playing*: with an API key those sessions have no user, so
    // Jellyfin would answer 204 and remember nothing (JellyfinClient.savePosition).
    expect(calls.some((call) => call.url.startsWith("/Sessions/"))).toBe(false);
    const progressCall = calls.find((call) => call.url === `/UserItems/${ITEM_ID}/UserData?userId=${USER_ID}`);
    expect(progressCall).toBeDefined();
    expect(progressCall!.method).toBe("POST");
    expect(progressCall!.authorization).toBe(`MediaBrowser Token="${API_KEY}"`);
    expect(JSON.parse(progressCall!.body)).toEqual({ PlaybackPositionTicks: 125_000_000 });
  });
});

describe("POST /api/v1/opera/signal", () => {
  it("builds a whole-catalog scope (media/poster/trickplay) and forwards it to go2rtc", async () => {
    const { baseUrl: jellyfinUrl } = await startFakeJellyfin();
    const { baseUrl: go2rtcUrl, calls: go2rtcCalls } = await startFakeGo2rtc();
    await configureEnvironment(jellyfinUrl, go2rtcUrl);

    const response = await serveOperaSignal(
      new Request("http://localhost/api/v1/opera/signal", {
        method: "POST",
        headers: { "Content-Type": "application/sdp", "X-Camera-Session-ID": "22222222-3333-4444-8555-666666666666" },
        body: "v=0\r\n",
      }),
      requestId(),
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("Location")).toMatch(/^\/api\/v1\/camera\/signal\/resource\//);

    const datasessionCall = go2rtcCalls.find((call) => call.url.startsWith("/api/datasession"));
    expect(datasessionCall).toBeDefined();
    const body = JSON.parse(datasessionCall!.body) as { scope: { entries: Array<{ key: string; kind: string; source: string; path: string }> } };
    expect(body.scope.entries).toEqual(
      expect.arrayContaining([
        { key: `media:${ITEM_ID}`, kind: "media", source: "opera", path: "京剧/秦香莲.mp4" },
        { key: `poster:${ITEM_ID}`, kind: "image", source: "jellyfin", path: `/Items/${ITEM_ID}/Images/Primary` },
        { key: `trick:${ITEM_ID}:80:0`, kind: "image", source: "opera", path: "京剧/秦香莲.trickplay/80 - 10x10/0.jpg" },
      ]),
    );
    // 240 thumbnails / (10*10 per sheet) = 3 sheets.
    expect(body.scope.entries.filter((entry) => entry.key.startsWith("trick:"))).toHaveLength(3);
  });
});
