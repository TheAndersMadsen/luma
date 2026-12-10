import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Pin local settings",
};

export default function ServerLayout({ children }: { children: React.ReactNode }) {
  return children;
}
