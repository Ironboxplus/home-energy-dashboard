import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { legacyBrowserScript } from "@/domain/legacy-browser";

describe("the frozen APK browser bootstrap", () => {
  it("restores overview indexing before React on a WebView without Array.at", () => {
    const result = runInNewContext(`
      delete Array.prototype.at; delete Object.hasOwn;
      ${legacyBrowserScript}
      var days=["oldest","latest"];
      [days.at(-1),days.at(0),days.at(-3),days.at(1.9),
       Array.prototype.at.call({0:"first",length:1},-1),
       Object.hasOwn(Object.create({inherited:true}),"inherited"),
       Object.keys([]).indexOf("at")];
    `);
    expect(Array.from(result)).toEqual(["latest", "oldest", undefined, "latest", "first", false, -1]);
  });

  it("preserves native implementations on current browsers", () => {
    expect(runInNewContext(`var at=Array.prototype.at,own=Object.hasOwn; ${legacyBrowserScript}
      at===Array.prototype.at && own===Object.hasOwn;`)).toBe(true);
  });
});
