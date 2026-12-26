import * as React from "react";
import { cn } from "@/lib/cn";

/**
 * PLAN_REF.MD §12.1: added while converting camera-password-prompt.tsx off a
 * hand-rolled `<input>` -- there was no shared text-input primitive in this
 * repo yet (`src/components/ui/` had badge/button/calendar/card/collapsible/
 * detail-section/sheet but nothing for a plain text field), so this extends
 * the library rather than reverting to hand-rolled markup, per hard
 * constraint #6's explicit allowance to add to/modify `components/ui/`.
 *
 * A plain native `<input>` (no Base UI primitive backs a text field the way
 * Dialog/Collapsible/Sheet wrap one) styled with the same token vocabulary as
 * `button.tsx` -- `--radius-control`, `--focus-ring`, `--border-strong` -- so
 * a caller on the app's normal (themed) surface gets a field that already
 * matches every other control. camera-password-prompt.tsx itself renders on
 * a fixed dark video-scrim overlay, not the app's light/dark surface, so it
 * overrides the color tokens via `className` (the same override pattern
 * `Card`/`Button` already support) while keeping this component's shared
 * sizing, radius, and focus-ring behaviour.
 */
const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(function Input({ className, type, ...props }, ref) {
  return (
    <input
      ref={ref}
      type={type}
      data-slot="input"
      className={cn(
        "min-h-12 w-full rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--surface)] px-4 text-base text-[var(--foreground)] outline-none transition-colors placeholder:text-[var(--muted)] focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-45",
        className,
      )}
      {...props}
    />
  );
});

export { Input };
