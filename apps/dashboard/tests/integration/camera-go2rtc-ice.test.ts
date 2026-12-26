import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { CameraIceConfig } from "@/server/services/camera-ice";
import {
  applyManualDirectSignal,
  buildIceServersForPolicy,
  CameraIceSessionStore,
  candidateTypesForConsumer,
  classifyHolePunch,
  fetchStreamSnapshot,
  iceServersHeaderValue,
  initialSessionState,
  newestConsumerId,
  nextPolicyAfterHolePunchCheck,
  streamsApiUrl,
  type Go2rtcStreamSnapshot,
} from "@/server/services/camera-go2rtc-ice";

// PLAN_GO2RTC.md §7.2 rows 2-4 (user hard constraints 2/3/4): hole-punch
// first always, downgrade to COTURN only on an observed failed hole-punch,
// stay on COTURN for the rest of that session but never persist it, and
// never auto-downgrade once the viewer has manually chosen direct. This
// file is entirely about the decision logic -- app/api/v1/camera/signal/
// route.ts wires it into the actual HTTP path
// (tests/integration/camera-signal-route.test.ts).

describe("classifyHolePunch", () => {
  it("is unknown when there is no reading at all -- never a downgrade signal by itself", () => {
    expect(classifyHolePunch(null)).toBe("unknown");
  });

  it("is failed only for the exact zero-value pair Feedback reports before ICE ever selects one", () => {
    expect(classifyHolePunch({ local: "", remote: "" })).toBe("failed");
  });

  it("is unknown for an empty pair while within the 5s hole-punch grace window, and failed once elapsed", () => {
    expect((classifyHolePunch as (c: { local: string; remote: string } | null, elapsedMs?: number) => string)({ local: "", remote: "" }, 1_000)).toBe("unknown");
    expect((classifyHolePunch as (c: { local: string; remote: string } | null, elapsedMs?: number) => string)({ local: "", remote: "" }, 5_000)).toBe("failed");
  });

  it("treats a lone empty side (not both) as connected, not failed -- that is not the documented zero value", () => {
    expect(classifyHolePunch({ local: "host", remote: "" })).toBe("connected");
  });

  it("is connected when ICE settled on a relay pair -- the default offer carries TURN alongside STUN", () => {
    expect(classifyHolePunch({ local: "relay", remote: "host" })).toBe("connected");
    expect(classifyHolePunch({ local: "host", remote: "relay" })).toBe("connected");
  });

  it("is connected for a real host/srflx/prflx pair", () => {
    expect(classifyHolePunch({ local: "host", remote: "srflx" })).toBe("connected");
    expect(classifyHolePunch({ local: "srflx", remote: "srflx" })).toBe("connected");
    expect(classifyHolePunch({ local: "prflx", remote: "host" })).toBe("connected");
  });
});

describe("nextPolicyAfterHolePunchCheck", () => {
  it("downgrades all -> relay only on a failed verdict", () => {
    expect(nextPolicyAfterHolePunchCheck("all", false, "failed")).toBe("relay");
  });

  it("does not downgrade on connected", () => {
    expect(nextPolicyAfterHolePunchCheck("all", false, "connected")).toBe("all");
  });

  it("does not downgrade on unknown -- this is the case a plausible-but-wrong implementation gets wrong", () => {
    expect(nextPolicyAfterHolePunchCheck("all", false, "unknown")).toBe("all");
  });

  it("is sticky: once relay, a later connected verdict does not upgrade back to all (constraint 3, no toggle)", () => {
    expect(nextPolicyAfterHolePunchCheck("relay", false, "connected")).toBe("relay");
    expect(nextPolicyAfterHolePunchCheck("relay", false, "unknown")).toBe("relay");
  });

  it("manualDirect always wins, even overriding an existing relay verdict (constraint 4)", () => {
    expect(nextPolicyAfterHolePunchCheck("relay", true, "failed")).toBe("all");
    expect(nextPolicyAfterHolePunchCheck("all", true, "failed")).toBe("all");
  });
});

describe("applyManualDirectSignal", () => {
  const now = 1_000;

  it("does nothing when not requested", () => {
    const state = initialSessionState(now);
    expect(applyManualDirectSignal(state, false, now + 1)).toBe(state);
  });

  it("sets manualDirect and forces policy back to all when requested", () => {
    const state = { ...initialSessionState(now), policy: "relay" as const };
    const next = applyManualDirectSignal(state, true, now + 1);
    expect(next.manualDirect).toBe(true);
    expect(next.policy).toBe("all");
  });

  it("is sticky: already-set manualDirect is not cleared by a later request that omits the header", () => {
    const state = { ...initialSessionState(now), manualDirect: true };
    expect(applyManualDirectSignal(state, false, now + 1)).toBe(state);
  });
});

