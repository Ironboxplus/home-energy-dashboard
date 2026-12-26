import { expect, test } from "@playwright/test";

// PLAN_CAMERA.md §7.2, rewritten 2026-09-08 along with the component.
//
// The previous version of this file asserted that opening the detail view
// opened `ws://192.168.4.100:1984/api/ws?src=cam158` and that a failure showed
// "暂时无法连接直播，请确认在家中 Wi-Fi 下查看。". Both are gone, and the
// reason they are gone is the reason this spec now inverts its main assertion:
//
//   a ws:// or http:// request from an https page is blockable mixed content,
//   refused by the browser before any network I/O, with the http exemption
//   covering only localhost/127.0.0.1/::1 and never 192.168.x.x.
//
// Production serves from https://home.example.com, so that path never worked
// there -- and this suite could not catch it, because playwright.config.ts
// runs everything on an http origin where the rule does not fire. A spec that
// asserts the browser DOES reach a private address is therefore worse than no
// spec: it was pinning the defect in place. What matters now is the negative.
//
// What this file does NOT cover, stated rather than quietly dropped: the
// approved-device happy path (a real SDP offer relayed to a real upstream, and
// the teardown on close). Reaching it in a browser means walking the whole
// §7.3 approval flow -- register, log in with the password, approve, poll --
// against a server configured with a session secret and a camera password.
// That is worth building; it is not built here. The relay itself, including
// the 200/401/502/503 split and the fact that the upstream's Location header
// never reaches the browser, is proved against a real node:http upstream in
// tests/integration/camera-signal-route.test.ts.

// Every test in this file stubs at least one /api/ route, and none of those
// stubs work while the PWA service worker is running. sw.js:24-26 answers any
// same-origin /api/ request with its own `fetch(request)` from the worker
// context, and page.route() cannot see a service-worker-originated request --
// so the stub silently stops applying and the REAL dev-server route answers
// instead. Nothing about that failure looks like a service worker: the stub
// simply appears to have no effect.
//
// This used to be set on individual describes with a comment saying only the
// two tests that navigate twice needed it, on the theory that the worker was
// not active yet during a single navigation. That theory was wrong -- sw.js's
// activate handler calls clients.claim(), so the worker takes over the page it
// installed on, and any request issued after that (the access probe fires on a
// button click, hundreds of ms in) already goes through it. Measured
// 2026-09-10: five tests here were failing for exactly this reason and only
// this reason -- "the TURN servers ... reach the rung 0 peer connection" (no
// RTCPeerConnection constructed), "switching quality sends a new signal
// request" (no signal request), and three of the four password tests, whose
// /api/v1/camera/login stubs were bypassed so completely that the real route
// answered 429 from a rate limiter the earlier bypassed attempts had tripped.
// That 429 is also why the one rate-limit test kept passing: it expected the
// status the real server happened to be returning.
//
// Hence file scope. A test here that genuinely wants the service worker should
// re-enable it on its own describe and say why.
test.use({ serviceWorkers: "block" });

/** Anything the browser must never be seen talking to. */
const PRIVATE_ADDRESS = /(^|\/\/)(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)|:1984|:8189/;

function isOurOrigin(url: string, baseURL: string | undefined): boolean {
  return baseURL !== undefined && url.startsWith(baseURL);
}

test("the browser never contacts a private address when the camera detail view is opened", async ({ page, baseURL }) => {
  // The single most important property of the §7.2 rewrite. Signalling goes
  // through this dashboard's own origin; go2rtc's addresses (both rungs, now
  // that camd is retired) live in
  // server configuration where the browser cannot see them. Media is
  // unaffected -- ICE decides the media path, and with both ends on the home
  // LAN it still picks the host candidate pair.
  const offOrigin: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (url.startsWith("data:") || url.startsWith("blob:")) return;
    if (!isOurOrigin(url, baseURL)) offOrigin.push(url);
  });

  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");

  // Give a late connection attempt a moment to surface rather than racing it.
  await page.waitForTimeout(1_500);

  expect(offOrigin.filter((url) => PRIVATE_ADDRESS.test(url))).toEqual([]);
});

test("an unapproved device is told it is waiting for approval, from a real 401 rather than a stubbed one", async ({ page }) => {
  // Deliberately NOT page.route()'d. A fixture-fulfilled 401 would only prove
  // the fixture; this dev server has no credential store configured, so
  // /api/v1/camera/access answers 401 on its own -- which is exactly the
  // status an unapproved device sees in production.
  const probeStatuses: number[] = [];
  page.on("response", (response) => {
    if (response.url().includes("/api/v1/camera/access")) probeStatuses.push(response.status());
  });

  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();

  await expect(page.getByText("等待授权。已经通知家人，稍后会自动开始。")).toBeVisible();
  expect(probeStatuses).toContain(401);
});

test("a viewer who cannot watch is never asked to type anything, and never sent to check the Wi-Fi", async ({ page }) => {
  // §7.3's hardest constraint: the elderly viewer's device cannot be asked for
  // a password, and nobody can reach it to type one. The old guessed sentence
  // is asserted absent by its exact text -- if it ever comes back, whether
  // through a revert or someone reaching for a familiar-looking string, this
  // fails rather than quietly shipping a viewer sitting at home instructions
  // to go restart their router.
  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");

  await expect(page.getByText("请确认在家中 Wi-Fi 下查看")).toHaveCount(0);
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
});

test("the home screen does not probe or signal for the camera before the card is opened", async ({ page }) => {
  // PLAN_CAMERA.md §1.1's "点开卡片才起预览", restated for the routes that
  // replaced the WebSocket. camera-snapshot-card.spec.ts covers the same claim
  // from the card's own side; this is what "opening" is measured against.
  const cameraCalls: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/v1/camera/access") || path.startsWith("/api/v1/camera/signal")) cameraCalls.push(path);
  });

  await page.goto("/");
  await page.waitForTimeout(1_000);
  expect(cameraCalls).toEqual([]);
});

