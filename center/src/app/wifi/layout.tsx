import type { Metadata } from "next";
import { cookies } from "next/headers";
import { PublicUtilityFrame } from "@/components/PublicUtilityFrame";
import { SettingsFrame } from "@/app/settings/SettingsFrame";
import { PIN_GROUP } from "@/app/settings/settingsRegistry";
import { AUTH_ENABLED, SESSION_COOKIE, verifySession } from "@/server/auth";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Wi-Fi",
};

/**
 * `/wifi` stays public for signed-out setup, while signed-in wearers opening
 * it from Settings remain inside Settings chrome with the sidebar intact.
 */
export default async function WifiLayout({ children }: { children: React.ReactNode }) {
  const signedIn =
    AUTH_ENABLED && (await verifySession((await cookies()).get(SESSION_COOKIE)?.value)) !== null;

  if (signedIn) {
    return (
      <SettingsFrame
        title="Wi-Fi"
        group={PIN_GROUP}
        description="Create a QR code for your Pin to join a network."
        backHref="/settings"
        backLabel="Go back to settings"
      >
        {children}
      </SettingsFrame>
    );
  }

  return <PublicUtilityFrame title="Wi-Fi">{children}</PublicUtilityFrame>;
}
