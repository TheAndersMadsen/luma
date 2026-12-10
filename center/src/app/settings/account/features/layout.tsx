import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Pin features",
};

export default function FeaturesLayout({ children }: { children: React.ReactNode }) {
  return children;
}
