import type { Metadata } from "next";
import { DomainView } from "../DomainView";
import { loadInitialMyDataPage } from "../initialPage";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Calls" };

export default async function Page() {
  const initialPage = await loadInitialMyDataPage("CALL");
  return <DomainView domain="CALL" initialPage={initialPage} />;
}
