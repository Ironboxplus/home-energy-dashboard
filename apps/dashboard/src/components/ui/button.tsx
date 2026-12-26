import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/cn";
import { BADGE_LAYOUT } from "@/components/ui/badge-layout";

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center whitespace-nowrap font-semibold outline-none transition-[background-color,color,box-shadow,transform] duration-150 select-none disabled:pointer-events-none disabled:opacity-45 focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--page)] motion-safe:active:scale-[0.97] [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        // --page, not white: this sits on --foreground, which is near-black in
        // the light theme and near-white in the dark one, so a literal white
        // label would vanish at night. --page is the page's own background and
        // is therefore always the opposite of --foreground in either theme.
        default: "bg-[var(--foreground)] text-[var(--page)] shadow-sm hover:bg-[var(--foreground-soft)] motion-safe:active:brightness-110",
        outline: "border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--foreground)] hover:bg-[var(--surface-muted)] motion-safe:active:bg-[var(--surface-strong)]",
        secondary: "bg-[var(--surface-muted)] text-[var(--foreground)] hover:bg-[var(--surface-strong)] motion-safe:active:brightness-95",
        ghost: "text-[var(--foreground)] hover:bg-[var(--surface-muted)] motion-safe:active:bg-[var(--surface-strong)]",
        destructive: "bg-[var(--danger)] text-[var(--page)] hover:bg-[var(--danger-strong)] motion-safe:active:brightness-90",
      },
      size: {
        badge: BADGE_LAYOUT,
        default: "min-h-12 gap-2 rounded-[var(--radius-control)] px-5 text-base",
        sm: "min-h-10 gap-1.5 rounded-[var(--radius-control)] px-3.5 text-sm",
        icon: "size-12 rounded-full",
        "icon-sm": "size-10 rounded-full",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

function Button({ className, variant, size, ...props }: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return <ButtonPrimitive data-slot="button" className={cn(buttonVariants({ variant, size, className }))} {...props} />;
}

export { Button, buttonVariants };
