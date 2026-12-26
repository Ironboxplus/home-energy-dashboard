"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { DeviceApprovalPanel } from "@/features/camera/components/device-approval-panel";

/** Mounted only for a password manager. The list and its polling exist only
 * while open; approved family devices never mount this control. */
export function DeviceApprovalMenu({ target, onSessionLost }: { target: HTMLElement; onSessionLost: () => void }) {
  const [open, setOpen] = React.useState(false);
  return createPortal(
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger data-testid="camera-device-management" aria-label="管理摄像头设备" title="设备管理" render={<Button variant="outline" size="icon" />}>
        <ShieldCheck className="size-5" aria-hidden="true" />
      </SheetTrigger>
      <SheetContent data-testid="camera-device-management-sheet" className="max-h-[88vh] pb-6">
        <SheetHeader><SheetTitle>设备管理</SheetTitle></SheetHeader>
        {open ? <DeviceApprovalPanel onSessionLost={onSessionLost} /> : null}
      </SheetContent>
    </Sheet>, target,
  );
}
