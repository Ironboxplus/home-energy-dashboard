import * as React from "react";
import { cn } from "@/lib/cn";

const Card = React.forwardRef<HTMLElement, React.ComponentProps<"section">>(function Card({ className, ...props }, ref) {
  return <section ref={ref} data-slot="card" className={cn("rounded-[var(--radius-card)] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]", className)} {...props} />;
});

function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="card-header" className={cn("grid grid-cols-[1fr_auto] items-start gap-3", className)} {...props} />;
}

function CardTitle({ className, ...props }: React.ComponentProps<"h2">) {
  return <h2 data-slot="card-title" className={cn("text-xl font-bold tracking-[-0.02em] text-[var(--foreground)]", className)} {...props} />;
}

function CardContent({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="card-content" className={cn(className)} {...props} />;
}

export { Card, CardHeader, CardTitle, CardContent };
