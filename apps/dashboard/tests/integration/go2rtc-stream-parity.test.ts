import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QUALITY_TO_STREAM } from "@/domain/camera/go2rtc-quality-streams";

/**
 * PLAN_GO2RTC.md §9: on 2026-09-09, the signal route's quality picker
 * defaulted to `cam158_720`, while `.11`'s real, deployed go2rtc.yaml still
 * ran the OLD single-stream layout with no such name -- confirmed by hand,
 * hitting the real API: `cam158` -> 200, `cam158_480`/`cam158_720`/
 * `cam158_1080` -> 404. Production was fine that day only by an accident of
 * build/ship timing (the container image predated the feature by 2.5
 * hours); deploying the new dashboard first, in a world where that accident
 * hadn't happened, would 404 the default tier for every viewer.
 *
 * task #15 already fixed this exact SHAPE of bug once, for
 * server/env.ts vs. compose.yaml/.env.production.example: a check that
 * regexes its own expectation set out of the file it's checking is
 * structurally unable to notice an omission, because the thing it needs to
 * notice the absence of is the same thing it reads to know what to look
 * for. This is the same fix on a third edge: not "code vs. a deploy file"
 * this time, but "code vs. another machine's runtime config" --
 * go2rtc.yaml.example is only ever an EXAMPLE, and nothing before this
 * asserted the real `.11` machine matches it, or even that the example
 * itself still lists the four names the dashboard's quality picker can ask
 * for.
 *
 * This file closes the half of that gap a CI test even *can* close: it
 * cannot reach `.11` (that's apps/dashboard/scripts/preflight-go2rtc-streams.ts's
 * job, run against the live host at deploy time -- see PLAN_GO2RTC.md §9's
 * mandated deploy order), but it CAN assert that
 * domain/camera/go2rtc-quality-streams.ts's QUALITY_TO_STREAM -- the real map
 * the signal route imports, not a hand-copied guess at its contents -- and
 * deploy/camera-go2rtc/go2rtc.yaml.example's `streams:` block name the same
 * four go2rtc stream names. If someone renames a stream in the example file
 * without updating the map (or vice versa), this fails at PR time instead of
 * waiting for a human to notice a 404 in production.
 */

const dashboardRoot = resolve(process.cwd());
const go2rtcYamlExamplePath = resolve(dashboardRoot, "../../deploy/camera-go2rtc/go2rtc.yaml.example");

/**
 * The committed example file, line endings normalised to LF.
 *
 * Normalised at the READ site rather than inside one matcher: this repository
 * has no `.gitattributes` and the operator's Git runs `core.autocrlf=true`
 * (deploy/dashboard/RELEASE.md documents both, and why), so every checked-out
 * text file on Windows carries CRLF in the working tree. That makes a plain
 * `git checkout <branch>` enough to break every `\n`-anchored matcher in this
 * file -- which is exactly what happened on 2026-09-11: the example file's
 * content had not changed at all (`git status` clean, because Git normalises
 * on comparison), yet all five tests here went red right after a branch
 * switch. Normalising only the block marker was not enough either: the two
 * mutation checks below then failed silently instead, because their
 * `line !== "  cam158_720:"` filter never matches `"  cam158_720:\r"`, so
 * they deleted nothing and asserted against an unmutated file.
 *
 * A parity check that a branch switch can break is not checking parity, it is
 * checking line endings.
 */
function readGo2rtcYamlExample(): string {
  return readFileSync(go2rtcYamlExamplePath, "utf8").replace(/\r\n/g, "\n");
}

/**
 * Every stream name declared directly under the top-level `streams:` key --
 * i.e. lines indented exactly two spaces, ending the line right after the
 * name (`  cam158:`), the same shape compose-private-file-completeness.test.ts
 * and deploy-env-surface-completeness.test.ts already use to read a real
 * deploy file as plain text rather than pulling in a YAML parser this repo
 * otherwise has no use for.
 *
 * This deliberately does NOT match a commented-out entry (`  #cam158_nvenc:`
 * -- two spaces then `#`, not two spaces then a letter): PLAN_GO2RTC.md §9.3
 * step 3 is explicit that cam158_nvenc is a THIRD, later deploy step gated on
 * CAMERA_SIGNAL_RUNG1_URL being configured, not something this parity check
 * should demand exists yet. It also does not match a producer line inside a
 * stream's own list (`    - onvif://...`, four-space indent) or any of the
 * many two-space-indented comment lines this file also has (every one of
 * those starts with `#` right after the indent).
 */
