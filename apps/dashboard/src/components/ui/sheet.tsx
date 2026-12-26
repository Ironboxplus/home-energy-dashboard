"use client";

import type * as React from "react";
import { Dialog as SheetPrimitive } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";

function Sheet(props: SheetPrimitive.Root.Props) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

function SheetTrigger({ className, ...props }: SheetPrimitive.Trigger.Props) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" className={cn("transition-transform duration-150 motion-safe:active:scale-[0.97]", className)} {...props} />;
}

function SheetClose({ className, ...props }: SheetPrimitive.Close.Props) {
  return <SheetPrimitive.Close data-slot="sheet-close" className={cn("transition-transform duration-150 motion-safe:active:scale-[0.97]", className)} {...props} />;
}

function SheetContent({ className, children, ...props }: SheetPrimitive.Popup.Props) {
  return (
    <SheetPrimitive.Portal>
      <SheetPrimitive.Backdrop className="fixed inset-0 z-50 bg-slate-950/35 backdrop-blur-[2px] transition-opacity duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0" />
      <SheetPrimitive.Popup
        data-slot="sheet-content"
        className={cn(
          // Same 300ms tween language as the domain-card shell morph
          // (dashboard-overview.tsx transition: duration 0.3, ease [0.22,1,0.36,1]) —
          // one motion vocabulary for every full-screen/sheet surface in the app.
          // No top padding here: SheetHeader brings its own, so its sticky
          // top edge is the popup's own edge and nothing scrolls above it.
          "fixed inset-x-0 bottom-0 z-50 max-h-[min(88dvh,760px)] overflow-y-auto rounded-t-[28px] border border-[var(--border)] bg-[var(--surface)] px-4 pb-[max(24px,env(safe-area-inset-bottom))] shadow-[var(--shadow-overlay)] outline-none transition-[transform,opacity] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none data-ending-style:translate-y-8 data-ending-style:opacity-0 data-starting-style:translate-y-8 data-starting-style:opacity-0 sm:inset-y-3 sm:right-3 sm:left-auto sm:max-h-none sm:w-[420px] sm:rounded-[28px] sm:px-6 sm:pb-6 sm:data-ending-style:translate-x-8 sm:data-ending-style:translate-y-0 sm:data-starting-style:translate-x-8 sm:data-starting-style:translate-y-0",
          className,
        )}
        {...props}
      >
        {children}
      </SheetPrimitive.Popup>
    </SheetPrimitive.Portal>
  );
}

/**
 * Pinned to the top of the sheet while its content scrolls (user,
 * 2026-09-26: "header也应该一直fix在页面中"), with the close button in it so
 * that stays in reach too.
 */
function SheetHeader({ className, children, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("sticky top-0 z-10 -mx-4 bg-[var(--surface)] px-4 pt-4 pb-3 pr-16 sm:-mx-6 sm:px-6 sm:pr-16", className)}
      {...props}
    >
      {children}
      <SheetPrimitive.Close render={<Button variant="ghost" size="icon-sm" className="absolute top-4 right-4" />}>
        <X className="size-5" aria-hidden="true" />
        <span className="sr-only">关闭</span>
      </SheetPrimitive.Close>
    </div>
  );
}

function SheetTitle({ className, ...props }: SheetPrimitive.Title.Props) {
  return <SheetPrimitive.Title className={cn("text-2xl font-bold tracking-[-0.02em]", className)} {...props} />;
}

function SheetDescription({ className, ...props }: SheetPrimitive.Description.Props) {
  return <SheetPrimitive.Description className={cn("mt-1 text-base leading-relaxed text-[var(--muted)]", className)} {...props} />;
}

export { Sheet, SheetTrigger, SheetClose, SheetContent, SheetHeader, SheetTitle, SheetDescription };
