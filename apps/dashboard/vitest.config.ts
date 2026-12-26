import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    conditions: ["react-server"],
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      "server-only": fileURLToPath(new URL("./tests/support/server-only.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.{test,spec}.ts"],
    exclude: ["tests/e2e/**"],
    // Live HA tests share one rate-limited household endpoint. Serial files
    // avoid turning coverage instrumentation into an artificial upstream DoS;
    // service-level single-flight concurrency remains exercised in its test.
    fileParallelism: false,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "html"],
      reportsDirectory: "coverage",
      include: [
        "src/domain/**/*.ts",
        "src/contracts/**/*.ts",
        "src/server/auth/**/*.ts",
        "src/server/config/**/*.ts",
        "src/server/db/**/*.ts",
        "src/server/env.ts",
        "src/server/home-assistant/**/*.ts",
        "src/server/health/**/*.ts",
        "src/server/http/**/*.ts",
        "src/server/events/**/*.ts",
        "src/server/ingestion/**/*.ts",
        "src/server/observability/**/*.ts",
        "src/server/runtime/**/*.ts",
        "src/server/services/**/*.ts",
      ],
      thresholds: {
        lines: 90,
        statements: 90,
        functions: 90,
        branches: 85
      }
    }
  }
});
