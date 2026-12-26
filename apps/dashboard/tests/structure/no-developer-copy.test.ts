import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";

// User item 6, verbatim: "你在UI里写这些东西干什么？你知道什么叫软件吗，你知道什么叫UI吗？"
// -- aimed at 正在标定，还需 7 天 / 拟合优度 R² / 斜率 / 截距 / 实测样本天数 sitting on
// an elderly-facing home screen. That copy was deleted by hand (see
// dashboard-overview.tsx and solar-forecast-detail-view.tsx). This test is
// the only thing that keeps it deleted -- without it, the next diagnostic
// someone bolts onto the forecast card only needs one careless label to put
// developer jargon back in front of the household.
//
// Scope: src/features/** and src/components/** only. domain/** and
// server/** keep the calibration vocabulary on purpose -- sample_count,
// calibrationTierFor, r2/slope/intercept are real names for a real ladder
// (see domain/solar-forecast.ts) and describing that ladder in English
// identifiers or comments is not the same defect as printing it in Chinese
// on the dashboard.
//
// Comments vs. displayed copy: 标定 is a legitimate word for explaining the
// calibration ladder in a comment (this file uses it above), but must not
// appear in JSX text or a string/template literal that a component can
// render. Rather than settle for the narrower "only the five unambiguous
// terms" fallback, this scan strips // and /* */ comments before matching --
// bodies of string/template literals and JSX text are left intact, since
// those are exactly the two places rendered copy can hide. That is enough
// to keep 标定 itself in the banned set alongside the five phrases the user
// quoted; nothing here is a full parser, so the one known blind spot is a
// literal containing a `/` that could be misread as starting a comment
// (e.g. inside a regex literal) -- moot for this codebase, since none of
// the banned Chinese substrings ever appear inside a regex literal.
//
// English identifiers (slope, r_squared, sampleCount, ...) can never match
// these patterns: the banned terms are Chinese substrings, and this
// codebase never names an identifier in Chinese, so there is no separate
// identifier-vs-copy case to special-case here.

const SCAN_ROOTS = ["src/features", "src/components"];
const SCAN_EXTENSIONS = new Set([".ts", ".tsx"]);

interface BannedTerm {
  label: string;
  pattern: RegExp;
}

const BANNED_TERMS: BannedTerm[] = [
  { label: "拟合优度", pattern: /拟合优度/ },
  { label: "斜率", pattern: /斜率/ },
  { label: "截距", pattern: /截距/ },
  { label: "实测样本天数", pattern: /实测样本天数/ },
  // The real copy always fills in a day count ("还需 7 天", "还需 23 天"), so
  // the banned pattern matches the template, not a literal "N".
  { label: "还需 N 天", pattern: /还需\s*\d+\s*天/ },
  { label: "标定", pattern: /标定/ },
];

// Strips // line comments and /* */ block comments while leaving string,
// template, and JSX text content untouched -- a small state machine rather
// than a real parser, sized to exactly the problem above: comments are the
// one place these words are allowed, and this project's comments never
// contain a raw, un-escaped closing quote that would need real string
// tokenizing to get right.
function stripComments(source: string): string {
  let result = "";
  let state: "normal" | "line" | "block" | "single" | "double" | "template" = "normal";
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    const next = source[i + 1];
    if (state === "normal") {
      if (c === "/" && next === "/") { state = "line"; i += 1; continue; }
      if (c === "/" && next === "*") { state = "block"; i += 1; continue; }
      if (c === "'") { state = "single"; result += c; continue; }
      if (c === '"') { state = "double"; result += c; continue; }
      if (c === "`") { state = "template"; result += c; continue; }
      result += c;
      continue;
    }
    if (state === "line") {
      if (c === "\n") { state = "normal"; result += c; }
      continue;
    }
    if (state === "block") {
      if (c === "\n") result += c; // keep line numbers meaningful in failures
      if (c === "*" && next === "/") { state = "normal"; i += 1; }
      continue;
    }
    // single / double / template: copy content, honor backslash escapes so
    // an escaped quote doesn't end the string early.
    result += c;
    if (c === "\\" && next !== undefined) { result += next; i += 1; continue; }
    const closer = state === "single" ? "'" : state === "double" ? '"' : "`";
    if (c === closer) state = "normal";
  }
  return result;
}

function listSourceFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const info = statSync(full);
      if (info.isDirectory()) { walk(full); continue; }
      if (SCAN_EXTENSIONS.has(extname(entry))) files.push(full);
    }
  };
  walk(root);
  return files;
}

describe("no developer-facing calibration copy in user-visible code", () => {
  it("finds none of the deleted developer-jargon strings outside a comment, anywhere under src/features or src/components", () => {
    const offenders: string[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of listSourceFiles(root)) {
        const codeOnly = stripComments(readFileSync(file, "utf8"));
        for (const term of BANNED_TERMS) {
          if (term.pattern.test(codeOnly)) offenders.push(`${file}: "${term.label}"`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  // Proves the scanner is actually looking at file content and not
  // vacuously passing over an empty root -- a rename of either directory
  // would otherwise make the test above pass for the wrong reason forever.
  it("actually scans a non-trivial number of files", () => {
    const total = SCAN_ROOTS.flatMap((root) => listSourceFiles(root)).length;
    expect(total).toBeGreaterThan(20);
  });

  // The calibration terms above are static. A failure message can also be built at run time out of
  // a status line and a response body, which no list of Chinese terms can see; the player now
  // refuses anything that is not plain Chinese (describePlaybackFailureAt), so a source that
  // interpolates a response into an Error message must route through isPlainChinese.
  it("never throws an Error whose message is built from a response status or body in the playback code", () => {
    const offenders: string[] = [];
    for (const file of listSourceFiles("src/features/camera/playback")) {
      const codeOnly = stripComments(readFileSync(file, "utf8"));
      if (/new Error\(`[^`]*\$\{(response|created|access)\.status\}/.test(codeOnly)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
