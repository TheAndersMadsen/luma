import type { Metadata } from "next";
import { DashboardView } from "@/components/DashboardView";
import { parseDashboardFilter, parseDashboardViewMode } from "@/lib/contracts/dashboard";
import type { DashboardQueryData } from "@/lib/queries";
import { getDashboardContent } from "@/server/domain/dashboard";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Memories",
};

interface MemoriesPageProps {
  readonly searchParams: Promise<{
    readonly view?: string | string[];
    readonly filter?: string | string[];
  }>;
}

/**
 * Memories, the root route.
 *
 * Server-renders the initial Cosmos dashboard aggregate (`getDashboardContent`)
 * and validates URL view/filter params at the boundary before handing off to
 * the interactive `DashboardView` client island.
 */
export default async function MemoriesPage({ searchParams }: MemoriesPageProps) {
  const [params, result] = await Promise.all([searchParams, getDashboardContent()]);

  const initialView = parseDashboardViewMode(params.view);
  const initialFilter = parseDashboardFilter(params.filter);

  const initialData: DashboardQueryData = {
    data: result.data,
    state: result.state,
    fallback: result.fallback,
    degraded: result.degraded,
    reauthenticate: result.reauthenticate,
  };

  return (
    <DashboardView
      initialData={initialData}
      initialView={initialView}
      initialFilter={initialFilter}
    />
  );
}
