import type { Metadata } from "next";
import { CampusLocationShell } from "@/features/campus/components/campus-location-shell";

export const metadata: Metadata = { title: "威海校园" };

/**
 * 威海校园 live location (PLAN-2026-12-17-campus-live-location.md §2.3). The
 * page itself is static; everything personal arrives client-side through the
 * device-approval-gated /api/v1/location routes, and the 3D view is a
 * separate ssr:false chunk inside the shell.
 */
export default function CampusPage() {
  return <CampusLocationShell />;
}