test("the TURN servers the access probe issues reach the rung 0 peer connection", async ({ page }) => {
  // Found by a real browser off the home LAN on 2026-09-09, not by review.
  // 档0 negotiated perfectly -- 201, answer applied, four remote candidates
  // including a public srflx one -- and then went straight to `failed`,
  // because CameraLivePreview passed iceServersRef only to 档1. With
  // `iceServers: []` Chrome gathers host candidates on the VIEWER's own LAN
  // and nothing else, so it offers the camera host a set of addresses that
  // host has no route to. Every viewer outside the house saw 摄像头暂时不可用.
  //
  // The assertion is on the RTCPeerConnection CONSTRUCTOR argument rather
  // than on getStats(): this suite has no TURN server to actually relay
  // through, and the defect was entirely in what the component chose to
  // configure. A stats-level assertion would need real infrastructure to say
  // anything, and would still not pin the thing that broke.
  const relayUrl = "turn:198.51.100.7:3478?transport=udp";
  await page.addInitScript((url) => {
    const Original = window.RTCPeerConnection;
    (window as unknown as { __pcIceServers: unknown[] }).__pcIceServers = [];
    const Wrapped = function (this: unknown, config?: RTCConfiguration, ...rest: unknown[]) {
      (window as unknown as { __pcIceServers: unknown[] }).__pcIceServers.push(config?.iceServers ?? null);
      return new (Original as unknown as new (c?: RTCConfiguration, ...r: unknown[]) => RTCPeerConnection)(config, ...rest);
    } as unknown as typeof RTCPeerConnection;
    Wrapped.prototype = Original.prototype;
    Object.setPrototypeOf(Wrapped, Original);
    window.RTCPeerConnection = Wrapped;
    void url;
  }, relayUrl);

  await page.route(
    (url) => url.pathname === "/api/v1/camera/access",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          state: "allowed",
          can_approve_devices: false,
          ice_servers: [{ urls: [relayUrl], username: "1788924190:cam:test", credential: "not-a-real-credential", credentialType: "password" }],
        }),
      }),
  );
  // Answering the signalling POST is not needed: the peer connection is
  // constructed before the offer is even created, so the configuration under
  // test is already decided by the time this 502 arrives.
  await page.route(
    (url) => url.pathname === "/api/v1/camera/signal",
    (route) => route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "ice-test" } }) }),
  );

  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
  await page.waitForTimeout(2_000);

  const configured = await page.evaluate(() => (window as unknown as { __pcIceServers: RTCIceServer[][] }).__pcIceServers);
  expect(configured.length, "no RTCPeerConnection was constructed at all").toBeGreaterThan(0);
  const flattened = configured.flat().flatMap((server) => (Array.isArray(server?.urls) ? server.urls : server?.urls ? [server.urls] : []));
  expect(flattened).toContain(relayUrl);
});

/**
 * 画质 and 连接线路 sit behind one button in the picture's top-left corner
 * (user, 2026-09-26), closed by default and closed again by every pick.
 */
async function openLiveSettings(page: import("@playwright/test").Page): Promise<void> {
  const toggle = page.getByTestId("camera-live-settings-toggle");
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
}

// PLAN_CAMERA_QUALITY.md §3/§4. The selector itself: behind the button in the
// picture's top-left corner since 2026-09-26 (it was a row under the picture),
// defaulting to 1080p, and persisted per-device via localStorage. The server-side quality->src mapping these signal requests
// rely on is proved against a real node:http upstream in
// tests/integration/camera-signal-route.test.ts, not re-proven here.
// PLAN_REF.MD §5/§10① (task #5, 2026-09-10): the default moved from 720p to
// 1080p -- the only tier with real remote measurement stays selectable, it is
// just no longer what a fresh device lands on. See camera-quality-selector.tsx
// for the label-side half of this same coupling.
test("the quality selector opens from the picture's corner button and defaults to 1080p", async ({ page }) => {
  // An approved device: the button is not offered over the password prompt,
  // where there is nothing to switch yet.
  await page.route(
    (url) => url.pathname === "/api/v1/camera/access",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
  );
  await page.route(
    (url) => url.pathname === "/api/v1/camera/signal",
    (route) => route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "quality-default-test" } }) }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");

  // Closed at first: nothing but the button over the picture.
  await expect(page.getByRole("radio", { name: "标准 720p" })).toHaveCount(0);
  await expect(page.getByTestId("camera-live-settings-toggle")).toContainText("高清");
  await openLiveSettings(page);
  for (const label of ["流畅 480p", "标准 720p", "高清 1080p（默认）", "原画 · 直通不转码"]) {
    await expect(page.getByRole("radio", { name: label })).toBeVisible();
  }
  await expect(page.getByRole("radio", { name: "高清 1080p（默认）" })).toHaveAttribute("aria-checked", "true");
});

test("switching quality sends a new signal request naming the picked tier, without leaking a private address", async ({ page, baseURL }) => {
  const offOrigin: string[] = [];
  const signalQualities: (string | null)[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (url.startsWith("data:") || url.startsWith("blob:")) return;
    if (!isOurOrigin(url, baseURL)) offOrigin.push(url);
  });

  // Stubbed exactly like the "TURN servers" test above: "allowed" lets the
  // component proceed to real WebRTC negotiation (RTCPeerConnection, offer,
  // ICE gathering are all real), and the 502 is enough of an answer to move
  // the component past "connecting" -- only the REQUEST this test cares
  // about, not the response.
  await page.route(
    (url) => url.pathname === "/api/v1/camera/access",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
  );
  await page.route(
    (url) => url.pathname === "/api/v1/camera/signal",
    (route) => {
      signalQualities.push(new URL(route.request().url()).searchParams.get("quality"));
      return route.fulfill({
        status: 502,
        contentType: "application/json",
        headers: { "X-Request-Id": "quality-switch-test" },
        body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "quality-switch-test" } }),
      });
    },
  );

  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
  // Same timing budget the "diagnostics" describe below already relies on for
  // an identical allowed+502 stub combination -- ICE gathering on a
  // no-ice_servers RTCPeerConnection only gathers host candidates, which
  // completes fast enough that 500ms is not a guess made up for this test.
  await page.waitForTimeout(500);
  expect(signalQualities.at(-1), `first connection attempt should default to 1080p, saw ${JSON.stringify(signalQualities)}`).toBe("1080");

  await openLiveSettings(page);
  await page.getByRole("radio", { name: "标准 720p" }).click();
  await page.waitForTimeout(500);
  expect(signalQualities.at(-1), `switching to 720p should re-signal with quality=720, saw ${JSON.stringify(signalQualities)}`).toBe("720");

  expect(offOrigin.filter((url) => PRIVATE_ADDRESS.test(url))).toEqual([]);
});

