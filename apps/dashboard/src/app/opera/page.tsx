"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { OperaFeed } from "@/features/opera/components/opera-feed";

/** /opera is the 换台 screen itself; `?id=` names the performance on it. */
export default function OperaPage() {
  return (
    <Suspense fallback={<div className="fixed inset-0 bg-black" />}>
      <OperaFeedAtAddress />
    </Suspense>
  );
}

function OperaFeedAtAddress() {
  // Read once: the feed keeps the address in step itself, and must not
  // restart the performance it just put there.
  const id = useSearchParams().get("id");
  return <OperaFeed initialId={id} />;
}
