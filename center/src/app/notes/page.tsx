import type { Metadata } from "next";
import { mapCosmosNote } from "@/lib/noteMapping";
import type { NotesQueryData } from "@/lib/queries";
import { getNotesPage } from "@/server/domain/notes";
import { NOTES_PAGE_SIZE, pageFromParam } from "./NotesPager";
import { NotesView } from "./NotesView";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Notes",
};

interface NotesPageProps {
  readonly searchParams: Promise<{
    readonly page?: string | string[];
  }>;
}

export default async function NotesPage({ searchParams }: NotesPageProps) {
  const params = await searchParams;
  const rawPage = Array.isArray(params.page) ? params.page[0] ?? null : params.page ?? null;
  const initialPage = pageFromParam(rawPage);
  const result = await getNotesPage({ page: initialPage, size: NOTES_PAGE_SIZE });
  const initialData: NotesQueryData = {
    data: result.data.content.map(mapCosmosNote),
    total: result.data.totalElements,
    pageNumber: result.data.number,
    totalPages: result.data.totalPages,
    state: result.state,
    fallback: result.fallback,
    degraded: result.degraded,
    reauthenticate: result.reauthenticate,
  };
  return <NotesView initialPage={initialPage} initialData={initialData} />;
}