function namesInGo2rtcStreamsBlock(yamlText: string): Set<string> {
  const marker = "\nstreams:\n";
  const start = yamlText.indexOf(marker);
  if (start === -1) throw new Error("go2rtc.yaml.example's `streams:` block marker was not found -- extraction needs updating");
  const afterStreams = yamlText.slice(start + marker.length);
  // Stop at the next top-level (column-0) key, if this file ever gains one
  // after `streams:` -- today `streams:` is the last top-level key, so this
  // is future-proofing rather than something the current file exercises.
  const nextTopLevel = afterStreams.match(/\n[A-Za-z]/);
  const block = nextTopLevel ? afterStreams.slice(0, nextTopLevel.index! + 1) : afterStreams;
  const names = new Set<string>();
  for (const match of block.matchAll(/^ {2}([a-z][a-z0-9_]*):\s*$/gm)) names.add(match[1]!);
  return names;
}

/** The values QUALITY_TO_STREAM actually maps to -- what the dashboard can ask go2rtc for on rung 0. */
function requiredStreamNames(): string[] {
  return Object.values(QUALITY_TO_STREAM).filter((name): name is string => typeof name === "string");
}

describe("domain/camera/go2rtc-quality-streams.ts's QUALITY_TO_STREAM matches go2rtc.yaml.example", () => {
  it("has at least one required stream name -- an empty map here would make every assertion below pass vacuously", () => {
    // Guards against the map itself regressing to `{}` (a bad merge, an
    // accidental clear) silently turning this whole file into a no-op. Not
    // pinned to the current count of four: that number belongs to
    // PLAN_CAMERA_QUALITY.md's own tier list, not to this parity check.
    expect(requiredStreamNames().length).toBeGreaterThan(0);
  });

  it("every QUALITY_TO_STREAM value is a real stream name in go2rtc.yaml.example's streams: block", () => {
    const yamlNames = namesInGo2rtcStreamsBlock(readGo2rtcYamlExample());
    const missing = requiredStreamNames().filter((name) => !yamlNames.has(name));
    expect(missing, `QUALITY_TO_STREAM names a go2rtc stream go2rtc.yaml.example does not declare: ${missing.join(", ")}`).toEqual([]);
  });

  describe("mutation checks -- a guard that has never been shown to reject something is not yet a guard", () => {
    const realYamlText = readGo2rtcYamlExample();

    it("fails and names cam158_720 when its line is deleted from go2rtc.yaml.example", () => {
      const mutated = realYamlText
        .split("\n")
        .filter((line) => line !== "  cam158_720:")
        .join("\n");
      const yamlNames = namesInGo2rtcStreamsBlock(mutated);
      const missing = requiredStreamNames().filter((name) => !yamlNames.has(name));
      expect(missing).toContain("cam158_720");
    });

    it("reproduces the exact PLAN_GO2RTC.md §9 finding: deleting all three quality-tier stream lines is caught", () => {
      const mutated = realYamlText
        .split("\n")
        .filter((line) => !["  cam158_1080:", "  cam158_720:", "  cam158_480:"].includes(line))
        .join("\n");
      const yamlNames = namesInGo2rtcStreamsBlock(mutated);
      const missing = requiredStreamNames().filter((name) => !yamlNames.has(name));
      expect(missing).toEqual(expect.arrayContaining(["cam158_1080", "cam158_720", "cam158_480"]));
      // cam158 (passthrough) is untouched by this mutation and must stay found.
      expect(missing).not.toContain("cam158");
    });

    it("does not match the commented-out cam158_nvenc entry -- it is not required until rung 1 ships (PLAN_GO2RTC.md §9.3 step 3)", () => {
      const yamlNames = namesInGo2rtcStreamsBlock(realYamlText);
      expect(yamlNames.has("cam158_nvenc")).toBe(false);
    });

    it("passes against the real, committed file with no mutation", () => {
      const yamlNames = namesInGo2rtcStreamsBlock(realYamlText);
      const missing = requiredStreamNames().filter((name) => !yamlNames.has(name));
      expect(missing).toEqual([]);
    });
  });
});
