import { describe, expect, it } from "vitest";
import {
  categoryFromRelativePath,
  firstTrickplayResolution,
  relativePathWithoutExtension,
  relativeToLibraryRoot,
  trickplaySheetCount,
  trickplayTileRelativePath,
  type JellyfinTrickplay,
} from "@/server/opera/jellyfin-client";

describe("relativeToLibraryRoot", () => {
  it("strips the library root and normalizes backslashes to forward slashes", () => {
    expect(relativeToLibraryRoot("D:\\opera\\京剧\\xxx.mp4", "D:\\opera")).toBe("京剧/xxx.mp4");
  });

  it("is case-insensitive on the root prefix (Windows paths)", () => {
    expect(relativeToLibraryRoot("d:\\OPERA\\京剧\\xxx.mp4", "D:\\opera")).toBe("京剧/xxx.mp4");
  });

  it("refuses a path outside the configured root rather than guessing", () => {
    expect(relativeToLibraryRoot("D:\\elsewhere\\xxx.mp4", "D:\\opera")).toBeNull();
  });

  it("refuses the root itself (no relative path)", () => {
    expect(relativeToLibraryRoot("D:\\opera", "D:\\opera")).toBeNull();
  });

  it("refuses a sibling directory that merely shares the root as a string prefix", () => {
    expect(relativeToLibraryRoot("D:\\opera2\\xxx.mp4", "D:\\opera")).toBeNull();
  });
});

describe("categoryFromRelativePath", () => {
  it("takes the first path segment as the category", () => {
    expect(categoryFromRelativePath("京剧/xxx.mp4")).toBe("京剧");
  });
});

describe("relativePathWithoutExtension", () => {
  it("drops the extension but keeps directory dots alone", () => {
    expect(relativePathWithoutExtension("京剧/xxx.mp4")).toBe("京剧/xxx");
  });

  it("leaves a path with no extension unchanged", () => {
    expect(relativePathWithoutExtension("京剧/xxx")).toBe("京剧/xxx");
  });
});

describe("firstTrickplayResolution", () => {
  it("picks the smallest width across the first mediaSource's resolutions", () => {
    const trickplay = {
      "media-source-1": {
        "320": { Width: 320, Height: 180, TileWidth: 10, TileHeight: 10, ThumbnailCount: 240, Interval: 10000 },
        "80": { Width: 80, Height: 45, TileWidth: 10, TileHeight: 10, ThumbnailCount: 240, Interval: 10000 },
      },
    };
    expect(firstTrickplayResolution(trickplay)).toEqual({ width: 80, height: 45, tileWidth: 10, tileHeight: 10, thumbnailCount: 240, interval: 10000 });
  });

  it("returns null when there is no trickplay info at all", () => {
    expect(firstTrickplayResolution(undefined)).toBeNull();
  });
});

describe("trickplaySheetCount / trickplayTileRelativePath", () => {
  const trickplay: JellyfinTrickplay = { width: 80, height: 45, tileWidth: 10, tileHeight: 10, thumbnailCount: 240, interval: 10000 };

  it("packs thumbnailCount thumbnails into ceil(count / (tileWidth*tileHeight)) sheets", () => {
    expect(trickplaySheetCount(trickplay)).toBe(3); // 240 / 100 = 2.4 -> 3
  });

  it("builds the sibling .trickplay directory path Jellyfin writes next to the source file", () => {
    expect(trickplayTileRelativePath("京剧/xxx.mp4", trickplay, 0)).toBe("京剧/xxx.trickplay/80 - 10x10/0.jpg");
    expect(trickplayTileRelativePath("京剧/xxx.mp4", trickplay, 2)).toBe("京剧/xxx.trickplay/80 - 10x10/2.jpg");
  });
});
