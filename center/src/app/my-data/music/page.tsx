import type { Metadata } from "next";
import { DomainView } from "../DomainView";
import { loadInitialMyDataPage } from "../initialPage";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Music" };

export default async function Page() {
  const initialPage = await loadInitialMyDataPage("MUSIC");
  return <DomainView domain="MUSIC" initialPage={initialPage} />;
}
