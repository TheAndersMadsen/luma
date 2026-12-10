import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "My Ai Pin",
};

export default function DevicesLayout({ children }: { children: React.ReactNode }) {
  return children;
}
