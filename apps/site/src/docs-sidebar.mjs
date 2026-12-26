// The docs menu. The agent-readable files list the guides in this order too.
export const sidebar = [
  {
    label: "Start here",
    items: [
      { label: "Overview", slug: "docs" },
      "docs/right-for-you",
      "docs/installation",
    ],
  },
  {
    label: "Set up",
    items: [
      "docs/remote-access",
      "docs/reverse-proxy",
      "docs/windows-server",
      "docs/configuration",
      "docs/single-sign-on",
    ],
  },
  {
    label: "Use it",
    items: [
      "docs/using-the-drive",
      "docs/search",
      "docs/open-and-edit",
      "docs/sharing-files",
      "docs/desktop-app",
      "docs/signing-in",
      "docs/api-keys",
    ],
  },
  {
    label: "Look after it",
    items: [
      "docs/user-management",
      "docs/updating",
      "docs/backup-and-restore",
      "docs/copy-by-hand",
    ],
  },
  {
    label: "Fix it",
    items: ["docs/troubleshooting", "docs/storage-check"],
  },
];