test.describe("a picked quality survives a reload", () => {
  test("a quality picked before reload is still selected after", async ({ page }) => {
    await page.route(
      (url) => url.pathname === "/api/v1/camera/access",
      (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
    );
    await page.route(
      (url) => url.pathname === "/api/v1/camera/signal",
      (route) =>
        route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "quality-persist-test" } }),
        }),
    );

    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
    await openLiveSettings(page);
    await page.getByRole("radio", { name: "流畅 480p" }).click();
    await page.waitForTimeout(300);

    // Not a second click: dashboard-overview.tsx keeps the open detail dialog
    // in the URL's `detail` query param, so the reload alone reopens the same
    // camera dialog and remounts CameraLivePreview fresh -- the same
    // mechanic the diagnostics test below documents in more detail.
    await page.reload();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
    await openLiveSettings(page);
    await expect(page.getByRole("radio", { name: "流畅 480p" })).toHaveAttribute("aria-checked", "true");
  });
});

// PLAN_REF.MD §10① (task #5, 2026-09-10). localStorage.setItem for
// camera-preview-quality only ever happens inside changeQuality
// (camera-live-preview.tsx), so a stored "720" can only mean one thing: a
// real person clicked that pill before this default moved to 1080p. Moving
// the DEFAULT_PREVIEW_QUALITY constant alone does nothing for that device --
// "720" is still a perfectly legal value it will keep reading back forever.
// The migration has to be exactly once: a device that reads "720", gets
// migrated to 1080p, and later has someone deliberately pick 720p again must
// NOT have that second, real choice silently reverted on the next reload --
// that would be a "settings won't stick" bug strictly worse than the one this
// migration exists to fix.
test.describe("default quality migration to 1080p (#5, §10①)", () => {
  test("a legacy stored 720p preference migrates to 1080p exactly once, and a deliberate post-migration choice of 720p survives a reload", async ({ page }) => {
    await page.route(
      (url) => url.pathname === "/api/v1/camera/access",
      (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
    );
    await page.route(
      (url) => url.pathname === "/api/v1/camera/signal",
      (route) =>
        route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "quality-migration-test" } }),
        }),
    );

    await page.goto("/");
    // Simulates a device that explicitly chose 720p before 1080p became the
    // default. Deliberately page.evaluate AFTER goto, not page.addInitScript
    // before it: an addInitScript callback re-runs on EVERY navigation this
    // page makes for the rest of the test, including the two page.reload()
    // calls below, which would keep re-injecting "720" and silently defeat
    // the very reloads this test uses to prove the migration sticks.
    // page.evaluate here is safe precisely because CameraLivePreview does not
    // mount (and so never calls readStoredQuality) until the detail dialog is
    // opened by the click right below -- there is no hydration race to lose.
    await page.evaluate(() => window.localStorage.setItem("camera-preview-quality", "720"));
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
    await openLiveSettings(page);
    await expect(page.getByRole("radio", { name: "高清 1080p（默认）" })).toHaveAttribute("aria-checked", "true");

    // Reload with no further intervention. The migration marker is now set,
    // AND the underlying stored value was itself rewritten to "1080" -- both
    // have to hold, otherwise this second load would fall through to the
    // plain read, find "720" still sitting there untouched, and read back the
    // pre-migration value.
    await page.reload();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
    await openLiveSettings(page);
    await expect(page.getByRole("radio", { name: "高清 1080p（默认）" })).toHaveAttribute("aria-checked", "true");

    // Now the viewer deliberately picks 720p again, AFTER the migration
    // already ran. This must survive a reload -- if the marker is not
    // actually gating the rewrite, this reload silently overrides a real,
    // just-made choice back to 1080p.
    await page.getByRole("radio", { name: "标准 720p" }).click();
    await page.waitForTimeout(300);
    await page.reload();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
    await openLiveSettings(page);
    await expect(page.getByRole("radio", { name: "标准 720p" })).toHaveAttribute("aria-checked", "true");
  });
});

// PLAN_CAMERA_MEDIA.md §4 S4. Before this, a failure showed one fixed
// sentence on screen and left nothing behind it anywhere -- no status code, no
// reason, no console output at all. The two cases below are the ones the plan
// names explicitly: a real 401 (an unapproved device, exercised above without
// any stub) and a 502 (the exact status code src/app/api/v1/camera/signal/
// route.ts sends when its upstream fetch throws -- see that file's own
// apiError("upstream_unavailable", ..., 502) call). This dev server has no
// live .11 to reach for a real 502, so the second scenario stubs only the
// network response the browser receives for that one route -- it does not
// touch camera-access.ts or signal/route.ts, and the relay behaviour those
// exercise is proved for real (against a real node:http upstream) in
// tests/integration/camera-signal-route.test.ts. What this test proves is
// narrower and complementary: that the component's own console diagnostics
// tell these two failures apart, while the elderly-facing text does not
// change at all.
//
// This describe is where the service-worker blind spot was first hit (without
// the file-level serviceWorkers: "block" above, scenario 2 below still showed
// the real 401 from scenario 1).
test.describe("diagnostics", () => {
  test("401 and 502 leave differently-shaped diagnostic records in the console, and neither reaches the elderly-facing text", async ({ page }) => {
    const diagnosticRecords: Record<string, unknown>[] = [];
    page.on("console", (msg) => {
      if (msg.type() !== "warning") return;
      const objectArg = msg.args()[1];
      if (!objectArg) return;
      void objectArg
        .jsonValue()
        .then((value) => {
          if (value && typeof value === "object" && "httpStatus" in (value as Record<string, unknown>)) {
            diagnosticRecords.push(value as Record<string, unknown>);
          }
        })
        .catch(() => undefined);
    });

    // Scenario 1: a real, unstubbed 401 -- the same response the "awaiting
    // approval" test above asserts against.
    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await expect(page.getByText("等待授权。已经通知家人，稍后会自动开始。")).toBeVisible();
    await page.waitForTimeout(500);

    // Scenario 2: the access probe is stubbed to report "allowed" so the
    // component proceeds to WebRTC negotiation, and the signalling POST is
    // stubbed to answer exactly what a real upstream failure produces (502,
    // matching signal/route.ts's own apiError shape and its X-Request-Id
    // header). The RTCPeerConnection, offer, and ICE gathering are all real;
    // only the network response for these two routes is replaced.
    await page.route(
      (url) => url.pathname === "/api/v1/camera/access",
      (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
    );
    await page.route(
      (url) => url.pathname === "/api/v1/camera/signal",
      (route) =>
        route.fulfill({
          status: 502,
          contentType: "application/json",
          headers: { "X-Request-Id": "diagnostic-test-request-id" },
          body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "diagnostic-test-request-id" } }),
        }),
    );
    // Not a second click: dashboard-overview.tsx keeps the open detail dialog
    // in the URL's `detail` query param (see its urlDomain()), so the reload
    // alone reopens the same camera dialog and remounts CameraLivePreview
    // fresh -- exactly what re-running the probe needs.
    await page.reload();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
    await expect(page.getByText("摄像头暂时不可用。")).toBeVisible();
    await page.waitForTimeout(500);

    const record401 = diagnosticRecords.find((record) => record.httpStatus === 401);
    const record502 = diagnosticRecords.find((record) => record.httpStatus === 502);
    expect(record401, `no console diagnostic carried httpStatus 401; saw ${JSON.stringify(diagnosticRecords)}`).toBeTruthy();
    expect(record502, `no console diagnostic carried httpStatus 502; saw ${JSON.stringify(diagnosticRecords)}`).toBeTruthy();
    expect(record401?.cause).toBe("awaiting-approval");
    expect(record502?.cause).toBe("signal-rejected");
    expect(record401?.cause).not.toBe(record502?.cause);
    expect(record502?.requestId).toBe("diagnostic-test-request-id");

    // The screen text an elderly viewer sees is exactly the same one sentence
    // in both cases (already asserted above); none of the diagnostic vocabulary
    // ever appears in it.
    await expect(page.getByText(/httpStatus|signal-rejected|awaiting-approval/i)).toHaveCount(0);
  });
});

