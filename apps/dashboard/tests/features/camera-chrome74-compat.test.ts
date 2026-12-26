// 荣耀 9X runs Chrome 74. The camera/media code must not call runtime APIs it
// lacks (PLAN-2026-12-26 §1). legacy-browser.ts polyfills a couple of them for
// the APK shell, but a plain Chrome 74 tab gets no such shim -- so the source
// itself has to stay clean.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const ROOTS = ["features/camera", "features/media", "domain/camera", "domain/opera"].map((root) => join(SRC, root));

const FORBIDDEN: ReadonlyArray<{ readonly name: string; readonly pattern: RegExp }> = [
  { name: "Array.prototype.at / String.prototype.at (Chrome 92)", pattern: /\.at\(\s*-?\d/ },
  { name: "AbortSignal.timeout (Chrome 103)", pattern: /AbortSignal\.timeout\b/ },
  { name: "AbortSignal.any (Chrome 116)", pattern: /AbortSignal\.any\b/ },
  { name: "Object.hasOwn (Chrome 93)", pattern: /Object\.hasOwn\b/ },
  { name: "String.prototype.replaceAll (Chrome 85)", pattern: /\.replaceAll\(/ },
  { name: "structuredClone (Chrome 98)", pattern: /\bstructuredClone\(/ },
  { name: "dvh units (Chrome 108)", pattern: /\d+dvh\b|\bh-dvh\b|min-h-dvh|max-h-dvh/ },
  { name: "oklab/oklch colours (Chrome 111)", pattern: /\boklab\(|\boklch\(/ },
];

// Blank out // line comments and /* ... */ (incl. JSDoc) block comments, keeping newlines so line numbers
// still line up. String literals are skipped so "http://" or "*/*" inside quotes is left alone. Comments
// may legitimately name the APIs we forbid (e.g. explaining why AbortSignal.timeout() is avoided).
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") { out += source[i] === "\r" ? "\r" : " "; i++; }
    } else if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" || source[i] === "\r" ? source[i] : " ";
        i++;
      }
      if (i < source.length) { out += "  "; i += 2; }
    } else if (ch === "\"" || ch === "'" || ch === "`") {
      out += ch;
      i++;
      while (i < source.length && source[i] !== ch && !(ch !== "`" && source[i] === "\n")) {
        if (source[i] === "\\" && i + 1 < source.length) { out += source[i] + source[i + 1]; i += 2; continue; }
        out += source[i];
        i++;
      }
      if (i < source.length && source[i] === ch) { out += ch; i++; }
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function codeLines(file: string): Array<{ readonly code: string; readonly line: string }> {
  const raw = readFileSync(file, "utf8").split(/\r?\n/);
  return stripComments(readFileSync(file, "utf8")).split(/\r?\n/).map((code, index) => ({ code, line: raw[index] ?? "" }));
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("camera/media sources stay Chrome 74 safe (H5)", () => {
  const files = ROOTS.flatMap(sourceFiles);

  it("scans a real set of files", () => {
    expect(files.length).toBeGreaterThan(40);
  });

  for (const { name, pattern } of FORBIDDEN) {
    it(`uses no ${name}`, () => {
      const hits = files.flatMap((file) => codeLines(file).flatMap(({ code, line }, index) => {
        return pattern.test(code) ? [`${relative(SRC, file)}:${index + 1}: ${line.trim()}`] : [];
      }));
      expect(hits).toEqual([]);
    });
  }

  it("never reads RTCPeerConnection.connectionState without the ICE fallback (Chrome 76+)", () => {
    // Allowed: a diagnostic that prints both states side by side, and a read whose own expression falls back
    // to iceConnectionState when connectionState is undefined -- domain/camera/peer-connection-state.ts's
    // peerConnectionState(), the one wrapper everything else is meant to go through.
    const withIceFallback = (code: string) => /iceConnectionState=\$\{/.test(code) || /\bpc\.connectionState\s*\?\?.*\biceConnectionState\b/.test(code);
    const hits = files.flatMap((file) => codeLines(file).flatMap(({ code, line }, index) => {
      return /\bpc\.connectionState\b/.test(code) && !withIceFallback(code) ? [`${relative(SRC, file)}:${index + 1}: ${line.trim()}`] : [];
    }));
    expect(hits).toEqual([]);
  });
});
