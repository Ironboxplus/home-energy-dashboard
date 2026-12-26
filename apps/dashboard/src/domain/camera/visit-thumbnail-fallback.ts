// A frame for every visit the moment it is recorded, not only once a model
// has described it (user, 2026-09-27: "没有描述可以，没缩略图不合理吧").
//
// Agent DVR already writes one for every segment it records, beside the
// recordings: `thumbs/<segment name>_large.jpg` (full resolution, ~340 KB;
// the plain `<segment name>.jpg` is a ~1.7 KB icon, too small to use). A
// visit without a described frame gets its FIRST segment's -- the visit's
// own `start` is that segment's start (visit-grouping.ts), so the
// `thumb:<start>` key the browser asks for matches. Only one per visit: the
// browser prefetches every `thumb:` entry, and a day has hundreds of
// segments but tens of visits.

import { groupSegmentsIntoVisits, type VisitSegment } from "@/domain/camera/visit-grouping";

/** `2_2026-09-27_23-49-57_103.mkv` -> `thumbs/2_2026-09-27_23-49-57_103_large.jpg`; null for anything not a bare recording filename. */
export function agentDvrThumbnailPath(recordingFilename: string): string | null {
  if (recordingFilename.length === 0 || /[\\/]|\.\./.test(recordingFilename)) return null;
  const dot = recordingFilename.lastIndexOf(".");
  if (dot <= 0) return null;
  return `thumbs/${recordingFilename.slice(0, dot)}_large.jpg`;
}

export interface FallbackThumbnail {
  /** The visit's start -- the browser's `thumb:` key. */
  readonly start: number;
  /** Relative to the recordings root. */
  readonly path: string;
}

/** One Agent DVR frame per visit that has no described frame of its own (`describedStarts`). */
export function fallbackVisitThumbnails<TSegment extends VisitSegment & { readonly filename: string }>(
  segments: readonly TSegment[],
  describedStarts: ReadonlySet<number>,
): FallbackThumbnail[] {
  const fallbacks: FallbackThumbnail[] = [];
  for (const visit of groupSegmentsIntoVisits(segments)) {
    if (describedStarts.has(visit.start)) continue;
    const path = agentDvrThumbnailPath(visit.segments[0]!.filename);
    if (path) fallbacks.push({ start: visit.start, path });
  }
  return fallbacks;
}
