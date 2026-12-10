import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Experimental features",
};

export default function FlagsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
