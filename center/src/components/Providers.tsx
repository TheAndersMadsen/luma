"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, useState } from "react";
import { SessionIdentityContext, type SessionIdentity } from "./SessionReconnect";
import { AssistantProvider } from "./FloatingAssistant";

export const CenterRuntimeVersionContext = createContext<string | null>(null);

export function Providers({
  assistant,
  identity = null,
  runtimeVersion = null,
  children,
}: {
  assistant: boolean;
  identity?: SessionIdentity | null;
  runtimeVersion?: string | null;
  children: React.ReactNode;
}) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: 1,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <SessionIdentityContext.Provider value={identity}>
        <CenterRuntimeVersionContext.Provider value={runtimeVersion}>
          <AssistantProvider enabled={assistant}>{children}</AssistantProvider>
        </CenterRuntimeVersionContext.Provider>
      </SessionIdentityContext.Provider>
    </QueryClientProvider>
  );
}
