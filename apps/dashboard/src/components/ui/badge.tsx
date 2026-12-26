import type * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/cn";
import { BADGE_LAYOUT } from "@/components/ui/badge-layout";

const badgeVariants = cva(
  `inline-flex w-fit shrink-0 items-center ${BADGE_LAYOUT}`,
  {
    variants: {
      variant: {
        neutral: "bg-[var(--surface-muted)] text-[var(--muted)]",
        success: "bg-[var(--success-soft)] text-[var(--success-ink)]",
        warning: "bg-[var(--warning-soft)] text-[var(--warning-ink)]",
        danger: "bg-[var(--danger-soft)] text-[var(--danger-ink)]",
        grid: "bg-[var(--grid-soft)] text-[var(--grid-ink)]",
        inverter: "bg-[var(--inverter-soft)] text-[var(--inverter-ink)]",
        forecast: "bg-[var(--forecast-soft)] text-[var(--forecast-ink)]",
        camera: "bg-[var(--camera-soft)] text-[var(--camera-ink)]",
      },
    },
    defaultVariants: { variant: "neutral" },
  },
);

function Badge({ className, variant, ...props }: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span data-slot="badge" className={cn(badgeVariants({ variant, className }))} {...props} />;
}

export { Badge, badgeVariants };
