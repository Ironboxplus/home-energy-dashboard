import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import { JellyfinClient, JellyfinUnavailableError, resetJellyfinCatalogCacheForTests } from "@/server/opera/jellyfin-client";

let server: Server | null = null;
beforeEach(resetJellyfinCatalogCacheForTests);
afterEach(async () => {
  server?.closeAllConnections();
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = null;
  resetJellyfinCatalogCacheForTests();
});

async function upstream(handler: (response: ServerResponse) => void) {
  server = createServer((_request, response) => handler(response));
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing upstream address");
  return { baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "test-key", userId: "test-user", libraryRoot: "D:\\opera" };
}

const catalog = JSON.stringify({ Items: [{ Id: "test-video", Name: "示例戏曲", Path: "D:\\opera\\京剧\\示例.mp4", RunTimeTicks: 10_000_000 }] });

describe("Jellyfin catalog over HTTP", () => {
  it("uses the configured deadline, permitting slow metadata when given a larger budget", async () => {
    const config = await upstream(response => { setTimeout(() => { response.setHeader("Content-Type", "application/json"); response.end(catalog); }, 300); });
    await expect(new JellyfinClient({ ...config, timeoutMs: 100 }).listCatalog()).rejects.toBeInstanceOf(JellyfinUnavailableError);
    const items = await new JellyfinClient({ ...config, timeoutMs: 1000 }).listCatalog();
    expect(items).toHaveLength(1);
    expect(items[0]!.relativePath).toBe("京剧/示例.mp4");
  });

  it("keeps the deadline active for a response whose headers arrive before its body", async () => {
    const config = await upstream(response => {
      response.setHeader("Content-Type", "application/json");
      response.flushHeaders();
      setTimeout(() => response.end(catalog), 300);
    });
    await expect(new JellyfinClient({ ...config, timeoutMs: 100 }).listCatalog()).rejects.toBeInstanceOf(JellyfinUnavailableError);
  });

  it("reports malformed JSON as an upstream failure", async () => {
    const config = await upstream(response => response.end("not JSON"));
    await expect(new JellyfinClient(config).listCatalog()).rejects.toThrow("invalid JSON");
  });

  it("answers from the last catalog at once once it is stale, and swaps in the fresh one read behind it", async () => {
    let calls = 0;
    const config = await upstream(response => {
      calls += 1;
      const name = calls === 1 ? "第一版" : "第二版";
      // The second read is slow, the way Jellyfin is walking a whole library.
      setTimeout(() => {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ Items: [{ Id: "test-video", Name: name, Path: "D:\\opera\\京剧\\示例.mp4", RunTimeTicks: 10_000_000 }] }));
      }, calls === 1 ? 0 : 400);
    });
    const client = new JellyfinClient({ ...config, timeoutMs: 2_000, catalogTtlMs: 50 });
    expect((await client.listCatalog())[0]!.title).toBe("第一版");
    await new Promise(resolve => setTimeout(resolve, 80));

    const started = Date.now();
    const stale = await client.listCatalog();
    expect(Date.now() - started).toBeLessThan(200);
    expect(stale[0]!.title).toBe("第一版");
    // A second ask while that read is under way does not start another one.
    await client.listCatalog();
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(calls).toBe(2);
    expect((await client.listCatalog())[0]!.title).toBe("第二版");
  });
});
