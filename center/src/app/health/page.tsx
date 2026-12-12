import type { Metadata } from "next";
import { HealthView } from "./HealthView";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Health",
};

export default function HealthPage() {
  return <HealthView />;
}