// PLAN_GO2RTC.md §7.2 rows 2-4 (per-request ICE injection + the server-side
// downgrade decision, server/services/camera-go2rtc-ice.ts): a failed
// hole-punch is only visible to the server through a SECOND signal request
// carrying the SAME X-Camera-Session-ID as the failed attempt -- the decision
// is evaluated at the START of the next request for that session, not
// pushed by go2rtc. Before this fix, two independent bugs made that second
// request unreachable: LiveWhepSession.connect() minted a brand-new random
// session id on every call, and a "no-bytes" watchdog verdict went straight
// to stop()/unavailable with no reconnect at all.
//
// The exact server-side header (X-Go2rtc-Ice-Transport-Policy: relay) is
// NOT observable from here on purpose: it is sent by the dashboard's own
// Next.js server to go2rtc, a hop this browser-facing test cannot see --
// page.route() only intercepts requests the BROWSER makes. That half of the
// contract ("same session id, previous attempt failed -> next request gets
// policy=relay") is what tests/integration/camera-signal-ice.test.ts proves,
// against the real serveCameraSignal function. What THIS test proves is the
// half that lives in the browser and that no server-side test can reach:
// that a real no-bytes failure actually produces a second /signal request,
// and that it carries the identical session id the first one did -- without
// both of those being true, the server-side decision above has nothing to
// run on, no matter how correct it is in isolation.
//
// RTCPeerConnection is replaced wholesale (not wrapped, unlike the "TURN
// servers" test above) rather than driven through a real SDP exchange:
// getting a real browser to negotiate successfully and then reliably stay at
// zero bytesReceived for 5s, twice, deterministically, would need a real
// (or realistically faked) ICE/DTLS peer -- infrastructure this suite does
// not have and that a hand-written SDP answer could not reliably fake either
// (a malformed one would fail setRemoteDescription outright, which is a
// different code path than the one under test here). The fake reports
// iceGatheringState "complete" immediately and getStats() with zero bytes on
// every call, so LiveWhepSession.negotiate() resolves the same way a real
// negotiation does and the first-frame watchdog's own (already unit-tested)
// decision logic drives the rest.
// This describe is where the single-navigation half of the service-worker
// blind spot was first observed (clients.claim() lands well inside its 25s
// wait), which is what the file-level serviceWorkers: "block" above generalises
// from. Without it, /api/v1/camera/access and /signal stop being interceptable
// partway through and the real handlers answer instead -- which looks exactly
// like the fix under test being broken (signalSessionIds stays empty).
test.describe("no-bytes retry", () => {
  test("a no-bytes hole-punch failure is retried exactly once, carrying the same session id both times", async ({ page }) => {
    test.setTimeout(60_000);

    await page.addInitScript(() => {
      class FakePeerConnection extends EventTarget {
        iceGatheringState = "complete";
        connectionState = "connected";
        localDescription: RTCSessionDescriptionInit | null = null;
        addTransceiver() {
          return {} as RTCRtpTransceiver;
        }
        async createOffer() {
          return { type: "offer", sdp: "v=0\r\n" } as RTCSessionDescriptionInit;
        }
        async setLocalDescription(description: RTCSessionDescriptionInit) {
          this.localDescription = description;
        }
        async setRemoteDescription() {}
        async getStats() {
          const report = new Map<string, unknown>();
          report.set("inbound-rtp-video", { type: "inbound-rtp", kind: "video", bytesReceived: 0, framesDecoded: 0 });
          return report as unknown as RTCStatsReport;
        }
        getReceivers() {
          return [] as RTCRtpReceiver[];
        }
        close() {}
      }
      window.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection;
    });

    await page.route(
      (url) => url.pathname === "/api/v1/camera/access",
      (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
    );

    const signalSessionIds: (string | null)[] = [];
    await page.route(
      (url) => url.pathname === "/api/v1/camera/signal",
      (route) => {
        signalSessionIds.push(route.request().headers()["x-camera-session-id"] ?? null);
        // No Location header: the real route deliberately never forwards
        // upstream's one (see signal/route.ts's own comment on why -- it
        // would name an address on `.11`). Sending one here would exercise
        // a genuinely separate, pre-existing latent bug in
        // live-whep-session.ts's `new URL(location, this.whepUrl)` (throws,
        // because this.whepUrl is always a relative path in this app), not
        // anything this test is about.
        route.fulfill({ status: 201, contentType: "application/sdp", body: "v=0\r\n" });
      },
    );

    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");

    // The watchdog's own 5s budget, sampled every 2s (STATS_POLL_INTERVAL_MS),
    // means the first "no-bytes" verdict lands around the 4th tick (~8s in);
    // the retry runs the identical cycle again before finally giving up. 25s
    // covers both cycles with real margin, well inside this test's own 60s
    // override above.
    await page.waitForTimeout(25_000);

    expect(signalSessionIds.length, `expected exactly 2 signal requests (initial attempt + one budgeted retry), saw ${JSON.stringify(signalSessionIds)}`).toBe(2);
    expect(signalSessionIds[0], "the first request must carry a real session id").toBeTruthy();
    expect(signalSessionIds[1], "the retry must reuse the SAME session id -- a fresh one would make the server's downgrade decision unreachable").toBe(signalSessionIds[0]);

    await expect(page.getByText("摄像头暂时不可用。")).toBeVisible();
  });
});

// PLAN_GO2RTC.md §7.1①/F2 follow-up: F2 made rung 1 (go2rtc's own nvenc
// stream now, no longer camd) process the same X-Go2rtc-Ice-Servers /
// X-Go2rtc-Ice-Transport-Policy headers rung 0 always has -- but that only
// matters if the escalation request the browser actually sends carries the
// SAME X-Camera-Session-ID rung0's own connection used, so the server's
// downgrade decision (server/services/camera-go2rtc-ice.ts, keyed on that
// header) can see whatever this session already learned about this
// network. Before this fix, startEscalation()'s LiveWhepSession.connect()
// call passed nothing past iceServers, so sessionId fell to connect()'s own
// randomSessionId() default -- a FRESH id, unrelated to rung0's
// iceSessionIdRef, on every single escalation.
//
// Unlike the no-bytes retry above, escalation has no retry loop
// (escalationAttemptedRef fires at most once per mount), so this cannot be
// proved the way that one is (two requests, same id, across a retry) --
// there is exactly one rung=1 request to ever examine in a single viewing
// session. What this asserts instead is the one thing that actually
// matters: that THIS ONE request's own X-Camera-Session-ID header is
// identical to the rung=0 request that preceded it -- not merely that a
// rung=1 request happened at all, which a fresh random id would produce
// just as easily. A test that only checked "did escalation happen" would
// still pass with the defect this fixes still in place.
test.describe("rung 1 escalation carries the session id", () => {
  test("a sustained-packet-loss escalation to rung 1 reuses rung 0's own session id", async ({ page }) => {
    test.setTimeout(30_000);

    await page.addInitScript(() => {
      class FakePeerConnection extends EventTarget {
        iceGatheringState = "complete";
        connectionState = "connected";
        localDescription: RTCSessionDescriptionInit | null = null;
        private statsTick = 0;
        addTransceiver() {
          return {} as RTCRtpTransceiver;
        }
        async createOffer() {
          return { type: "offer", sdp: "v=0\r\n" } as RTCSessionDescriptionInit;
        }
        async setLocalDescription(description: RTCSessionDescriptionInit) {
          this.localDescription = description;
        }
        async setRemoteDescription() {
          // Fires after LiveWhepSession's constructor has already registered
          // its own "track" listener (negotiate() runs after the
          // constructor), so this reaches it. Only rung0 reaching "playing"
          // matters here (that is what starts stats polling) -- firing on
          // the rung1 connection too is harmless, nothing reads its stream.
          queueMicrotask(() => {
            // Shaped like a real RTCTrackEvent: the session reads track and receiver.
            const track = document.createElement("canvas").captureStream().getVideoTracks()[0]!;
            const fakeEvent = new Event("track") as unknown as RTCTrackEvent;
            Object.defineProperty(fakeEvent, "streams", { value: [new MediaStream([track])] });
            Object.defineProperty(fakeEvent, "track", { value: track });
            Object.defineProperty(fakeEvent, "receiver", { value: {} });
            this.dispatchEvent(fakeEvent);
          });
        }
        async getStats() {
          this.statsTick += 1;
          const report = new Map<string, unknown>();
          // ~33% packet loss every single interval -- comfortably over
          // evaluateRungSelection's 5% sustained-loss threshold from the
          // first computable interval onward, with real (growing) bytes and
          // decoded frames too so the first-frame watchdog reads this as
          // healthy and lets the rung-selection check run at all rather
          // than diverting into its own bytes-without-frames/no-bytes
          // branches.
          report.set("inbound-rtp-video", {
            type: "inbound-rtp",
            kind: "video",
            bytesReceived: this.statsTick * 1_000,
            framesDecoded: this.statsTick,
            packetsReceived: this.statsTick * 10,
            packetsLost: this.statsTick * 5,
            framesDropped: 0,
          });
          return report as unknown as RTCStatsReport;
        }
        getReceivers() {
          return [] as RTCRtpReceiver[];
        }
        close() {}
      }
      window.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection;
    });

    await page.route(
      (url) => url.pathname === "/api/v1/camera/access",
      (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
    );

    const signalRequests: { rung: string | null; sessionId: string | null }[] = [];
    await page.route(
      (url) => url.pathname === "/api/v1/camera/signal",
      (route) => {
        const requestUrl = new URL(route.request().url());
        signalRequests.push({ rung: requestUrl.searchParams.get("rung"), sessionId: route.request().headers()["x-camera-session-id"] ?? null });
        route.fulfill({ status: 201, contentType: "application/sdp", body: "v=0\r\n" });
      },
    );

    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");

    // 3 samples (DEFAULT_RUNG_SELECTION_CONFIG.minSamples) at
    // STATS_POLL_INTERVAL_MS=2000 apart is the earliest evaluateRungSelection
    // can escalate (2 real intervals to call "sustained" across); 15s gives
    // real margin over that ~6s floor for startup negotiation and scheduling
    // jitter, well inside this test's own 30s override above.
    await page.waitForTimeout(15_000);

    const rung0Requests = signalRequests.filter((request) => request.rung === "0");
    const rung1Requests = signalRequests.filter((request) => request.rung === "1");
    expect(rung0Requests.length, `expected exactly one rung0 request, saw ${JSON.stringify(signalRequests)}`).toBe(1);
    expect(rung1Requests.length, `expected exactly one rung1 escalation request (no retry loop), saw ${JSON.stringify(signalRequests)}`).toBe(1);
    expect(rung0Requests[0]!.sessionId, "the rung0 request must carry a real session id").toBeTruthy();
    expect(
      rung1Requests[0]!.sessionId,
      "the rung1 escalation must carry the SAME session id as rung0 -- a fresh one would make the server's downgrade decision blind to this session's own history",
    ).toBe(rung0Requests[0]!.sessionId);
  });
});

// 2026-09-09: the user hit 等待授权 on their own phone from another city,
// with nobody home to click approve, and asked for exactly this: "需要输入
// 密码你就弹窗输入密码，把pair页面删掉" -- a password shortcut inline in this
// dialog instead of a dead end pointing at a separate page that no longer
// exists. CameraPasswordPrompt (features/camera/components/
// camera-password-prompt.tsx) and DeviceApprovalPanel (.../
// device-approval-panel.tsx) are what replaced /pair; these specs are their
// only browser-level coverage; camera-live-preview.tsx's own unit-adjacent
// behaviour (generation fencing, the runAccessProbe extraction) has no
// component test and is exercised only here and by tsc/eslint.
test.describe("password shortcut and device approval", () => {
  test("我知道密码 reveals a password field that does not exist until it is clicked, and never auto-focuses it", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await expect(page.getByText("等待授权。已经通知家人，稍后会自动开始。")).toBeVisible();
    // Repeats the existing "never asked to type anything" assertion at the
    // point that matters most for THIS spec: before the reveal control is
    // touched, there is no password field for a script or a screen reader to
    // trip over, on the very screen this test is about to reveal one on.
    await expect(page.locator('input[type="password"]')).toHaveCount(0);

    await page.getByRole("button", { name: "我知道密码" }).click();
    const passwordField = page.locator('input[type="password"]');
    await expect(passwordField).toHaveCount(1);
    await expect(passwordField).not.toBeFocused();
  });

  test("a wrong password gets its own sentence, not the network-failure one", async ({ page }) => {
    await page.route(
      (url) => url.pathname === "/api/v1/camera/login",
      (route) =>
        route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "unauthorized", message: "密码不正确。", request_id: "wrong-password-test" } }),
        }),
    );

    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await page.getByRole("button", { name: "我知道密码" }).click();
    await page.locator('input[type="password"]').fill("not-the-real-password");
    await page.getByRole("button", { name: "登录" }).click();

    await expect(page.getByText("密码不对，请再输入一次。")).toBeVisible();
    await expect(page.getByText("网络不通")).toHaveCount(0);
    // No navigation happened -- the dialog (and the rest of this test file's
    // "no page reload" claim) is still the same one that was open before.
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
  });

  test("a rate-limited attempt says so honestly -- server/services/device-access.ts's consumePasswordAttempt, not a guess about the password", async ({ page }) => {
    await page.route(
      (url) => url.pathname === "/api/v1/camera/login",
      (route) =>
        route.fulfill({
          status: 429,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "rate_limited", message: "尝试过于频繁，请稍后再试。", request_id: "rate-limit-test" } }),
        }),
    );

    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await page.getByRole("button", { name: "我知道密码" }).click();
    await page.locator('input[type="password"]').fill("whatever-the-real-one-is");
    await page.getByRole("button", { name: "登录" }).click();

    await expect(page.getByText("尝试次数太多了，请过一会儿再试。")).toBeVisible();
    // The one honest person who actually knows the password must never be
    // told they mistyped it when the real cause is the rate limit.
    await expect(page.getByText("密码不对")).toHaveCount(0);
  });

  test("a network failure while logging in is its own sentence, not a wrong password", async ({ page }) => {
    await page.route(
      (url) => url.pathname === "/api/v1/camera/login",
      (route) => route.abort("connectionfailed"),
    );

    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await page.getByRole("button", { name: "我知道密码" }).click();
    await page.locator('input[type="password"]').fill("whatever-the-real-one-is");
    await page.getByRole("button", { name: "登录" }).click();

    await expect(page.getByText("网络不通，请检查网络后再试一次。")).toBeVisible();
    await expect(page.getByText("密码不对")).toHaveCount(0);
  });

  test("a correct password connects in place, without a page reload, and reveals the management entry", async ({ page }) => {
    let loginCalls = 0;
    let probeCalls = 0;
    // The probe answers 401 (awaiting-approval, can_approve_devices: false)
    // until login succeeds, then 200 (allowed, can_approve_devices: true) --
    // exactly what a real /api/v1/camera/access does once the login POST has
    // minted a password-session cookie (evaluateDeviceAccess's
    // hasPasswordSession branch). This is what proves runAccessProbe is
    // actually re-run rather than the component just trusting the login
    // response.
    await page.route(
      (url) => url.pathname === "/api/v1/camera/access",
      (route) => {
        probeCalls += 1;
        if (loginCalls === 0) {
          route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ state: "awaiting-approval", can_approve_devices: false }) });
        } else {
          route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: true, ice_servers: [] }) });
        }
      },
    );
    await page.route(
      (url) => url.pathname === "/api/v1/camera/login",
      (route) => { loginCalls += 1; route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) }); },
    );
    // Fulfilled rather than left real: the point of this test is the probe
    // re-run and the approval panel, not a real WHEP negotiation, and a real
    // negotiation attempt against this dev server would only add noise (it
    // has no upstream to answer it either way).
    await page.route(
      (url) => url.pathname === "/api/v1/camera/signal",
      (route) =>
        route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "post-login-signal-test" } }),
        }),
    );
    await page.route(
      (url) => url.pathname === "/api/v1/camera/devices",
      (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ pending: [], hidden_by_cap: 0, flood_suspected: false, approved: [] }),
        }),
    );

    const navigations: string[] = [];
    page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) navigations.push(frame.url()); });

    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await expect(page.getByText("等待授权。已经通知家人，稍后会自动开始。")).toBeVisible();
    const navigationCountBeforeLogin = navigations.length;

    await page.getByRole("button", { name: "我知道密码" }).click();
    await page.locator('input[type="password"]').fill("the-real-password");
    await page.getByRole("button", { name: "登录" }).click();

    // The approval panel appearing is the outward proof that the probe was
    // re-run and returned can_approve_devices: true -- there is no other way
    // for it to render (camera-live-preview.tsx gates it purely on that
    // field, independent of connection status).
    await expect(page.getByTestId("camera-device-management")).toBeVisible();
    await expect(page.getByRole("heading", { name: "批准设备" })).toHaveCount(0);
    await page.getByTestId("camera-device-management").click();
    await expect(page.getByRole("heading", { name: "批准设备" })).toBeVisible();
    expect(loginCalls).toBe(1);
    expect(probeCalls).toBeGreaterThanOrEqual(2);
    // No page.goto/reload/history navigation happened between opening the
    // dialog and the panel appearing -- exactly the "do not reload the page"
    // requirement.
    expect(navigations.length).toBe(navigationCountBeforeLogin);
  });
});

