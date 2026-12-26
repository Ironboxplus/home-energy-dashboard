import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

// User item, verbatim: "另外你这cam的UI有半点shadcn的影子吗" -- asked while
// looking at a timeline whose every row was a hand-rolled `<button>` carrying
// its own copy of the hover, focus-ring and radius classes, in an app that
// ships a shared Button primitive precisely so those live in one place.
//
// Rebuilding the rows on @/components/ui/button fixed that once. This test is
// what keeps it fixed: the next control someone adds to the camera feature
// only needs one `<button className="...">` to start the drift again, and a
// second copy of the focus ring is invisible in review until the day the two
// disagree.
//
// Scope is the camera feature only. This is not a codebase-wide rule -- the
// energy calendar and the opera lab have their own raw buttons for their own
// reasons, and quietly widening the rule to them under cover of a camera fix
// is not this test's business.
//
// Comments are stripped before matching, so a comment may discuss `<button>`
// (camera-timeline.tsx's own explanation of why it uses the primitive does
// exactly that, as does camera-quality-selector.tsx's).

const CAMERA_ROOT = "src/features/camera";
const SCAN_EXTENSIONS = new Set([".ts", ".tsx"]);

// One real exception, named rather than excused by a broader rule: the
// controls floating ON TOP OF the video (sound, fullscreen, refresh, close),
// painted in black/45 and white instead of the theme's surface and
// foreground. Every Button variant would be the wrong colour there, and
// overriding all of them would leave a "Button" that shares nothing with one.
//
// They used to be copied into camera-live-preview.tsx and
// camera-playback-player.tsx, an accepted duplication with a note to collapse
// it. The user asked for exactly that (2026-10-07: "回放和直播的播放器重复开
// 发…怎么是两套呢"), so both now draw them from one shared file -- the single
// named exception the old note said this would become.
const ALLOWED_RAW_BUTTON_FILES = new Set([
  "src/features/camera/components/camera-picture-chrome.tsx",
]);

function collectFiles(root: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) {
      files.push(...collectFiles(path));
      continue;
    }
    if (SCAN_EXTENSIONS.has(extname(name))) files.push(path);
  }
  return files;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

describe("the camera feature builds its controls from the shared UI primitives", () => {
  const files = collectFiles(CAMERA_ROOT).map((path) => relative(".", path).replaceAll("\\", "/"));

  it("scans a non-trivial number of files, so a broken glob cannot pass silently", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it("has no hand-rolled <button> outside the one named exception", () => {
    const offenders = files.filter(
      (file) => !ALLOWED_RAW_BUTTON_FILES.has(file) && /<button[\s>]/.test(stripComments(readFileSync(file, "utf8"))),
    );
    expect(offenders).toEqual([]);
  });

  it("still has the exception it claims to have, so the allowlist cannot rot unnoticed", () => {
    // If the fullscreen toggle is ever migrated to the Button primitive, this
    // fails and the allowlist entry above gets deleted with it -- rather than
    // sitting there forever granting an exemption nobody needs.
    for (const file of ALLOWED_RAW_BUTTON_FILES) {
      expect(/<button[\s>]/.test(stripComments(readFileSync(file, "utf8")))).toBe(true);
    }
  });

  // The row list (and the stagger reveal it used) was replaced on 2026-09-26
  // by one day at a time with a focus card per visit; its controls -- open,
  // ‹ ›, the day switch -- are what must stay on the shared primitive.
  it("builds the timeline's controls from the shared Button", () => {
    const source = readFileSync("src/features/camera/components/camera-timeline.tsx", "utf8");
    expect(source).toContain('from "@/components/ui/button"');
  });
});
