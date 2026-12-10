import { cookies } from "next/headers";
import { AUTH_ENABLED, SESSION_COOKIE, verifySession } from "@/server/auth";
import { musicAccountStatus } from "@/server/musicGateway";
import { SpotifyServiceCard, type InitialMusicAccounts } from "../services/SpotifyServiceCard";

export const dynamic = "force-dynamic";
export const metadata = { title: "Music" };

async function loadInitialMusicAccounts(): Promise<InitialMusicAccounts | undefined> {
  if (!AUTH_ENABLED) return undefined;
  try {
    const jar = await cookies();
    const session = await verifySession(jar.get(SESSION_COOKIE)?.value);
    if (!session) return undefined;
    const accounts = await musicAccountStatus(session.sub);
    if (!accounts.active_provider) return undefined;
    return {
      active_provider: accounts.active_provider,
      providers: accounts.providers,
    };
  } catch {
    return undefined;
  }
}

export default async function MusicPage() {
  const initialAccounts = await loadInitialMusicAccounts();
  return <SpotifyServiceCard initialAccounts={initialAccounts} />;
}
