/**
 * Which trickplay tile shows a moment of a performance, and where inside its
 * sheet (PLAN_GO2RTC_DATA.md §2.5: the preview while dragging the progress
 * bar).
 *
 * Jellyfin stores trickplay as sheets of `tileWidth × tileHeight` thumbnails,
 * one thumbnail every `interval` milliseconds, numbered row by row. The last
 * sheet holds only what is left, so it can be shorter than the others -- its
 * row count is computed, not assumed, or the crop would land between rows.
 */
export interface TrickplayManifest {
  readonly width: number;
  readonly height: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly thumbnailCount: number;
  /** Milliseconds between thumbnails. */
  readonly interval: number;
}

export interface TrickplayTile {
  /** Which sheet (the `<index>.jpg` Jellyfin wrote). */
  readonly sheet: number;
  readonly column: number;
  readonly row: number;
  /** Columns and rows actually present in that sheet. */
  readonly sheetColumns: number;
  readonly sheetRows: number;
}

export function trickplayTileAt(manifest: TrickplayManifest, seconds: number): TrickplayTile | null {
  const { tileWidth, tileHeight, thumbnailCount, interval } = manifest;
  if (tileWidth < 1 || tileHeight < 1 || thumbnailCount < 1 || interval <= 0 || !Number.isFinite(seconds)) return null;
  const perSheet = tileWidth * tileHeight;
  const thumbnail = Math.min(thumbnailCount - 1, Math.max(0, Math.floor((seconds * 1000) / interval)));
  const sheet = Math.floor(thumbnail / perSheet);
  const inSheet = thumbnail % perSheet;
  const inThisSheet = Math.min(perSheet, thumbnailCount - sheet * perSheet);
  return {
    sheet,
    column: inSheet % tileWidth,
    row: Math.floor(inSheet / tileWidth),
    sheetColumns: tileWidth,
    sheetRows: Math.ceil(inThisSheet / tileWidth),
  };
}

/** CSS background placement that shows exactly `tile` from its sheet image. */
export function trickplayBackground(tile: TrickplayTile): { backgroundSize: string; backgroundPosition: string } {
  const x = tile.sheetColumns > 1 ? (tile.column / (tile.sheetColumns - 1)) * 100 : 0;
  const y = tile.sheetRows > 1 ? (tile.row / (tile.sheetRows - 1)) * 100 : 0;
  return { backgroundSize: `${tile.sheetColumns * 100}% ${tile.sheetRows * 100}%`, backgroundPosition: `${x}% ${y}%` };
}