describe("buildIceServersForPolicy", () => {
  const root = mkdtempSync(join(tmpdir(), "camera-go2rtc-ice-test-"));
  const secretFile = join(root, "coturn.secret");
  writeFileSync(secretFile, "turn-shared-secret-for-known-vector\n", { mode: 0o600 });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function config(overrides: Partial<CameraIceConfig> = {}): CameraIceConfig {
    return {
      turnUrls: ["turn:203.0.113.10:61000?transport=udp", "turn:203.0.113.10:61000?transport=tcp"],
      turnSecretFile: secretFile,
      turnTtlSeconds: 300,
      ...overrides,
    };
  }

  it("policy all: a deduped STUN entry AND the cam-prefixed UDP-only TURN credential (TCP filtered when UDP exists so udp4-only go2rtc does not stall GatherDeadline)", () => {
    const servers = buildIceServersForPolicy("all", config(), "11111111-2222-4333-8444-555555555555");
    expect(servers).toHaveLength(2);
    expect(servers[0]).toEqual({ urls: ["stun:203.0.113.10:61000"] });
    expect(servers[1]!.urls).toEqual(["turn:203.0.113.10:61000?transport=udp"]);
    expect(servers[1]!.username).toContain(":cam:");
  });

  it("policy all with manual direct (只走直连): STUN only, no TURN credential minted", () => {
    expect(buildIceServersForPolicy("all", config(), "11111111-2222-4333-8444-555555555555", true)).toEqual([{ urls: ["stun:203.0.113.10:61000"] }]);
  });

  it("policy all with no TURN URLs configured: no STUN entry either", () => {
    expect(buildIceServersForPolicy("all", config({ turnUrls: [] }), "11111111-2222-4333-8444-555555555555")).toEqual([]);
  });

  it("policy relay: uses the EXISTING issueCameraIceServers with UDP TURN preferred over TCP when both exist, and falls back to TCP when only TCP is configured", () => {
    const servers = buildIceServersForPolicy("relay", config(), "11111111-2222-4333-8444-555555555555");
    expect(servers).toHaveLength(1);
    expect(servers[0]!.urls).toEqual(["turn:203.0.113.10:61000?transport=udp"]);
    expect(servers[0]!.username).toContain(":cam:");

    const tcpOnly = buildIceServersForPolicy(
      "relay",
      config({ turnUrls: ["turn:203.0.113.10:61000?transport=tcp"] }),
      "11111111-2222-4333-8444-555555555555",
    );
    expect(tcpOnly).toHaveLength(1);
    expect(tcpOnly[0]!.urls).toEqual(["turn:203.0.113.10:61000?transport=tcp"]);
  });

  it("policy relay degrades to [] (not a throw) when the secret is unavailable, same as issueCameraIceServers", () => {
    expect(buildIceServersForPolicy("relay", config({ turnSecretFile: join(root, "missing") }), "11111111-2222-4333-8444-555555555555")).toEqual([]);
  });
});

describe("iceServersHeaderValue", () => {
  it("produces the JSON array shape ice_request.go's requestICEOptions decodes", () => {
    const value = iceServersHeaderValue([{ urls: ["stun:203.0.113.10:61000"] }]);
    expect(JSON.parse(value)).toEqual([{ urls: ["stun:203.0.113.10:61000"] }]);
  });

  it("round-trips a credentialed TURN entry, including the extra credentialType field go2rtc's decoder ignores", () => {
    const value = iceServersHeaderValue([{ urls: ["turn:203.0.113.10:61000"], username: "u", credential: "c", credentialType: "password" }]);
    const parsed = JSON.parse(value);
    expect(parsed[0].urls).toEqual(["turn:203.0.113.10:61000"]);
    expect(parsed[0].username).toBe("u");
    expect(parsed[0].credential).toBe("c");
  });
});

describe("CameraIceSessionStore", () => {
  it("returns a fresh hole-punch-first state for a session never seen before", () => {
    const store = new CameraIceSessionStore();
    const state = store.get("new-session", 1_000);
    expect(state).toEqual({ policy: "all", manualDirect: false, pendingConsumer: null, updatedAt: 1_000 });
  });

  it("persists what was set, within the TTL window", () => {
    const store = new CameraIceSessionStore();
    store.set("s1", { policy: "relay", manualDirect: true, pendingConsumer: null, updatedAt: 0 }, 1_000);
    const state = store.get("s1", 1_001);
    expect(state.policy).toBe("relay");
    expect(state.manualDirect).toBe(true);
  });

  it("expires a session after the TTL, resetting it to hole-punch-first -- a NEW browser tab/session id gets this naturally, but this proves aged-out state ALSO resets rather than growing stale forever", () => {
    const store = new CameraIceSessionStore();
    store.set("s1", { policy: "relay", manualDirect: true, pendingConsumer: null, updatedAt: 0 }, 0);
    const THIRTY_ONE_MINUTES = 31 * 60 * 1000;
    const state = store.get("s1", THIRTY_ONE_MINUTES);
    expect(state.policy).toBe("all");
    expect(state.manualDirect).toBe(false);
  });

  it("does not leak: expired sessions are actually removed from the map, not just masked on read", () => {
    const store = new CameraIceSessionStore();
    for (let i = 0; i < 50; i++) {
      store.set(`s${i}`, { policy: "all", manualDirect: false, pendingConsumer: null, updatedAt: 0 }, 0);
    }
    expect(store.size()).toBe(50);
    const THIRTY_ONE_MINUTES = 31 * 60 * 1000;
    store.get("s0", THIRTY_ONE_MINUTES); // any access sweeps the whole map
    expect(store.size()).toBe(0);
  });
});

