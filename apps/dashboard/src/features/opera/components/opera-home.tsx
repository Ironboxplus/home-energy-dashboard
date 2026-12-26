"use client";

import * as React from "react";
import Link from "next/link";
import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import { ChevronLeft, Drama, RotateCw } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { SectionPlaceholder } from "@/components/ui/detail-section";
import type { OperaCatalogItem } from "@/contracts/opera";
import { OperaPoster } from "@/features/opera/components/opera-poster";
import { resumePoint, useOperaShell } from "@/features/opera/opera-shell";
import { cn } from "@/lib/cn";

/**
 * 剧目 (/opera/list): the way to one particular performance, for when
 * changing channel one by one would take too long. 收藏 (Jellyfin's own
 * favourite flag) on the very top, then 继续观看 when
 * something was left half-way, then one row of 剧种 chips, and the chosen
 * 剧种's performances in 换台 order, one block per 合集. A poster opens 换台
 * at that performance; back returns to 换台 where it was.
 */
export function OperaHome() {
  const { catalog, reload } = useOperaShell();
  const categories = catalog.kind === "ready" ? catalog.catalog.categories : [];
  const [chosen, setChosen] = React.useState<string | null>(null);
  const active = categories.find((category) => category.name === chosen) ?? categories[0] ?? null;
  const continuing = React.useMemo(
    () => categories.flatMap((category) => category.items).filter((item) => resumePoint(item) !== null),
    [categories],
  );
  // Every favourite across all 剧种, in 换台 order (categories and the items in
  // them already arrive in that order). Hidden when there are none.
  const favorites = React.useMemo(
    () => categories.flatMap((category) => category.items).filter((item) => item.favorite),
    [categories],
  );
  // Items already arrive in 换台 order, so each 合集 is one contiguous run.
  const collections = React.useMemo(() => {
    const runs: { name: string; items: OperaCatalogItem[] }[] = [];
    for (const item of active?.items ?? []) {
      const last = runs[runs.length - 1];
      if (last && last.name === item.collection) last.items.push(item);
      else runs.push({ name: item.collection, items: [item] });
    }
    return runs;
  }, [active]);

  return (
    <OperaPage title="剧目" backHref="/opera" backLabel="回到看戏">
      {catalog.kind === "loading" ? <SectionPlaceholder className="h-40">正在读取戏曲目录…</SectionPlaceholder> : null}
      {catalog.kind === "unauthorized" ? <OperaUnauthorized /> : null}
      {catalog.kind === "unavailable" ? (
        <div data-testid="opera-unavailable" className="flex flex-col items-center gap-3 rounded-[var(--radius-card)] bg-[var(--surface)] p-6 text-center">
          <Drama className="size-10 text-[var(--muted)]" aria-hidden="true" />
          <p className="text-lg font-semibold">戏曲服务暂时不可用</p>
          <Button type="button" variant="outline" onClick={reload} className="gap-2 rounded-full">
            <RotateCw className="size-4" aria-hidden="true" />
            再试一次
          </Button>
        </div>
      ) : null}
      {catalog.kind === "ready" && categories.length === 0 ? (
        <div data-testid="opera-empty" className="flex flex-col items-center gap-3 rounded-[var(--radius-card)] bg-[var(--surface)] p-6 text-center">
          <Drama className="size-10 text-[var(--muted)]" aria-hidden="true" />
          <p className="text-lg font-semibold">片库里还没有戏</p>
        </div>
      ) : null}
      {catalog.kind === "ready" && categories.length > 0 ? (
        <div className="[&>*+*]:mt-6">
          {favorites.length > 0 ? (
            <section aria-labelledby="opera-favorites-title" data-testid="opera-favorites">
              <h2 id="opera-favorites-title" className="mb-3 text-xl font-bold">收藏</h2>
              <ul className="grid grid-cols-2 gap-x-3 gap-y-5 sm:grid-cols-3 lg:grid-cols-4">
                {favorites.map((item, index) => <OperaPoster key={item.id} item={item} index={index} />)}
              </ul>
            </section>
          ) : null}
          {continuing.length > 0 ? (
            <section aria-labelledby="opera-continue-title" data-testid="opera-continue">
              <h2 id="opera-continue-title" className="mb-3 text-xl font-bold">继续观看</h2>
              <ul className="-mx-3 flex overflow-x-auto [&>*+*]:ml-3 px-3 pb-2 [scrollbar-width:none] sm:-mx-6 sm:px-6">
                {continuing.map((item, index) => <OperaPoster key={item.id} item={item} index={index} compact />)}
              </ul>
            </section>
          ) : null}
          <section aria-label="剧种" className="[&>*+*]:mt-4">
            <LayoutGroup id="opera-categories">
              <div role="tablist" aria-label="剧种" className="-mx-3 flex overflow-x-auto [&>*+*]:ml-2 px-3 pb-1 [scrollbar-width:none] sm:-mx-6 sm:px-6">
                {categories.map((category) => {
                  const selected = category.name === active?.name;
                  return (
                    <button
                      key={category.name}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      data-testid="opera-category"
                      onClick={() => setChosen(category.name)}
                      className={cn(
                        "relative isolate h-11 shrink-0 whitespace-nowrap rounded-full px-4 text-base font-semibold outline-none transition-colors focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]",
                        selected ? "text-[var(--opera-ink)]" : "bg-[var(--surface)] text-[var(--muted)] hover:bg-[var(--surface-muted)]",
                      )}
                    >
                      {selected ? <motion.span layoutId="opera-category-pill" className="absolute inset-0 -z-10 rounded-full bg-[var(--opera-soft)]" transition={{ type: "tween", duration: 0.25 }} /> : null}
                      {category.name}
                      <span className="ml-1.5 text-sm tabular-nums opacity-70">{category.items.length}</span>
                    </button>
                  );
                })}
              </div>
            </LayoutGroup>
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={active?.name ?? "none"}
                data-testid="opera-shelf"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.16 }}
                className="[&>*+*]:mt-6"
              >
                {collections.map((collection) => (
                  <section key={collection.name || "-"} data-testid="opera-collection">
                    {collection.name ? <h3 className="mb-3 text-lg font-bold text-[var(--muted)]">{collection.name}</h3> : null}
                    <ul className="grid grid-cols-2 gap-x-3 gap-y-5 sm:grid-cols-3 lg:grid-cols-4">
                      {collection.items.map((item, index) => <OperaPoster key={item.id} item={item} index={index} />)}
                    </ul>
                  </section>
                ))}
              </motion.div>
            </AnimatePresence>
          </section>
        </div>
      ) : null}
    </OperaPage>
  );
}

