import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Connection settings",
};

export default function ServerLayout({ children }: { children: React.ReactNode }) {
  return children;
}
