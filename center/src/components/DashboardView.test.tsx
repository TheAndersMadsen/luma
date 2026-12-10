import type { AnchorHTMLAttributes, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DashboardView } from "./DashboardView";
import type { DashboardQueryData } from "@/lib/queries";

const replace = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/Shell", () => ({
  Shell: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

function liveProvenance() {
  return {
    captures: { state: "live" as const },
    notes: { state: "live" as const },
    aiMic: { state: "live" as const },
    music: { state: "live" as const },
    calls: { state: "live" as const },
  };
}

function makePhoto(id: string, createdAt: string) {
  return {
    uuid: id,
    userCreatedAt: createdAt,
    data: {
      memoryType: "PHOTO" as const,
      thumbnail: { fileUUID: `file-${id}`, accessToken: "tok" },
      uploadComplete: true,
      thumbnailCount: 1,
      bestFrameIndex: 0,
    },
  };
}

function richDashboard(): DashboardQueryData {
  return {
    state: "live",
    data: {
      photos: [
        makePhoto("cap-1", "2026-12-10T18:00:00Z"),
        makePhoto("cap-2", "2026-12-10T17:00:00Z"),
        makePhoto("cap-3", "2026-12-10T16:00:00Z"),
        makePhoto("cap-4", "2026-12-10T15:00:00Z"),
      ],
      aiSessions: [
        {
          uuid: "ai-1",
          userCreatedAt: "2026-12-10T18:10:00Z",
          data: {
            eventData: {
              request: "What is the weather in Copenhagen?",
              response: "Clear skies and 6 degrees.",
            },
          },
        },
        {
          uuid: "ai-2",
          userCreatedAt: "2026-12-10T17:10:00Z",
          data: {
            eventData: {
              request: "How far is Aarhus?",
              response: "About three hours by train.",
            },
          },
        },
      ],
      notes: [
        {
          uuid: "note-1",
          userCreatedAt: "2026-12-10T16:30:00Z",
          data: { note: { title: "Groceries", text: "Oat milk and coffee beans" } },
        },
        {
          uuid: "note-2",
          userCreatedAt: "2026-12-10T15:30:00Z",
          data: { note: { title: null, text: "Remember to pack USB-C cable" } },
        },
      ],
      playTrackEvents: [
        {
          uuid: "track-1",
          userCreatedAt: "2026-12-10T18:20:00Z",
          data: {
            eventData: {
              trackTitle: "Midnight City",
              artistName: "M83",
              provider: "youtube_music",
            },
          },
        },
        {
          uuid: "track-2",
          userCreatedAt: "2026-12-10T14:20:00Z",
          data: {
            eventData: {
              trackTitle: "Starlight",
              artistName: "Muse",
              provider: "spotify",
            },
          },
        },
      ],
      phoneCalls: [
        {
          uuid: "call-1",
          userCreatedAt: "2026-12-10T13:00:00Z",
          data: {
            eventData: {
              peers: [{ displayName: "Maja", phoneNumber: "+4512345678" }],
            },
          },
        },
      ],
      health: [],
      provenance: liveProvenance(),
    },
  };
}

function renderDashboard(initialData: DashboardQueryData, initialView: "grid" | "timeline" = "grid") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  return render(
    <QueryClientProvider client={client}>
      <DashboardView initialData={initialData} initialView={initialView} initialFilter="all" />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  replace.mockReset();
});

describe("Memories frontpage", () => {
  it("omits any New note button and renders a multi-category Ai Pin frontpage", () => {
    renderDashboard(richDashboard());

    expect(screen.getByRole("heading", { level: 1, name: "Memories" })).toBeVisible();
    expect(screen.queryByRole("link", { name: /new note/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/new note/i)).not.toBeInTheDocument();

    // Frontpage showcases multiple recent captures (hero + compact tiles), not just 1.
    const captureLinks = screen
      .getAllByRole("link")
      .filter((link) => link.getAttribute("href")?.startsWith("/captures/"));
    expect(captureLinks.length).toBeGreaterThanOrEqual(3);

    // Notes, Ai Mic, Music, and Calls all appear on the frontpage collage.
    expect(screen.getByText("What is the weather in Copenhagen?")).toBeVisible();
    expect(screen.getByText("Groceries")).toBeVisible();
    expect(screen.getByText("Midnight City")).toBeVisible();
    expect(screen.getByText("Maja")).toBeVisible();

    // Metadata separators use middot (·), never heavy bullet (•).
    const musicMeta = screen.getByText(/YouTube Music/);
    expect(musicMeta.textContent).toContain("·");
    expect(musicMeta.textContent).not.toContain("•");
  });

  it("keeps the empty state focused on Pin onboarding without a New note action", () => {
    renderDashboard({
      state: "live",
      data: {
        photos: [],
        aiSessions: [],
        notes: [],
        playTrackEvents: [],
        phoneCalls: [],
        health: [],
        provenance: liveProvenance(),
      },
    });

    expect(screen.getByText("No memories yet")).toBeVisible();
    expect(screen.getByRole("link", { name: "Set up a Pin" })).toHaveAttribute(
      "href",
      "/settings/pin/setup",
    );
    expect(screen.queryByRole("link", { name: /new note/i })).not.toBeInTheDocument();
  });
});
