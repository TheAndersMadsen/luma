import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Privacy & data",
};

export default function PrivacyLayout({ children }: { children: React.ReactNode }) {
  return children;
}
