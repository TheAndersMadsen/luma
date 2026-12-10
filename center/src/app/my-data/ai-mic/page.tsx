import type { Metadata } from "next";
import { DomainView } from "../DomainView";
import { loadInitialMyDataPage } from "../initialPage";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Ai Mic" };

export default async function Page() {
  const initialPage = await loadInitialMyDataPage("AI_MIC");
  return <DomainView domain="AI_MIC" initialPage={initialPage} />;
}
