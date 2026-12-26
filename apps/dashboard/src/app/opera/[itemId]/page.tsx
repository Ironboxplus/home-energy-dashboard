import { redirect } from "next/navigation";

/** The old per-performance address, kept so a saved link still lands on that performance in 换台. */
export default async function OperaItemPage({ params }: { params: Promise<{ itemId: string }> }) {
  const { itemId } = await params;
  redirect(`/opera?id=${encodeURIComponent(decodeURIComponent(itemId))}`);
}
