import type { Metadata } from "next";
import type { CapturesPageData } from "@/lib/queries";
import { getCaptures, getPendingCaptures } from "@/server/domain/captures";
import { STOCK_PAGE_SIZE } from "@/server/domain/provenance";
import { CapturesView, type InitialPendingCaptures } from "./CapturesView";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Captures",
};

export default async function CapturesPage() {
  const [capturesResult, pendingResult] = await Promise.all([
    getCaptures(STOCK_PAGE_SIZE),
    getPendingCaptures(),
  ]);

  const initialPage: CapturesPageData = {
    data: capturesResult.data,
    total: capturesResult.total,
    page: capturesResult.page,
    last: capturesResult.last,
    state: capturesResult.state,
    fallback: capturesResult.fallback,
    degraded: capturesResult.degraded,
    reauthenticate: capturesResult.reauthenticate,
  };

  const initialPending: InitialPendingCaptures = {
    items: pendingResult.data,
    state: pendingResult.state,
  };

  return <CapturesView initialPage={initialPage} initialPending={initialPending} />;
}
