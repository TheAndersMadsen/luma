import type { Metadata } from "next";
import { DomainView } from "../DomainView";
import { loadInitialMyDataPage } from "../initialPage";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Translation" };

export default async function Page() {
  const initialPage = await loadInitialMyDataPage("TRANSLATION");
  return <DomainView domain="TRANSLATION" initialPage={initialPage} />;
}
