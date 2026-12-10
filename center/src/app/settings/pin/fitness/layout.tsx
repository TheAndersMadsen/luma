import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Fitness",
};

export default function FitnessLayout({ children }: { children: React.ReactNode }) {
  return children;
}
