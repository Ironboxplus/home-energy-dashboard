import { describe, expect, it } from "vitest";
import { trickplayBackground, trickplayTileAt, type TrickplayManifest } from "@/domain/opera/trickplay";

// 10×10 sheets, a thumbnail every 10s, 250 thumbnails: sheets 0 and 1 full,
// sheet 2 holds the last 50 (5 rows).
const manifest: TrickplayManifest = { width: 320, height: 180, tileWidth: 10, tileHeight: 10, thumbnailCount: 250, interval: 10_000 };

describe("trickplayTileAt", () => {
  it("finds the thumbnail for a moment, row by row", () => {
    expect(trickplayTileAt(manifest, 125)).toEqual({ sheet: 0, column: 2, row: 1, sheetColumns: 10, sheetRows: 10 });
  });

  it("moves to the next sheet after a full one", () => {
    expect(trickplayTileAt(manifest, 1000)).toMatchObject({ sheet: 1, column: 0, row: 0 });
  });

  it("knows the last sheet is shorter", () => {
    expect(trickplayTileAt(manifest, 2400)).toMatchObject({ sheet: 2, row: 4, sheetRows: 5 });
  });

  it("clamps past the end and before the start", () => {
    expect(trickplayTileAt(manifest, 99_999)).toMatchObject({ sheet: 2, column: 9, row: 4 });
    expect(trickplayTileAt(manifest, -5)).toMatchObject({ sheet: 0, column: 0, row: 0 });
  });

  it("refuses a manifest that cannot be read", () => {
    expect(trickplayTileAt({ ...manifest, interval: 0 }, 10)).toBeNull();
  });
});

describe("trickplayBackground", () => {
  it("places the crop at the tile's corner", () => {
    expect(trickplayBackground({ sheet: 0, column: 9, row: 4, sheetColumns: 10, sheetRows: 5 })).toEqual({ backgroundSize: "1000% 500%", backgroundPosition: "100% 100%" });
  });
});