describe("streamsApiUrl", () => {
  it("derives /api/streams?src=... from the WHEP upstream URL's origin, discarding its own path and query", () => {
    expect(streamsApiUrl("http://192.168.4.100:1984/api/webrtc?src=cam158", "cam158_720")).toBe("http://192.168.4.100:1984/api/streams?src=cam158_720");
  });
});

describe("fetchStreamSnapshot", () => {
  // A real local HTTP server standing in for go2rtc's /api/streams, same
  // discipline as camera-signal-route.test.ts's own header comment: what is
  // under test is precisely how fetchStreamSnapshot's default fetchImpl
  // (real global fetch) translates a real response -- or a real connection
  // failure -- into null-or-parsed, which a fake fetchImpl cannot prove.
  let upstream: Server | null = null;

  afterEach(async () => {
    if (upstream) {
      await new Promise<void>((closed) => upstream!.close(() => closed()));
      upstream = null;
    }
  });

  async function startFakeStreamsEndpoint(status: number, body: string, contentType = "application/json"): Promise<string> {
    upstream = createServer((_incoming, response) => {
      response.writeHead(status, { "Content-Type": contentType });
      response.end(body);
    });
    await new Promise<void>((ready) => upstream!.listen(0, "127.0.0.1", ready));
    return `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/api/streams?src=y`;
  }

  it("returns the parsed body on a 200", async () => {
    const body: Go2rtcStreamSnapshot = { consumers: [{ id: 1 }] };
    const url = await startFakeStreamsEndpoint(200, JSON.stringify(body));
    expect(await fetchStreamSnapshot(url, 1_000)).toEqual(body);
  });

  it("returns null on a non-2xx status, never throwing", async () => {
    const url = await startFakeStreamsEndpoint(404, "not found");
    expect(await fetchStreamSnapshot(url, 1_000)).toBeNull();
  });

  it("returns null when the connection itself fails (network error, timeout) -- a real refused port, not a simulated one", async () => {
    // Port 1 on loopback refuses instantly with nothing listening, the same
    // "real, fast failure" trick tests/integration/refresh-source-recovery.test.ts
    // already uses for the same reason.
    expect(await fetchStreamSnapshot("http://127.0.0.1:1/api/streams?src=y", 1_000)).toBeNull();
  });

  it("returns null on a malformed (non-JSON) body instead of throwing", async () => {
    const url = await startFakeStreamsEndpoint(200, "not json");
    expect(await fetchStreamSnapshot(url, 1_000)).toBeNull();
  });
});

describe("newestConsumerId", () => {
  it("is null for no snapshot or no consumers", () => {
    expect(newestConsumerId(null)).toBeNull();
    expect(newestConsumerId({ consumers: [] })).toBeNull();
  });

  it("is the numerically-highest id, not the last in array order", () => {
    expect(newestConsumerId({ consumers: [{ id: 3 }, { id: 9 }, { id: 5 }] })).toBe(9);
  });

  it("ignores entries with a missing/non-numeric id rather than throwing", () => {
    expect(newestConsumerId({ consumers: [{ id: 3 }, {}] })).toBe(3);
  });
});

describe("candidateTypesForConsumer", () => {
  const snapshot: Go2rtcStreamSnapshot = {
    consumers: [
      { id: 1, feedback: { candidate_types: { local: "host", remote: "srflx" } } },
      { id: 2 },
    ],
  };

  it("reads the matching consumer's candidate types", () => {
    expect(candidateTypesForConsumer(snapshot, 1)).toEqual({ local: "host", remote: "srflx" });
  });

  it("is null for a consumer id not present in the snapshot", () => {
    expect(candidateTypesForConsumer(snapshot, 999)).toBeNull();
  });

  it("is null when the matching consumer has no (or malformed) feedback", () => {
    expect(candidateTypesForConsumer(snapshot, 2)).toBeNull();
    expect(candidateTypesForConsumer(null, 1)).toBeNull();
  });
});
