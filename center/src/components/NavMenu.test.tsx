import type { AnchorHTMLAttributes, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NavMenu } from "./NavMenu";
import { SessionIdentityContext, type SessionIdentity } from "./SessionReconnect";
import { CenterRuntimeVersionContext } from "./Providers";

let mockPathname = "/";

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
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

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
}

function renderMenu({
  identity = {
    sub: "wearer-1",
    email: "anders@example.test",
    name: "Anders Madsen",
    operator: false,
  } as SessionIdentity | null,
  version = "v0.3.70" as string | null,
  client = makeClient(),
} = {}) {
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <SessionIdentityContext.Provider value={identity}>
          <CenterRuntimeVersionContext.Provider value={version}>
            <NavMenu />
          </CenterRuntimeVersionContext.Provider>
        </SessionIdentityContext.Provider>
      </QueryClientProvider>,
    ),
  };
}

afterEach(() => {
  mockPathname = "/";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeDeviceStatus(overrides: Record<string, unknown> = {}) {
  return {
    device_id: "pin-1",
    serial_number: "PIN001",
    firmware_version: "1.4.2",
    os_version: "CosmOS 1.4",
    battery_percent: 84,
    battery_charging: false,
    reported_at_epoch: Math.floor(Date.now() / 1000) - 60,
    wifi_networks: [],
    ...overrides,
  };
}

function makePairedPins(paired: boolean) {
  return {
    devices: paired
      ? [{ deviceId: "pin-1", pairedAt: 1700000000, blocked: false, blockedAt: null }]
      : [],
    unpairedBlocked: [],
  };
}

describe("NavMenu", () => {
  it("stays quiet while closed and fetches Pin status only once opened", async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === "/api/devices/status") {
        return Response.json({
          state: "live",
          devices: [makeDeviceStatus()],
        });
      }
      if (url === "/api/devices/pair") {
        return Response.json(makePairedPins(true));
      }
      return Response.json({ authenticated: true, operator: false });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderMenu();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("account-menu-button"));

    // Identity header with name, email, and initials monogram linking to Name & profile.
    const profileLink = screen.getByRole("link", { name: /Anders Madsen/i });
    expect(profileLink).toHaveAttribute("href", "/settings/account/details");
    expect(profileLink).toHaveTextContent("anders@example.test");
    expect(profileLink).toHaveTextContent("AM");

    // Live online Pin card.
    const pinLink = await screen.findByRole("link", { name: /My Ai Pin/i });
    expect(pinLink).toHaveAttribute("href", "/settings/account/devices");
    await waitFor(() => expect(pinLink).toHaveTextContent("Online · 84%"));

    // Everyday shortcuts and versioned About link.
    expect(screen.getByRole("link", { name: /^Settings$/i })).toHaveAttribute("href", "/settings");
    expect(screen.getByRole("link", { name: /Assistant & voice/i })).toHaveAttribute(
      "href",
      "/settings/account/services",
    );
    expect(screen.getByRole("link", { name: /^Music$/i })).toHaveAttribute(
      "href",
      "/settings/account/music",
    );
    expect(screen.getByRole("link", { name: /Wi-Fi QR code/i })).toHaveAttribute("href", "/wifi");
    const aboutLink = screen.getByRole("link", { name: /About Center/i });
    expect(aboutLink).toHaveAttribute("href", "/settings/about");
    expect(aboutLink).toHaveTextContent("v0.3.70");

    // Non-operator never sees Software updates.
    expect(screen.queryByRole("link", { name: /Software updates/i })).not.toBeInTheDocument();

    // Sign out is a standalone button.
    expect(screen.getByRole("button", { name: /Sign out/i })).toBeInTheDocument();
  });

  it("shows honest relative last-seen text for stale Pin telemetry instead of fake charging", async () => {
    const sixtyDaysAgo = Math.floor(Date.now() / 1000) - 60 * 86400;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === "/api/devices/status") {
          return Response.json({
            state: "live",
            devices: [
              makeDeviceStatus({
                battery_percent: 100,
                battery_charging: true,
                reported_at_epoch: sixtyDaysAgo,
              }),
            ],
          });
        }
        return Response.json(makePairedPins(true));
      }),
    );

    renderMenu();
    fireEvent.click(screen.getByTestId("account-menu-button"));

    const pinLink = await screen.findByRole("link", { name: /My Ai Pin/i });
    await waitFor(() => expect(pinLink).toHaveTextContent(/Last seen/i));
    expect(pinLink).not.toHaveTextContent(/Charging/i);
    expect(pinLink).not.toHaveTextContent(/100%/);
  });

  it("offers guided Pin setup when no Pin is paired", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        if (String(input) === "/api/devices/pair") {
          return Response.json(makePairedPins(false));
        }
        return Response.json({ state: "live", devices: [] });
      }),
    );

    renderMenu({
      identity: { sub: "wearer-2", email: "solo@example.test", name: "solo@example.test", operator: false },
    });
    fireEvent.click(screen.getByTestId("account-menu-button"));

    // Email is never duplicated when name === email.
    const profileLink = screen.getByRole("link", { name: /solo@example\.test/i });
    expect(profileLink.textContent?.match(/solo@example\.test/g)?.length).toBe(1);

    const setupLink = await screen.findByRole("link", { name: /Set up your Ai Pin/i });
    expect(setupLink).toHaveAttribute("href", "/settings/pin/setup");
  });

  it("shows active model badge, operator Software updates with update pill, and active-route highlighting", async () => {
    mockPathname = "/settings/account/music";
    const client = makeClient();
    client.setQueryData(["assistant-status"], {
      assistant: true,
      speech: true,
      model: "glm-5.4",
      provider_authority: "cosmos",
      tools: [],
    });
    client.setQueryData(["center-updates"], {
      current: { version: "0.3.70", release: "abc", tag: "v0.3.70", pin: null },
      check: {
        outcome: "update-available",
        latest: { version: "0.3.71", tag: "v0.3.71", notes: null, publishedAt: null, pin: null },
      },
      autoUpdates: "on",
      lastUpdate: null,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) =>
        String(input) === "/api/devices/pair"
          ? Response.json(makePairedPins(false))
          : Response.json({ state: "live", devices: [] }),
      ),
    );

    renderMenu({
      client,
      identity: {
        sub: "op-1",
        email: "op@example.test",
        name: "Anders Madsen",
        operator: true,
      },
    });
    fireEvent.click(screen.getByTestId("account-menu-button"));

    // Active model badge on Assistant & voice.
    const assistantLink = screen.getByRole("link", { name: /Assistant & voice/i });
    expect(assistantLink).toHaveTextContent("glm-5.4");

    // Operator sees Software updates with Update badge.
    const updatesLink = screen.getByRole("link", { name: /Software updates/i });
    expect(updatesLink).toHaveAttribute("href", "/settings/updates");
    expect(updatesLink).toHaveTextContent("Update");

    // Music is marked aria-current="page", while top-level Settings is NOT double-highlighted.
    expect(screen.getByRole("link", { name: /^Music$/i })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: /^Settings$/i })).not.toHaveAttribute("aria-current");
  });

  it("supports arrow-key navigation, Escape focus restoration, and route-change dismissal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ state: "live", devices: [] })),
    );

    const { rerender, client } = renderMenu();
    const trigger = screen.getByTestId("account-menu-button");
    fireEvent.click(trigger);

    const nav = screen.getByRole("navigation", { name: "Account" });
    const items = Array.from(nav.querySelectorAll<HTMLElement>("a, button"));
    expect(items.length).toBeGreaterThanOrEqual(7);

    // ArrowDown moves focus cleanly across items.
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(document, { key: "End" });
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.keyDown(document, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);

    // Escape closes and restores focus to trigger.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("navigation", { name: "Account" })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);

    // Reopen and verify pathname change closes it automatically.
    fireEvent.click(trigger);
    expect(screen.getByRole("navigation", { name: "Account" })).toBeInTheDocument();
    mockPathname = "/notes";
    rerender(
      <QueryClientProvider client={client}>
        <SessionIdentityContext.Provider
          value={{ sub: "wearer-1", email: "anders@example.test", name: "Anders Madsen", operator: false }}
        >
          <CenterRuntimeVersionContext.Provider value="v0.3.70">
            <NavMenu />
          </CenterRuntimeVersionContext.Provider>
        </SessionIdentityContext.Provider>
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("navigation", { name: "Account" })).not.toBeInTheDocument();
  });
});