export function OperaUnauthorized() {
  return (
    <div data-testid="opera-unauthorized" className="flex flex-col items-center gap-3 rounded-[var(--radius-card)] bg-[var(--surface)] p-6 text-center">
      <Drama className="size-10 text-[var(--opera)]" aria-hidden="true" />
      <p className="text-lg font-semibold">这台设备还没有获得观看权限</p>
      <p className="text-base text-[var(--muted)]">和家里摄像头用的是同一个授权。</p>
      <Link href="/" className={buttonVariants({ className: "rounded-full" })}>回到首页授权</Link>
    </div>
  );
}

/** The 剧目 page frame: back button, title, content. */
export function OperaPage({ title, backHref, backLabel, children }: { title: string; backHref: string; backLabel: string; children: React.ReactNode }) {
  return (
    <main className="mx-auto min-h-dvh max-w-5xl bg-[var(--page)] px-3 pb-[calc(28px+env(safe-area-inset-bottom))] pt-[max(18px,env(safe-area-inset-top))] sm:px-6 sm:pt-7">
      <header className="mb-5 flex items-center gap-3">
        <Link href={backHref} aria-label={backLabel} data-testid="opera-back" className={buttonVariants({ variant: "outline", size: "icon", className: "size-11" })}>
          <ChevronLeft className="size-5" aria-hidden="true" />
        </Link>
        <h1 className="min-w-0 truncate text-[clamp(1.5rem,7vw,2.25rem)] font-bold tracking-[-0.04em]">{title}</h1>
      </header>
      {children}
    </main>
  );
}
