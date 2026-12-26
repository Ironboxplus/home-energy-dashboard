"use client";

import * as React from "react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { Check } from "lucide-react";
import { cn } from "@/lib/cn";

/**
 * The shared pop-up menu: a trigger, and a list that opens beside it, is
 * rendered in a portal (so no `overflow-hidden` ancestor can clip it), is kept
 * inside the viewport, and closes on a pick, an outside tap or Escape. Built
 * on Base UI's Menu, which supplies aria-haspopup / aria-expanded on the
 * trigger, role="menu" and arrow-key navigation.
 *
 * `container` is where the portal goes: the page body by default, or the
 * element that is shown fullscreen (only that element's subtree is visible
 * while it is fullscreen).
 */
function Menu(props: MenuPrimitive.Root.Props) {
  return <MenuPrimitive.Root {...props} />;
}

function MenuTrigger(props: MenuPrimitive.Trigger.Props) {
  return <MenuPrimitive.Trigger data-slot="menu-trigger" {...props} />;
}

function MenuContent({
  className,
  container,
  side = "top",
  align = "end",
  children,
  ...props
}: Omit<MenuPrimitive.Popup.Props, "container"> & {
  container?: HTMLElement | null;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
}) {
  return (
    <MenuPrimitive.Portal container={container ?? undefined}>
      <MenuPrimitive.Positioner side={side} align={align} sideOffset={8} collisionPadding={8} className="z-50 outline-none">
        <MenuPrimitive.Popup
          data-slot="menu-content"
          className={cn("max-h-[calc(100vh-1rem)] min-w-[9rem] overflow-y-auto overscroll-contain rounded-[16px] bg-black/90 p-1.5 text-white shadow-[var(--shadow-card)] outline-none", className)}
          {...props}
        >
          {children}
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

function MenuRadioGroup(props: MenuPrimitive.RadioGroup.Props) {
  return <MenuPrimitive.RadioGroup {...props} />;
}

/** One finger-sized row; the chosen one shows a check and the accent colour. */
function MenuRadioItem({ className, children, ...props }: MenuPrimitive.RadioItem.Props) {
  return (
    <MenuPrimitive.RadioItem
      data-slot="menu-radio-item"
      className={cn(
        "flex min-h-12 w-full cursor-pointer select-none items-center rounded-[12px] px-3 text-base font-semibold text-white outline-none data-[highlighted]:bg-white/15 data-[checked]:text-[var(--camera)]",
        className,
      )}
      {...props}
    >
      <span className="min-w-0 flex-1 whitespace-nowrap">{children}</span>
      <span className="ml-3 flex size-5 shrink-0 items-center justify-center">
        <MenuPrimitive.RadioItemIndicator>
          <Check className="size-5" aria-hidden="true" />
        </MenuPrimitive.RadioItemIndicator>
      </span>
    </MenuPrimitive.RadioItem>
  );
}

export { Menu, MenuTrigger, MenuContent, MenuRadioGroup, MenuRadioItem };
