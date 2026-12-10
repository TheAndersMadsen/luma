import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Note",
};

export default function NoteDetailLayout({ children }: { children: React.ReactNode }) {
  return children;
}
