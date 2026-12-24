export const PIN_GROUP = "Your Pin" as const;
export const ACCOUNT_GROUP = "Personal & account" as const;
export const PIN_ADVANCED_GROUP = "Advanced" as const;

export type SettingsGroupId =
  | typeof PIN_GROUP
  | typeof ACCOUNT_GROUP
  | typeof PIN_ADVANCED_GROUP;

/**
 * Where a setting lives and takes effect:
 * - `cloud`: saved in Cosmos and synced to your Pin automatically from anywhere.
 * - `device`: stored on the Pin itself; requires a USB or remote Pin connection.
 */
export type SettingsScope = "cloud" | "device";

export interface SettingsRoute {
  readonly title: string;
  readonly label: string;
  readonly href: string;
  readonly description: string;
  readonly scope: SettingsScope;
  readonly testid: string;
  readonly matchChildren?: boolean;
  readonly matchPaths?: readonly string[];
  readonly keywords?: readonly string[];
  readonly operatorOnly?: boolean;
}

export interface SettingsGroup {
  readonly header: SettingsGroupId;
  readonly description: string;
  readonly routes: readonly SettingsRoute[];
}

export interface SettingsPaneInfo {
  readonly title: string;
  readonly group: SettingsGroupId | "";
  readonly description?: string;
  readonly scope?: SettingsScope;
}

const OVERVIEW_SHORTCUT_HREFS: ReadonlySet<string> = new Set([
  "/settings/account/devices",
  "/settings/pin/setup",
]);

/**
 * INFERRED: Task-based Settings navigation aligned with how the Ai Pin works.
 * Everyday cloud settings (Cosmos-backed, always reachable) stay front and
 * center; device-local USB/Iroh controls and operator tools live in Advanced
 * while remaining instantly searchable by both consumer and technical names.
 */