// PLAN_REF.MD §3/§10② (task #9, 2026-09-10). Root cause: camera-live-preview.tsx
// used to have only a `hidden` branch in its visibilitychange handler, and
// stop() (which that branch called) never reset state.status back off
// "playing" -- so lock -> hidden -> stop() killed the PeerConnection, unlock
// -> visible -> nothing ran at all, and the viewer was left looking at a dead
// <video> (still opacity-100) with NO overlay over it, because the overlay
// only renders for a non-"playing" status. The user's own screenshot was
// exactly this: a broken-poster placeholder with nothing on top of it.
//
// Revised in team-lead review (2026-09-10): an earlier version of both this
// file's fix and this describe reconnected unconditionally on every single
// `visible`, which would also reconnect on a sub-second app-switch/
// notification-shade blip -- pure teardown/rebuild churn on a phone. The
// fix now gates on whether the session actually died (see
// camera-live-preview.tsx's onVisibilityChange for the two signals it reads),
// so these two tests cover both sides of that gate: a blip that must do
// nothing, and a real death that must recover automatically.
//
// Headless Chromium has no OS lock screen to trigger for real, and
// document.visibilityState is a read-only accessor with no scriptable
// "go to background" API -- overriding the getter and dispatching the exact
// event a real OS backgrounding fires is standard practice for testing the
// Page Visibility API and an injected TRIGGER, not a stand-in for the thing
// under test. Same technique as tests/e2e/opera-lab-hidden-timing.spec.ts.
//
// RTCPeerConnection is replaced wholesale, same reasoning and same shape as
// the "no-bytes retry" and "rung 1 escalation" describes above: getting a
// real browser through a full SDP/ICE/DTLS exchange twice, deterministically,
// around a simulated lock/unlock, is infrastructure this suite does not
// have. getStats() reports growing, lossless counters on every tick so
// neither the first-frame watchdog nor rung-selection's "stalled"/"escalate"
// checks ever fire and confound the signal-request count these tests care
// about. The instance is recorded on window.__lastPeerConnection -- a
// test-only hook, not anything added to production code (same pattern as
// tests/e2e/stream-recovery.spec.ts's window.__lastEventSource) -- so the
// "real death" test below can flip connectionState on the actual object this
// file's own gate reads, the same way an OS killing a backgrounded socket
// would.
async function installHealthyRung0FakePeerConnection(page: import("@playwright/test").Page): Promise<void> {
  await page.addInitScript(() => {
    class FakePeerConnection extends EventTarget {
      iceGatheringState = "complete";
      connectionState = "connected";
      localDescription: RTCSessionDescriptionInit | null = null;
      private statsTick = 0;
      constructor() {
        super();
        (window as unknown as { __lastPeerConnection?: FakePeerConnection }).__lastPeerConnection = this;
      }
      addTransceiver() {
        return {} as RTCRtpTransceiver;
      }
      async createOffer() {
        return { type: "offer", sdp: "v=0\r\n" } as RTCSessionDescriptionInit;
      }
      async setLocalDescription(description: RTCSessionDescriptionInit) {
        this.localDescription = description;
      }
      async setRemoteDescription() {
        queueMicrotask(() => {
          // Shaped like a real RTCTrackEvent: the session reads track and receiver.
          const track = document.createElement("canvas").captureStream().getVideoTracks()[0]!;
          const fakeEvent = new Event("track") as unknown as RTCTrackEvent;
          Object.defineProperty(fakeEvent, "streams", { value: [new MediaStream([track])] });
          Object.defineProperty(fakeEvent, "track", { value: track });
          Object.defineProperty(fakeEvent, "receiver", { value: {} });
          this.dispatchEvent(fakeEvent);
        });
      }
      async getStats() {
        this.statsTick += 1;
        const report = new Map<string, unknown>();
        // Growing, lossless counters on every call: healthy from the first
        // sample onward, so this connection never trips the first-frame
        // watchdog or rung-selection's stalled/escalate checks -- both of
        // which would otherwise add extra signal requests these tests are
        // not about and make the session-id/count assertions unreliable.
        report.set("inbound-rtp-video", {
          type: "inbound-rtp",
          kind: "video",
          bytesReceived: this.statsTick * 10_000,
          framesDecoded: this.statsTick * 30,
          packetsReceived: this.statsTick * 100,
          packetsLost: 0,
          framesDropped: 0,
        });
        return report as unknown as RTCStatsReport;
      }
      getReceivers() {
        return [] as RTCRtpReceiver[];
      }
      close() {}
    }
    window.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection;
  });
}

