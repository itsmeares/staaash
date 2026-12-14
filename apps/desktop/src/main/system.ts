import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { app } from "electron";

const home = os.homedir();

// xdg-open on desktops it does not know (Hyprland, Sway, i3) keeps the quotes
// when it reads the program name, so only a path that needs quotes gets them.
// Inside quotes the spec escapes " ` $ \ with a backslash, and the file then
// doubles every backslash, so " is written \\" and \ is written \\\\.
const execPath = (file: string) =>
  /^[\w/.-]+$/.test(file)
    ? file
    : `"${file
        .replace(/["`$\\]/g, (c) => (c === "\\" ? "\\\\\\\\" : `\\\\${c}`))
        .replace(/%/g, "%%")}"`;

// The menu entry also opens staaash:// links from the web drive; autostart
// passes --hidden instead.
const desktopEntry = (exec: string, extra = "") => `[Desktop Entry]
Type=Application
Name=Staaash
Comment=Sync files with your Staaash drive
Exec=${execPath(exec)}${extra || " %u"}
Icon=staaash
Terminal=false
Categories=Network;FileTransfer;
${extra ? "X-GNOME-Autostart-enabled=true\n" : "MimeType=x-scheme-handler/staaash;\n"}`;

const autostartEntry = path.join(
  home,
  ".config",
  "autostart",
  "staaash.desktop",
);
const menuEntry = path.join(
  home,
  ".local",
  "share",
  "applications",
  "staaash.desktop",
);

/**
 * An update that installs as the app quits saves the new AppImage under its
 * new name and removes the old file. Nothing starts afterwards to rewrite the
 * entries, so they move here, before the process ends.
 */
export const pointLinuxEntriesAt = (appImage: string) => {
  for (const [file, extra] of [
    [menuEntry, ""],
    [autostartEntry, " --hidden"],
  ]) {
    if (existsSync(file)) writeFileSync(file, desktopEntry(appImage, extra));
  }
};

/** Linux autostart is a desktop file; Windows and macOS have a setting. */
export const setStartAtLogin = async (enabled: boolean) => {
  if (!app.isPackaged) return;
  if (process.platform !== "linux") {
    // Windows passes the flag; macOS reports wasOpenedAtLogin instead.
    app.setLoginItemSettings({ openAtLogin: enabled, args: ["--hidden"] });
    return;
  }
  const file = autostartEntry;
  if (!enabled) {
    await rm(file, { force: true });
    return;
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    desktopEntry(process.env.APPIMAGE ?? process.execPath, " --hidden"),
  );
};

/**
 * An AppImage has no installer, so it adds its own menu entry and icon on
 * first run, pointing at wherever the AppImage file now lives.
 */
export const installLinuxMenuEntry = async () => {
  const appImage = process.env.APPIMAGE;
  if (process.platform !== "linux" || !appImage) return;
  const share = path.join(home, ".local", "share");
  const icon = path.join(
    share,
    "icons",
    "hicolor",
    "512x512",
    "apps",
    "staaash.png",
  );
  await mkdir(path.dirname(icon), { recursive: true });
  await writeFile(
    icon,
    readFileSync(path.join(process.resourcesPath, "icon.png")),
  );
  await mkdir(path.dirname(menuEntry), { recursive: true });
  await writeFile(menuEntry, desktopEntry(appImage));
};

/**
 * Before 2.2 the Windows app cached updates in desktop-updater. The installer
 * that moves the app clears that folder but cannot delete itself while it
 * runs, so the app removes it after starting. Only Staaash's own file names go.
 */
export const removeOldUpdateCache = async () => {
  const local = process.env.LOCALAPPDATA;
  if (process.platform !== "win32" || !local) return;
  const cache = path.join(local, "desktop-updater");
  const pending = path.join(cache, "pending");
  const names = await readdir(pending).catch(() => []);
  for (const name of names.filter((it) => it.startsWith("Staaash-Desktop-")))
    await rm(path.join(pending, name), { force: true });
  // rmdir only removes empty folders, so anything else in them stays.
  await rmdir(pending).catch(() => {});
  await rmdir(cache).catch(() => {});
};

/** Folders other sync apps own. Two sync apps on one folder fight. */
const otherSyncRoots = () => {
  const roots: { name: string; path: string }[] = [];
  const add = (name: string, folder: string | undefined) => {
    if (folder) roots.push({ name, path: path.resolve(folder) });
  };
  add("OneDrive", process.env.OneDrive);
  add("OneDrive", process.env.OneDriveConsumer);
  add("OneDrive", process.env.OneDriveCommercial);
  add("iCloud Drive", path.join(home, "Library", "Mobile Documents"));
  if (
    process.platform === "darwin" &&
    existsSync(
      path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs"),
    )
  ) {
    // iCloud's "Desktop & Documents Folders" option syncs these two.
    add(
      "iCloud Drive (if Desktop & Documents sync is on)",
      path.join(home, "Desktop"),
    );
    add(
      "iCloud Drive (if Desktop & Documents sync is on)",
      path.join(home, "Documents"),
    );
  }
  try {
    const info = JSON.parse(
      readFileSync(path.join(home, ".dropbox", "info.json"), "utf8"),
    ) as Record<string, { path?: string }>;
    for (const account of Object.values(info)) add("Dropbox", account.path);
  } catch {
    // No Dropbox here.
  }
  add("A cloud storage app", path.join(home, "Library", "CloudStorage"));
  add("Google Drive", path.join(home, "Google Drive"));
  add("Google Drive", path.join(home, "My Drive"));
  return roots;
};

const contains = (folder: string, child: string) => {
  const relative = path.relative(folder, child);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
};

/** A warning when the folder sits inside, or holds, another app's synced folder. */
export const otherSyncAppWarning = (localPath: string) => {
  const target = path.resolve(localPath);
  const hit = otherSyncRoots().find(
    (root) => contains(root.path, target) || contains(target, root.path),
  );
  return hit
    ? `${hit.name} may already sync this folder. Two sync apps on one folder can make duplicate copies.`
    : null;
};

export const foldersOverlap = (a: string, b: string) =>
  contains(path.resolve(a), path.resolve(b)) ||
  contains(path.resolve(b), path.resolve(a));