export const SETTINGS_GROUPS: readonly SettingsGroup[] = [
  {
    header: PIN_GROUP,
    description: "How your Pin listens, plays, and connects.",
    routes: [
      {
        title: "My Ai Pin",
        label: "My Ai Pin",
        href: "/settings/account/devices",
        matchPaths: ["/settings/pin"],
        description: "Battery, connection, paired Pins, and lost mode.",
        scope: "cloud",
        testid: "menu-my-devices-link",
        keywords: ["device", "pair", "battery", "lost", "remove"],
      },
      {
        title: "Assistant & voice",
        label: "Assistant & voice",
        href: "/settings/account/services",
        description: "Models, voice, search, maps, weather, OS3, Muse, and MCP.",
        scope: "cloud",
        testid: "menu-services-link",
        keywords: ["services", "cosmos", "providers", "model", "api", "keys", "search", "maps", "speech", "weather", "azure", "google", "codex", "os3", "muse", "mcp"],
      },
      {
        title: "Pin features",
        label: "Pin features",
        href: "/settings/account/features",
        description: "Touchcode, Quick Actions, Catch Me Up, and Vision rules.",
        scope: "cloud",
        testid: "menu-features-link",
        keywords: ["controls", "behavior", "touchcode", "vision", "catch me up", "tickle", "gestures"],
      },
      {
        title: "Music",
        label: "Music",
        href: "/settings/account/music",
        description: "Connect YouTube Music, Spotify, or TIDAL.",
        scope: "cloud",
        testid: "menu-music-link",
        keywords: ["spotify", "youtube", "tidal", "playback", "streaming", "default"],
      },
      {
        title: "Wi-Fi",
        label: "Wi-Fi",
        href: "/wifi",
        description: "Create a QR code for your Pin to join a network.",
        scope: "cloud",
        testid: "menu-wifi-link",
        keywords: ["network", "qr", "internet", "wireless"],
      },
    ],
  },
  {
    header: ACCOUNT_GROUP,
    description: "Your profile, people, and privacy.",
    routes: [
      {
        title: "Contacts",
        label: "Contacts",
        href: "/settings/contacts",
        description: "Trusted callers and people synced to your Pin.",
        scope: "cloud",
        testid: "menu-contacts-link",
        keywords: ["people", "trusted", "calls", "messages", "inbound"],
      },
      {
        title: "Food & nutrition",
        label: "Food & nutrition",
        href: "/settings/food",
        description: "Daily goals and allergies. Today’s totals are on your Health page.",
        scope: "cloud",
        testid: "menu-food-link",
        keywords: ["goals", "totals", "diet", "allergies", "nutrition", "calories", "restrictions", "health"],
      },
      {
        title: "Name & profile",
        label: "Name & profile",
        href: "/settings/account/details",
        description: "What your Pin calls you and how it says your name.",
        scope: "cloud",
        testid: "menu-details-link",
        keywords: ["details", "profile", "account", "email", "pronunciation"],
      },
      {
        title: "Passcode & password",
        label: "Passcode & password",
        href: "/settings/account/security",
        description: "Your Pin’s setup passcode and your Center sign-in.",
        scope: "cloud",
        testid: "menu-passcode-link",
        keywords: ["pin", "pincode", "code", "lock", "security", "unlock", "password", "sign in"],
      },
      {
        title: "Privacy & data",
        label: "Privacy & data",
        href: "/settings/privacy",
        description: "Location consent, data sync, and account deletion.",
        scope: "cloud",
        testid: "menu-privacy-link",
        keywords: ["delete", "data", "account", "privacy", "consent", "location"],
      },
    ],
  },
  {
    header: PIN_ADVANCED_GROUP,
    description: "USB Pin maintenance, cellular, local device settings, and server controls.",
    routes: [
      {
        title: "Guided setup",
        label: "Set up a Pin",
        href: "/settings/pin/setup",
        description: "Connect your Pin over USB and follow the setup steps.",
        scope: "device",
        testid: "menu-pin-setup-link",
        keywords: ["setup", "start", "reconnect", "help", "usb", "activate"],
      },
      {
        title: "Software & updates",
        label: "Software & updates",
        href: "/settings/pin/install",
        description: "Install, update, or repair the software on your Pin.",
        scope: "device",
        testid: "menu-pin-install-link",
        keywords: ["release", "version", "update", "upgrade", "recovery", "apk", "installer"],
      },
      {
        title: "Mobile connection",
        label: "Mobile connection",
        href: "/settings/pin/esim",
        description: "Cellular service, number, and eSIM profiles on your Pin.",
        scope: "device",
        testid: "menu-pin-esim-link",
        keywords: ["cellular", "mobile", "network", "sim", "esim", "lte", "carrier"],
      },
      {
        title: "Fitness",
        label: "Fitness",
        href: "/settings/pin/fitness",
        description: "Local workout sessions stored on your Pin.",
        scope: "device",
        testid: "menu-pin-fitness-link",
        keywords: ["health", "steps", "activity", "exercise", "workouts"],
      },
      {
        title: "Companion app",
        label: "Companion app",
        href: "/settings/pin/companion",
        description: "Pair the Luma phone app with your Pin over Bluetooth.",
        scope: "device",
        testid: "menu-pin-companion-link",
        keywords: ["phone", "iphone", "ios", "bluetooth", "ble", "pair", "qr", "app"],
      },
      {
        title: "Pin local settings",
        label: "Pin local settings",
        href: "/settings/pin/server",
        description: "On-device display name, weather card unit, and local Wi-Fi API.",
        scope: "device",
        testid: "menu-pin-server-link",
        keywords: ["connection settings", "pin server", "backend", "address", "certificate", "port", "remote", "iroh", "temperature", "fahrenheit", "celsius", "units", "weather"],
      },
      {
        title: "Experimental features",
        label: "Experimental features",
        href: "/settings/pin/flags",
        description: "On-device Android feature gates for this Pin.",
        scope: "device",
        testid: "menu-pin-flags-link",
        keywords: ["device flags", "features", "developer", "experimental"],
      },
      {
        title: "Help & diagnostics",
        label: "Help & diagnostics",
        href: "/settings/pin/diagnostics",
        description: "Cosmos server health, installed Pin software, and device logs.",
        scope: "cloud",
        testid: "menu-pin-diagnostics-link",
        keywords: ["support", "errors", "debug", "logs", "troubleshoot", "cosmos", "health"],
      },
      {
        title: "Connect to your server",
        label: "Connect to your server",
        href: "/settings/pin/provision",
        description: "Pair a Pin with your account and connect it to this Luma.",
        scope: "device",
        testid: "menu-pin-provision-link",
        keywords: ["provisioning", "activate", "enroll", "operator", "credential", "cosmos", "identity"],
        operatorOnly: true,
      },
      {
        title: "Software updates",
        label: "Software updates",
        href: "/settings/updates",
        description: "The Luma release running on your server and what is new.",
        scope: "cloud",
        testid: "menu-updates-link",
        keywords: ["update", "upgrade", "release", "version", "server", "automatic", "notes"],
        operatorOnly: true,
      },
      {
        title: "About Center",
        label: "About Center",
        href: "/settings/about",
        description: "The version of Luma running your Center.",
        scope: "cloud",
        testid: "menu-about-link",
        keywords: ["version", "release"],
      },
    ],
  },
] as const;

