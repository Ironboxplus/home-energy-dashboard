"use client";

import * as React from "react";
import Link from "next/link";
import { motion } from "motion/react";
import { Drama, Play } from "lucide-react";
import type { OperaCatalogItem } from "@/contracts/opera";
import { useSessionImage } from "@/features/media/media-session-host";
import { formatDuration, POSTER_WIDTH, resumePoint } from "@/features/opera/opera-shell";
import { cn } from "@/lib/cn";
import { Badge } from "@/components/ui/badge";

/**
 * One performance on the shelf: its picture (over the page's data connection,
 * never through `.88`), its title, its length, and -- when it was left
 * half-watched -- how far, as a bar along the bottom of the picture.
 */
export function OperaPoster({ item, index, compact = false }: { item: OperaCatalogItem; index: number; compact?: boolean }) {
  const { url } = useSessionImage(`poster:${item.id}`, POSTER_WIDTH);
  const resume = resumePoint(item);
  const progress = resume !== null && item.durationSeconds > 0 ? Math.min(1, resume / item.durationSeconds) : null;
  return (
    <motion.li
      data-testid="opera-poster"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.24, delay: Math.min(index * 0.03, 0.3) }}
      className={cn("min-w-0", compact && "w-44 shrink-0 sm:w-52")}
    >
      <Link href={`/opera?id=${encodeURIComponent(item.id)}`} className="group block rounded-[18px] outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]">
        {/* 16:9 by padding, not aspect-ratio (Chrome 88): on the Honor 9X's WebView the poster had no height. */}
        <div className="relative w-full overflow-hidden rounded-[16px] bg-[var(--opera-soft)] shadow-[var(--shadow-card)]" style={{ paddingTop: "56.25%" }}>
          {url ? (
            <img src={url} alt="" className="absolute inset-0 size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
          ) : (
            <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center text-[var(--opera-ink)] opacity-60">
              <Drama className="size-10" />
            </span>
          )}
          <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100">
            <span className="flex size-12 items-center justify-center rounded-full bg-black/55 text-white">
              <Play className="ml-0.5 size-6 fill-current" />
            </span>
          </span>
          <Badge className="absolute bottom-1.5 right-1.5 bg-black/60 tabular-nums text-white">
            {formatDuration(item.durationSeconds)}
          </Badge>
          {progress !== null ? (
            <span data-testid="opera-poster-progress" aria-hidden="true" className="absolute inset-x-0 bottom-0 h-1 bg-black/40">
              <span className="block h-full bg-[var(--opera)]" style={{ width: `${progress * 100}%` }} />
            </span>
          ) : null}
        </div>
        <p className="mt-2 line-clamp-2 text-lg font-semibold leading-snug">{item.title}</p>
      </Link>
    </motion.li>
  );
}
