"use client";

import Link from "next/link";
import { motion } from "motion/react";
import { ChevronRight, Drama, Play } from "lucide-react";
import { Card } from "@/components/ui/card";

const MotionCard = motion.create(Card);

/**
 * The home screen's way into /opera (PLAN_GO2RTC_DATA.md §2.5). Same card
 * shape and title size as the energy and camera cards beside it, in the opera
 * stage red, and a plain link: the shelf is a page of its own, not a dialog,
 * because a performance runs far longer than a glance at a number.
 *
 * Nothing is fetched from here -- the home screen stays free of media traffic
 * (PLAN_CAMERA.md §1.1's rule for the camera applies equally).
 */
export function OperaEntryCard() {
  return (
    <MotionCard data-testid="domain-card-opera" whileTap={{ scale: 0.988 }} className="relative isolate overflow-hidden bg-[var(--opera-surface)]">
      <Link href="/opera" aria-label="打开戏曲" className="relative flex min-h-12 w-full items-center gap-4 p-4 text-left outline-none focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] sm:p-5">
        <span aria-hidden="true" className="relative flex size-16 shrink-0 items-center justify-center rounded-[18px] bg-[var(--opera-soft)] text-[var(--opera-ink)]">
          <Drama className="size-9" />
          <span className="absolute -bottom-1 -right-1 flex size-7 items-center justify-center rounded-full bg-[var(--opera)] text-white shadow-[var(--shadow-card)]">
            <Play className="ml-0.5 size-3.5 fill-current" />
          </span>
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-xl font-bold tracking-[-0.02em]">戏曲</span>
          <span className="mt-1 block truncate text-base text-[var(--muted)]">京剧 · 豫剧 · 河北梆子</span>
        </span>
        <ChevronRight className="size-5 shrink-0 text-[var(--muted)]" aria-hidden="true" />
      </Link>
    </MotionCard>
  );
}
