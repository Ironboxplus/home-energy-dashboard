# TDD evidence — Home Energy Dashboard beta

All commands below ran from `apps/dashboard` on 2026-08-31. Live commands received the approved credential only through a parent-process `HA_TOKEN_FILE`; this document intentionally contains neither the token nor its path. `tests/fixtures/ha-live-capture.json` is an authenticated Home Assistant REST capture. It records its capture time and SHA-256 provenance, but uses deterministic `sensor.redacted_*` aliases for every entity ID.

## Red → green → refactor evidence

| Cycle | Actual RED command/result | Minimal implementation/refactor | Actual GREEN command/result |
| --- | --- | --- | --- |
| HA compressed history | `HA_TOKEN_FILE=<approved file> pnpm exec vitest run tests/live/solar-history-live.test.ts --reporter=verbose` → exit `1`; HA returned the real compact history shape (only first record had entity/attributes), which failed the original full-record Zod schema. | `HomeAssistantClient.getHistory` now reconstructs compact records from the preceding full record. The solar adapter then exposed real `unknown` history states; it now ignores non-numeric cumulative samples rather than storing zero energy. | Same live command → exit `0`, `1 passed`; a real 24-hour native-energy history produces non-negative integer-Wh Shanghai daily rows. |
| Configured freshness TTL | `pnpm typecheck` → exit `2`; the new snapshot test passed caller TTLs and TypeScript reported “Expected 2-3 arguments, but got 4.” | Removed hidden grid/Xiaomi TTL constants from the snapshot service. `readCachedDashboardSnapshot` now passes parsed `GRID_TTL_SECONDS`/`XIAOMI_TTL_SECONDS` as milliseconds. | `pnpm typecheck` → exit `0`; `tests/integration/dashboard-snapshot.test.ts` → exit `0`, `2 passed`, including fresh-vs-expired values against the same real disk cache. |
| SQLite backup CLI | `DASHBOARD_DB_PATH=.data/e2e-browser.db pnpm db:backup -- .data/e2e-browser.backup.db` → exit `1`; tsx CJS rejected top-level `await`. | Wrapped the backup and restore entry points in explicit async `main()` functions; backup also loads the normal local runtime config before Zod validation. | Same backup command → exit `0`; `pnpm db:restore-smoke -- .data/e2e-browser.backup.db` → exit `0`: `1` migration and `60` daily rows after a real SQLite Backup API copy. |
| PWA obsolete cache cleanup | `PLAYWRIGHT_BASE_URL=http://127.0.0.1:3100 pnpm exec playwright test --project=chromium-desktop` → exit `1`; real Cache Storage still contained `home-energy-static-v1` alongside v2. | Added `skipWaiting`, version-prefix cleanup on install/activate, and a fetch `waitUntil` maintenance cleanup. The browser test uses an actual legacy Cache Storage entry, a real service-worker update, then verifies cache contents. | Same desktop command → exit `0`, `1 passed`; old v1 is absent, only v2 remains, and neither `/` nor `/api/v1/dashboard` is cached. |
| Collection receipt freshness | A real cache with old HA `last_updated` but a new authenticated `collected_at` returned `stale`; unchanged cumulative sensors were falsely labelled expired. | Freshness TTL now uses `collected_at`; source timestamps remain display metadata. ETag omits the receipt timestamp but retains the resulting status. | Snapshot integration tests pass; deployed Vivo UI reports both `国家电网：数据正常` and `小米 Home：数据正常` after a real refresh. |
| Public APK and production DAL | `/apk` initially returned 404; a first signed TWA artifact later crashed because its Manifest launcher was absent from DEX, and the accepted TWA still depended on a browser provider on another device. | The download route fails closed without a file and hashes the real bytes for ETag. Final Android runtime is an internal WebView; public DAL contains only the frozen production certificate. | Public HTTP 200/304, MIME/attachment/length/ETag, public-download SHA-256/signature/package/DEX, Vivo install/upgrade/runtime, and production-only DAL all passed. |
| HA transport retry | Two complete real test runs reached 26/27 because one authenticated HA request exceeded the production 8-second timeout. | Added one retry only for transport errors; HTTP/schema failures are not retried. Cached data remains authoritative during failure. | Targeted 5/5 real failure/refresh tests and the final serialized 14-file/27-test suite pass. |

The original foundational cycles also ran as genuine RED → GREEN work: missing adapter/repository/session modules first produced `ERR_MODULE_NOT_FOUND`, then the corresponding real fixture, SQLite WAL, migration, upsert/reconnect/Backup API and token-hash/replay/rotation/revocation tests passed. No mock transport, mock database, MSW, fake timer, or in-memory database was introduced.

## Final execution record

