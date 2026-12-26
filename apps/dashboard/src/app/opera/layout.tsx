import type { Metadata } from "next";
import { OperaShell } from "@/features/opera/opera-shell";

export const metadata: Metadata = { title: "戏曲" };

/**
 * Holds the catalogue and the one data connection for the whole /opera visit,
 * so moving between 换台 (/opera) and 剧目 (/opera/list) keeps both
 * (features/opera/opera-shell.tsx).
 */
export default function OperaLayout({ children }: { children: React.ReactNode }) {
  return <OperaShell>{children}</OperaShell>;
}
