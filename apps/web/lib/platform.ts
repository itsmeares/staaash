// iPadOS reports MacIntel, and Apple keyboards use the Command key.
const APPLE_PLATFORM = /mac|iphone|ipad|ipod/i;

/** True for macOS, iOS and iPadOS, including iPad desktop mode. */
function isApplePlatform(platform: string): boolean {
  return APPLE_PLATFORM.test(platform);
}

/** The platform's label for a key written with the Mac symbols in menus. */
function keyLabel(key: string, platform: string): string {
  if (isApplePlatform(platform)) return key;
  if (key === "⌘") return "Ctrl";
  if (key === "⇧") return "Shift";
  if (key === "↵") return "Enter";
  if (key === "⌫") return "Delete";
  return key;
}

/** Formats a menu shortcut: "⌘⇧N" on Apple platforms, "Ctrl+Shift+N" elsewhere. */
function shortcutText(text: string, platform: string): string {
  const parts = text.match(/[⌘⇧]|[^⌘⇧]+/g);
  if (!parts) return text;
  return parts
    .map((part) => keyLabel(part, platform))
    .join(isApplePlatform(platform) ? "" : "+");
}

function currentPlatform(): string {
  const { userAgentData, platform, userAgent } = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };
  return userAgentData?.platform || platform || userAgent;
}

/** `keyLabel` for the browser running this page. */
export function currentKeyLabel(key: string): string {
  return keyLabel(key, currentPlatform());
}

/** `shortcutText` for the browser running this page. */
export function currentShortcutText(text: string): string {
  return shortcutText(text, currentPlatform());
}