export const SETTINGS_ROUTES: readonly SettingsRoute[] = SETTINGS_GROUPS.flatMap((group) => group.routes);

export function settingsGroupsFor(operator: boolean): readonly SettingsGroup[] {
  return SETTINGS_GROUPS
    .map((group) => ({
      ...group,
      routes: group.routes.filter((route) => !route.operatorOnly || operator),
    }))
    .filter((group) => group.routes.length > 0);
}

const FLOW_PANES: Readonly<Record<string, SettingsPaneInfo>> = {
  "/settings": { title: "Settings", group: "" },
  "/settings/pin": {
    title: "Connect your Pin",
    group: PIN_GROUP,
    description: "Inspect and configure your connected Ai Pin over USB or remote link.",
    scope: "device",
  },
};

export function routeIsActive(pathname: string, route: SettingsRoute): boolean {
  return (
    pathname === route.href ||
    Boolean(route.matchPaths?.includes(pathname)) ||
    Boolean(route.matchChildren && pathname.startsWith(`${route.href}/`))
  );
}

export function resolveSettingsPane(pathname: string): SettingsPaneInfo {
  const flow = FLOW_PANES[pathname];
  if (flow) return flow;
  for (const group of SETTINGS_GROUPS) {
    const route = group.routes.find((candidate) => routeIsActive(pathname, candidate));
    if (route) {
      return {
        title: route.title,
        group: group.header,
        description: route.description,
        scope: route.scope,
      };
    }
  }
  return { title: "Settings", group: "" };
}

export function routeMatchesSearch(route: SettingsRoute, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;
  const words = trimmed.toLocaleLowerCase().split(/\s+/u);
  const haystack = [route.label, route.title, route.description, ...(route.keywords ?? [])]
    .join(" ")
    .toLocaleLowerCase();
  return words.every((word) => haystack.includes(word));
}

export function filterSettingsGroups(
  groups: readonly SettingsGroup[],
  query: string,
  options: { readonly excludeOverviewShortcuts?: boolean } = {},
): readonly SettingsGroup[] {
  const searching = query.trim().length > 0;
  return groups
    .map((group) => ({
      ...group,
      routes: group.routes.filter(
        (route) =>
          routeMatchesSearch(route, query) &&
          (searching || !options.excludeOverviewShortcuts || !OVERVIEW_SHORTCUT_HREFS.has(route.href)),
      ),
    }))
    .filter((group) => group.routes.length > 0);
}
