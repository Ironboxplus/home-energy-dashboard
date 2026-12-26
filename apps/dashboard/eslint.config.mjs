import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    // `.runtime/**` is the gitignored scratch directory — throwaway SQLite
    // files for e2e runs and one-off diagnostic probes. It was already
    // invisible to Git but not to ESLint, so dropping a scratch probe there
    // broke `pnpm lint` on unrelated work: a gate failing for a reason that has
    // nothing to do with the change is a gate people learn to ignore.
    ignores: [
      ".next/**",
      ".runtime/**",
      "coverage/**",
      "node_modules/**",
      "public/sw.js",
      // Vendored Emscripten output of three's Draco decoder, served as-is to /campus 3D.
      "public/campus/draco/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    // Harness scripts run under plain `node` (and, inside page.evaluate
    // callbacks, in the browser); a .cjs file is CommonJS by definition.
    files: ["scripts/**/*.{cjs,mjs}"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    files: ["scripts/**/*.cjs"],
    languageOptions: { sourceType: "commonjs" },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    files: ["src/components/**/*.{ts,tsx}", "src/features/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ group: ["@/server/*"], message: "Client-facing display layers must not import server modules." }] }],
    },
  },
);