| Command | Exit/result |
| --- | --- |
| `HA_TOKEN_FILE=<approved file> pnpm typecheck` | exit `0`; strict TypeScript 5.9.3. TS 7.0.2 was rejected earlier by the installed ESLint TypeScript ecosystem (`typescript-eslint@8.47.0` peer range `<6`). |
| `HA_TOKEN_FILE=<approved file> pnpm lint` | exit `0`; import-boundary lint remains active. |
| `HA_TOKEN_FILE=<approved file> pnpm exec vitest run --maxWorkers=1` | exit `0`; `14` files / `27` tests. This includes real HA REST states/history, actual HA 404 and refused-TCP failures, actual HA→temporary-WAL-DB refresh, true single-flight, real failed sync row, real SQLite/session/limit state, fixture privacy, real APK byte hashing, fail-closed missing artifact, and production-only DAL. Service-level concurrency remains tested with actual concurrent calls. |
| `HA_TOKEN_FILE=<approved file> pnpm test:coverage` | exit `0`; statements `97.84%`, branches `86.55%`, functions `98.09%`, lines `98.03%`. Configured global thresholds `90/85/90/90` pass. Core adapter/repository/service code remains included; no coverage exclusion was added. |
| `pnpm build` | exit `0`; Next 16.3.3 production build. Dashboard/API family routes are dynamic; build generated only static manifest/offline assets and did not request HA or open the runtime database. |
| `DASHBOARD_DB_PATH=.data/e2e-browser.db pnpm db:seed-capture` | exit `0`; seeded `60` real REST-captured state_grid days into a local SQLite file for production-browser validation. |
| `DASHBOARD_DB_PATH=.data/e2e-browser.db pnpm db:backup -- .data/e2e-browser.backup.db` + `pnpm db:restore-smoke -- .data/e2e-browser.backup.db` | both exit `0`; real Backup API copy and integrity/migration/data-row restore smoke. |
| production `pnpm start -- --port 3100`, then `PLAYWRIGHT_BASE_URL=http://127.0.0.1:3100 pnpm exec playwright test --project=chromium-desktop` | exit `0`; real production Next server, one-time pair, SSR, hydration, ECharts Canvas, API payload, ETag/304, true refresh followed by persistent 429 rate limit, service-worker cleanup, and cache policy. Test server stopped afterwards. |
| same production setup, `--project=chromium-android` | exit `0`; same black-box checks at Playwright Pixel 7 Chromium viewport. |

Two earlier coverage runs exited `1` because concurrently scheduled live files created real HA 5/8-second timeouts. They are retained as failure evidence, not converted to skips. The final serialized live/coverage command above is the successful, independently rerun result.

## Real data evidence chain (redacted)

The REST fixture provenance records an authenticated capture timestamp, sanitized source SHA-256, and aliases such as `sensor.redacted_grid_daily`; its privacy test reads the ignored real local map without printing it and proves no real entity ID occurs in the fixture.

```text
Authenticated HA REST state_grid daily_history, date 2026-08-29, 4.66 kWh
  -> state-grid adapter: 4,660 integer Wh
  -> energy_daily.value_wh: 4,660 in real WAL SQLite
  -> /api/v1/dashboard summary.grid_yesterday_kwh: "4.66"
  -> SSR/hydrated browser text and final ECharts data point: 4.66 度
```

The live refresh test separately verifies current real Xiaomi native energy as integer Wh and current power as integer W, and rejects mapping the captured real W entity as energy. It never treats instantaneous W as daily generation.

## Android production evidence

- Existing-only toolchain: Temurin `17.0.20+8`, Android SDK/build-tools `36.0.0`, cmdline-tools and platform-tools; no duplicate JDK/SDK was installed.
- Final artifact: `artifacts/android/home-energy-1.0.0-production.apk`, versionCode `1000000`, internal `com.rnarket.homeenergy.MainActivity`, SHA-256 `D44229010961AB6863F1C785F84B183F5BAB1493AE96A5D8CB6B9D52E4266E13`.
- `apksigner`, `aapt2` and `apkanalyzer` independently prove the frozen production certificate, package/version, Manifest launcher, exactly one DEX `MainActivity`, and zero Android Browser Helper classes.
- The production-signed `0.9.0` installed and upgraded in place to `1.0.0` on the Vivo. UIAutomator proved direct pairing-page/dashboard rendering, preserved WebView session, both real data-source normal states, no Brave Custom Tab, and no app crash. The installed system APK was pulled back and is byte-identical to the final artifact.
- Public `/apk` and production-only DAL are deployed; full Android evidence is retained in `apps/android/ANDROID_RELEASE_EVIDENCE.md`.

## Explicitly not claimed

1. The final internal-WebView APK was physically exercised on the connected Vivo only; the user's other phone must replace its rejected TWA build with the current `/apk` file for device-specific confirmation.
2. Direct local Windows standalone startup remains unpassed because of the earlier Node/pnpm symlink `EPERM`; the actual Linux Docker standalone image built, started healthy, served `/apk`, and remained at restart count 0.
3. HA is intentionally read-only: no service calls and no energy writes were issued. Real intermittent transport timeouts are retained as RED evidence and bounded by one transport-only retry; no live test is skipped.
