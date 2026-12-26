"use client";

import * as React from "react";
import {
  DayPicker,
  getDefaultClassNames,
  type DayButton,
  type Locale,
} from "react-day-picker";
import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button, buttonVariants } from "@/components/ui/button";

// getDefaultClassNames() takes no arguments and is pure (see
// react-day-picker's own source), so it only needs to run once per module
// load, not once per Calendar render.
const RDP_DEFAULTS = getDefaultClassNames();

type RDPComponents = NonNullable<React.ComponentProps<typeof DayPicker>["components"]>;

// Root/Chevron close over nothing (no locale, no per-render prop), so they
// are hoisted to module scope rather than rebuilt as fresh function
// literals on every Calendar render — see the comment inside Calendar()
// below for the measurements showing why a stable reference here is what
// actually stops the remount, not style. Typed against react-day-picker's
// own `components` slot types (rather than hand-rolled prop shapes) so this
// stays exactly what DayPicker expects.
const CalendarRoot: NonNullable<RDPComponents["Root"]> = ({ className: rootClassName, rootRef, ...rootProps }) => (
  <div ref={rootRef} className={rootClassName} {...rootProps} />
);
const CalendarChevron: NonNullable<RDPComponents["Chevron"]> = ({ className: iconClassName, orientation, ...iconProps }) => {
  const Icon = orientation === "left" ? ChevronLeft : orientation === "right" ? ChevronRight : ChevronDown;
  return <Icon className={cn("size-5", iconClassName)} aria-hidden="true" {...iconProps} />;
};

function Calendar({
  className,
  classNames,
  showOutsideDays = false,
  captionLayout = "label",
  locale,
  components,
  ...props
}: React.ComponentProps<typeof DayPicker>) {
  // Measured, not assumed: this Calendar wrapper used to build BOTH the
  // `classNames` and `components` merge objects as fresh JSX-literal props
  // on every render, and the day grid remounted on every dialog open/close
  // (62 animationstarts across 31 grid cells, 0 survived). The leak was
  // `classNames` identity, not `components` identity:
  //   - classNames: RDP_DEFAULTS/CalendarRoot/CalendarChevron are now
  //     hoisted to module scope and this merge is memoized below. That
  //     alone takes both dialogs to 0 restarts.
  //   - components: ruled out empirically, twice. First, memoizing the
  //     caller's own `{ DayButton: DayButtonForBlock }` literal in
  //     energy-calendar.tsx changed nothing (62 -> 62) — react-day-picker's
  //     getComponents() is a plain object spread, so DayButtonForBlock's own
  //     stability already survived being re-wrapped in a fresh object every
  //     render. Second, deliberately leaving THIS wrapper's `components`
  //     merge as an inline (non-memoized) literal — so it rebuilds on every
  //     render exactly like the caller's literal does — still measured 0/0
  //     on both dialogs. There is no `components`-identity fix to make: the
  //     only thing that ever needed a stable reference was CalendarRoot
  //     (the element type wrapping the whole tree), and hoisting it to
  //     module scope already gives every render the same reference
  //     regardless of what object it's read out of.
  //
  // Trap this leaves open: `mergedClassNames` below is only actually stable
  // because no caller passes its own `classNames` prop today. The day
  // someone does — even `classNames={{}}` — this useMemo's dependency
  // changes on every render again, silently reintroducing the exact remount
  // this comment describes, with nothing here to catch it.
  const mergedClassNames = React.useMemo(() => ({
    root: cn("w-full", RDP_DEFAULTS.root),
    months: cn("relative flex w-full flex-col", RDP_DEFAULTS.months),
    month: cn("flex w-full flex-col gap-3", RDP_DEFAULTS.month),
    nav: cn("absolute inset-x-0 top-0 z-10 flex h-12 items-center justify-between", RDP_DEFAULTS.nav),
    button_previous: cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "size-12", RDP_DEFAULTS.button_previous),
    button_next: cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "size-12", RDP_DEFAULTS.button_next),
    month_caption: cn("flex h-12 items-center justify-center px-12", RDP_DEFAULTS.month_caption),
    caption_label: cn("text-lg font-bold tracking-[-0.01em]", RDP_DEFAULTS.caption_label),
    month_grid: cn("w-full border-collapse", RDP_DEFAULTS.month_grid),
    weekdays: cn("flex w-full gap-1", RDP_DEFAULTS.weekdays),
    weekday: cn("flex h-8 flex-1 items-center justify-center text-sm font-semibold text-[var(--muted)]", RDP_DEFAULTS.weekday),
    week: cn("mt-1 flex w-full gap-1", RDP_DEFAULTS.week),
    day: cn("group/day relative min-w-0 flex-1 p-0 text-center", RDP_DEFAULTS.day),
    today: cn("rounded-[var(--cell-radius)]", RDP_DEFAULTS.today),
    outside: cn("invisible", RDP_DEFAULTS.outside),
    disabled: cn("opacity-45", RDP_DEFAULTS.disabled),
    hidden: cn("invisible", RDP_DEFAULTS.hidden),
    ...classNames,
  }), [classNames]);

  return (
    <DayPicker
      showOutsideDays={showOutsideDays}
      captionLayout={captionLayout}
      locale={locale}
      className={cn("w-full bg-transparent [--cell-radius:12px] [--cell-size:clamp(40px,12.4vw,52px)]", className)}
      classNames={mergedClassNames}
      // Deliberately NOT React.useMemo (see the comment above): Root's
      // stability comes from CalendarRoot being a module-scope reference,
      // not from this wrapping object being memoized. A memo here would
      // never fire anyway — the only real call site passes a fresh
      // `{ DayButton: DayButtonForBlock }` literal on every render, so the
      // dependency would never match twice — and shipping one would read as
      // a working optimisation that in fact never runs.
      components={{
        Root: CalendarRoot,
        Chevron: CalendarChevron,
        DayButton: (dayProps: React.ComponentProps<typeof DayButton>) => <CalendarDayButton locale={locale} {...dayProps} />,
        ...components,
      }}
      {...props}
    />
  );
}

function CalendarDayButton({ className, day, modifiers, locale, ...props }: React.ComponentProps<typeof DayButton> & { locale?: Partial<Locale> }) {
  const ref = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    if (modifiers.focused) ref.current?.focus();
  }, [modifiers.focused]);
  return (
    <Button
      ref={ref}
      variant="ghost"
      data-day={day.date.toLocaleDateString(locale?.code)}
      className={cn(
        "flex h-16 min-w-0 w-full flex-col rounded-[var(--cell-radius)] px-0 text-base font-semibold leading-none data-[selected-single=true]:ring-3 data-[selected-single=true]:ring-[var(--focus-ring)]",
        className,
      )}
      data-selected-single={modifiers.selected}
      {...props}
    >
      {day.date.getDate()}
    </Button>
  );
}

export { Calendar, CalendarDayButton };
