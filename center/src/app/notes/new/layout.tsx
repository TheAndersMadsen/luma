import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "New note",
};

export default function NewNoteLayout({ children }: { children: React.ReactNode }) {
  return children;
}