test.describe("lock-screen resume (#9)", () => {
  test("a sub-second hidden->visible blip (app switch, notification shade) does not reconnect -- the session was never actually touched", async ({ page }) => {
    test.setTimeout(30_000);
    await installHealthyRung0FakePeerConnection(page);

    await page.route(
      (url) => url.pathname === "/api/v1/camera/access",
      (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
    );

    const signalSessionIds: (string | null)[] = [];
    await page.route(
      (url) => url.pathname === "/api/v1/camera/signal",
      (route) => {
        signalSessionIds.push(route.request().headers()["x-camera-session-id"] ?? null);
        route.fulfill({ status: 201, contentType: "application/sdp", body: "v=0\r\n" });
      },
    );

    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
    await expect(page.getByText(/正在准备直播…|正在连接直播…/)).toHaveCount(0, { timeout: 10_000 });
    expect(signalSessionIds.length, `expected exactly one signal request before the blip, saw ${JSON.stringify(signalSessionIds)}`).toBe(1);

    // hidden immediately followed by visible, with no elapsed time and no
    // change to the (still "connected") FakePeerConnection -- exactly a
    // quick app-switch or notification-shade pull. The deferred teardown
    // this file schedules on `hidden` has not had anywhere near
    // HIDDEN_TEARDOWN_GRACE_MS to fire, and the connection never reported
    // itself as anything but "connected".
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    // No overlay, ever -- the video was never interrupted, so there is
    // nothing for the elderly-facing layer to say.
    await page.waitForTimeout(1_500);
    await expect(page.getByText(/正在准备直播…|正在连接直播…/)).toHaveCount(0);
    expect(signalSessionIds.length, `a blip must not trigger a second signal request, saw ${JSON.stringify(signalSessionIds)}`).toBe(1);
  });

  test("a real lock-screen death (OS kills the PeerConnection) resumes playback automatically, reusing the same ICE session id, rather than leaving a dead video with no overlay", async ({ page }) => {
    test.setTimeout(30_000);
    await installHealthyRung0FakePeerConnection(page);

    await page.route(
      (url) => url.pathname === "/api/v1/camera/access",
      (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
    );

    const signalSessionIds: (string | null)[] = [];
    await page.route(
      (url) => url.pathname === "/api/v1/camera/signal",
      async (route) => {
        signalSessionIds.push(route.request().headers()["x-camera-session-id"] ?? null);
        // The FIRST connection is left instant (nothing to race there). The
        // RESUME (2nd+ call) gets a small artificial delay: every step
        // between this file's `visible` handler and reaching "playing" is
        // stubbed/local, so without this the whole probing->connecting->
        // playing cycle can complete in well under a millisecond, and the
        // "overlay becomes visible" assertion below would be racing
        // Playwright's own poll interval against a transition that is
        // sometimes already over before the first poll -- an intermittent
        // false negative in THIS TEST, not evidence of anything wrong in the
        // component (confirmed via repeated runs and inspecting the failure
        // snapshot: the assertion lost the race exactly when the resumed
        // session had already reached "playing"). A real WHEP negotiation
        // over a real network always takes measurable time, so this delay is
        // restoring realism, not padding a flaky test.
        if (signalSessionIds.length > 1) await new Promise((resolve) => setTimeout(resolve, 400));
        route.fulfill({ status: 201, contentType: "application/sdp", body: "v=0\r\n" });
      },
    );

    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");

    // Reach "playing" (the overlay text disappears) before locking, so the
    // hidden->visible cycle below is exercised against a real live session,
    // not one still mid-negotiation.
    await expect(page.getByText(/正在准备直播…|正在连接直播…/)).toHaveCount(0, { timeout: 10_000 });
    expect(signalSessionIds.length, `expected exactly one signal request before locking, saw ${JSON.stringify(signalSessionIds)}`).toBe(1);

    // Lock: visibilitychange -> hidden.
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    // While hidden, the OS kills the backgrounded socket -- exactly what
    // PLAN_REF.MD §3.1 and the team-lead review describe, and faster than
    // this file's own HIDDEN_TEARDOWN_GRACE_MS (8s) would ever notice on its
    // own. Flipping connectionState on the real object the component is
    // holding (via window.__lastPeerConnection) is what lets `visible`'s own
    // gate read a genuinely dead connection, the same live property read
    // camera-live-preview.tsx performs, rather than waiting out the full
    // grace window just to prove the same branch.
    await page.evaluate(() => {
      const pc = (window as unknown as { __lastPeerConnection?: { connectionState: string } }).__lastPeerConnection;
      if (!pc) throw new Error("no RTCPeerConnection was ever constructed");
      pc.connectionState = "disconnected";
    });

    // Unlock: visibilitychange -> visible. This is the exact moment the
    // unfixed component did nothing at all.
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    // Recovery must be automatic and visible immediately as a plain-language
    // overlay -- not a silently dead video, and not a manual "点击重新连接"
    // button as the default path (PLAN_REF.MD §3.3).
    await expect(page.getByText(/正在准备直播…|正在连接直播…/)).toBeVisible({ timeout: 2_000 });

    // ...and the resumed connection reaches playing again on its own.
    await expect(page.getByText(/正在准备直播…|正在连接直播…/)).toHaveCount(0, { timeout: 10_000 });

    expect(signalSessionIds.length, `expected exactly one more signal request after resume (no overlap/double-connect), saw ${JSON.stringify(signalSessionIds)}`).toBe(2);
    expect(
      signalSessionIds[1],
      "the resumed connection must reuse the SAME ICE session id as before the lock -- a fresh one would make the server's COTURN downgrade evidence (§10②) never accumulate across lock/unlock cycles",
    ).toBe(signalSessionIds[0]);
  });
});

// PLAN_NEXT.md 第一步 6 (2026-09-26): the two WebRTC settings a viewer is given
// -- which path to use, and a way out of the failure overlay. The server-side
// meaning of the two headers (manual direct never downgrades; manual relay
// goes straight to COTURN) is proved against a real upstream in
// tests/integration/camera-signal-ice.test.ts; what is pinned here is that the
// browser actually sends them, persists the pick, and starts a NEW session.
test.describe("connection route and manual reconnect", () => {
  type SignalCall = { direct: string | null; relay: string | null; session: string | null };

  async function stubAllowedAndFailingSignal(page: import("@playwright/test").Page, calls: SignalCall[]): Promise<void> {
    await page.route(
      (url) => url.pathname === "/api/v1/camera/access",
      (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
    );
    await page.route(
      (url) => url.pathname === "/api/v1/camera/signal",
      (route) => {
        const headers = route.request().headers();
        calls.push({ direct: headers["x-camera-manual-direct"] ?? null, relay: headers["x-camera-manual-relay"] ?? null, session: headers["x-camera-session-id"] ?? null });
        return route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "route-test" } }),
        });
      },
    );
  }

  async function openCamera(page: import("@playwright/test").Page): Promise<void> {
    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
  }

  test("defaults to 自动 and sends neither manual header", async ({ page }) => {
    const calls: SignalCall[] = [];
    await stubAllowedAndFailingSignal(page, calls);
    await openCamera(page);

    await openLiveSettings(page);
    await expect(page.getByRole("radiogroup", { name: "连接线路" })).toBeVisible();
    await expect(page.getByTestId("camera-route-auto")).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => calls.length).toBeGreaterThan(0);
    expect(calls[0]).toMatchObject({ direct: null, relay: null });
  });

  test("picking 只走中转 re-signals with the relay header under a new session id, and survives a reload", async ({ page }) => {
    const calls: SignalCall[] = [];
    await stubAllowedAndFailingSignal(page, calls);
    await openCamera(page);
    await expect.poll(() => calls.length).toBeGreaterThan(0);
    const firstSession = calls.at(-1)?.session;

    const before = calls.length;
    await openLiveSettings(page);
    await page.getByTestId("camera-route-relay").click();
    // A pick closes the menu; reopened to read the selection back.
    await openLiveSettings(page);
    await expect(page.getByTestId("camera-route-relay")).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => calls.length).toBeGreaterThan(before);
    const relayCall = calls.at(-1)!;
    expect(relayCall.relay).toBe("1");
    expect(relayCall.direct).toBeNull();
    expect(relayCall.session, "a route change must start a fresh ICE session, not carry the old one's downgrade history").not.toBe(firstSession);

    await page.reload();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
    await openLiveSettings(page);
    await expect(page.getByTestId("camera-route-relay")).toHaveAttribute("aria-checked", "true");
  });

  test("picking 只走直连 sends the direct header", async ({ page }) => {
    const calls: SignalCall[] = [];
    await stubAllowedAndFailingSignal(page, calls);
    await openCamera(page);
    await expect.poll(() => calls.length).toBeGreaterThan(0);

    const before = calls.length;
    await openLiveSettings(page);
    await page.getByTestId("camera-route-direct").click();
    await expect.poll(() => calls.length).toBeGreaterThan(before);
    expect(calls.at(-1)).toMatchObject({ direct: "1", relay: null });
  });

  test("the failure overlay offers 重新连接, which signals again under a new session id", async ({ page }) => {
    const calls: SignalCall[] = [];
    await stubAllowedAndFailingSignal(page, calls);
    await openCamera(page);

    const reconnect = page.getByTestId("camera-live-reconnect");
    await expect(reconnect).toBeVisible({ timeout: 15_000 });
    const before = calls.length;
    const lastSession = calls.at(-1)?.session;

    await reconnect.click();
    await expect.poll(() => calls.length).toBeGreaterThan(before);
    expect(calls.at(-1)?.session).not.toBe(lastSession);
  });
});
