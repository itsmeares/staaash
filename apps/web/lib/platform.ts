// iPadOS reports MacIntel, and Apple keyboards use the Command key.
const APPLE_PLATFORM = /mac|iphone|ipad|ipod/i;

const KEY_LABELS: Record<string, string> = {
  "⌘": "Ctrl",
  "⇧": "Shift",
  "↵": "Enter",
  "⌫": "Delete",
};

/** True for macOS, iOS and iPadOS, including iPad desktop mode. */
const onApple = () => {
  const { userAgentData, platform, userAgent } = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };
  return APPLE_PLATFORM.test(userAgentData?.platform || platform || userAgent);
};

/** This computer's label for a key written with the Mac symbols in menus. */
export const currentKeyLabel = (key: string) =>
  onApple() ? key : (KEY_LABELS[key] ?? key);

/** Formats a menu shortcut: "⌘⇧N" on Apple platforms, "Ctrl+Shift+N" elsewhere. */
export const currentShortcutText = (text: string) =>
  onApple()
    ? text
    : (text.match(/[⌘⇧]|[^⌘⇧]+/g) ?? [])
        .map((key) => KEY_LABELS[key] ?? key)
        .join("+");
