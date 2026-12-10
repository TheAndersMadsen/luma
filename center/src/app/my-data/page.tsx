import type { Metadata } from "next";
import type { MyDataOverviewQueryData } from "@/lib/queries";
import { getMyDataOverview } from "@/server/domain/events";
import { MyDataView } from "./MyDataView";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "My Data",
};

export default async function MyDataPage() {
  const result = await getMyDataOverview();
  const initialData: MyDataOverviewQueryData = {
    data: result.data,
    state: result.state,
    fallback: result.fallback,
    degraded: result.degraded,
    reauthenticate: result.reauthenticate,
  };
  return <MyDataView initialData={initialData} />;
}
