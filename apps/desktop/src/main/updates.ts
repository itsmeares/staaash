import { existsSync } from "node:fs";
import { app, shell } from "electron";
import electronUpdater from "electron-updater";

import { newestRelease, newerRelease } from "../shared/version";

const RELEASES = "https://github.com/itsmeares/staaash/releases";
const CHECK_MS = 6 * 60 * 60_000;

export type UpdateState = { version: string; ready: boolean; manual: boolean };
export type UpdateCheck = "found" | "current" | "failed";
type Release = Parameters<typeof newestRelease>[0][number];

/**
 * Windows and Linux update themselves from GitHub releases. macOS updates
 * need a signed app, which Staaash does not have, so the Mac app only says
 * a new version exists and opens the download page.
 */
export const startUpdates = (
  onChange: (update: UpdateState | null) => void,
  releaseCandidates: boolean,
  onAppImageMoved: (file: string) => void = () => {},
) => {
  if (!app.isPackaged)
    return {
      install: async () => {},
      installAlone: null,
      check: async (): Promise<UpdateCheck> => "current",
      firstCheck: Promise.resolve(),
      setReleaseCandidates: (_on: boolean) => {},
    };
  const manual = process.platform === "darwin";
  let includeCandidates = releaseCandidates;
  let latest: string | null = null;
  const openReleasePage = () =>
    shell.openExternal(latest ? `${RELEASES}/tag/v${latest}` : RELEASES);
  /** Leaving candidates drops a candidate already found, so the channel wins. */
  const dropCandidate = () => {
    if (!latest?.includes("-")) return;
    latest = null;
    onChange(null);
  };

  /** Throws when GitHub cannot be reached. */
  const newestOnGitHub = async () => {
    // The list's first page always holds the newest release, but a long
    // run of candidates can push every stable one past it.
    const response = await fetch(
      `https://api.github.com/repos/itsmeares/staaash/releases${includeCandidates ? "" : "/latest"}`,
      { headers: { accept: "application/vnd.github+json" } },
    );
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    const body = (await response.json()) as Release | Release[];
    return newestRelease(
      Array.isArray(body) ? body : [body],
      includeCandidates,
    );
  };

  if (manual) {
    const check = async (): Promise<UpdateCheck> => {
      try {
        const version = await newestOnGitHub();
        if (!version || !newerRelease(version, app.getVersion()))
          return "current";
        latest = version;
        onChange({ version, ready: true, manual });
        return "found";
      } catch {
        return "failed";
      }
    };
    void check();
    setInterval(check, CHECK_MS);
    return {
      install: openReleasePage,
      installAlone: null,
      check,
      firstCheck: Promise.resolve(),
      setReleaseCandidates: (on: boolean) => {
        includeCandidates = on;
        if (!on) dropCandidate();
        void check();
      },
    };
  }

  const { autoUpdater } = electronUpdater;
  // Windows ends the installer when it shuts down right after a quit, and that
  // can leave no app behind. There the update installs at the next start.
  const installOnQuit = process.platform !== "win32";
  autoUpdater.autoInstallOnAppQuit = installOnQuit;
  // What quitting installs, which can differ from the version on offer.
  let downloaded: string | null = null;
  let downloadedFile = "";
  // A candidate found before the channel changed can still finish later.
  const unwanted = (version: string) =>
    version.includes("-") && !includeCandidates;
  autoUpdater.on("update-available", (info) => {
    if (unwanted(info.version)) return;
    latest = info.version;
    onChange({ version: info.version, ready: false, manual });
  });
  autoUpdater.on("update-downloaded", (info) => {
    downloaded = info.version;
    downloadedFile = info.downloadedFile;
    // Decided here, not when the check started, since the channel may change.
    autoUpdater.autoInstallOnAppQuit = installOnQuit && !unwanted(info.version);
    if (unwanted(info.version)) return;
    latest = info.version;
    onChange({ version: info.version, ready: true, manual });
  });
  autoUpdater.on("appimage-filename-updated", onAppImageMoved);
  let failed = false;
  autoUpdater.on("error", () => {
    // Offline or no release for this platform yet; the next check retries.
    failed = true;
  });
  let downloading: Promise<unknown> | undefined;
  const check = async (): Promise<UpdateCheck> => {
    try {
      // With prereleases on, electron-updater only accepts releases tagged
      // like the install (rc), so a candidate would never see its stable
      // release. Pick the newest release here and turn prereleases on only
      // when that release is a candidate.
      autoUpdater.allowPrerelease =
        includeCandidates && Boolean((await newestOnGitHub())?.includes("-"));
      const result = await autoUpdater.checkForUpdates();
      downloading = result?.downloadPromise?.catch(() => {});
      return result?.isUpdateAvailable ? "found" : "current";
    } catch {
      return "failed";
    }
  };
  const firstCheck = check().then(() => downloading);
  setInterval(check, CHECK_MS);
  return {
    // Before a download is ready there is nothing to install, so the page
    // gives the new version now instead of a button that does nothing.
    install: async () =>
      downloaded && !unwanted(downloaded)
        ? autoUpdater.quitAndInstall()
        : openReleasePage(),
    /**
     * Installs the downloaded update and starts the app again, with no click.
     * False when it could not. DEB and RPM ask for a password, which must not
     * appear out of nowhere, so they have none.
     */
    installAlone:
      process.platform === "win32" || process.env.APPIMAGE
        ? async (silent: boolean) => {
            // Antivirus may have taken it. The AppImage updater would delete
            // the running app before it noticed.
            if (!existsSync(downloadedFile)) return false;
            failed = false;
            // An install the updater refuses ends without asking to quit.
            let quits = false;
            // Windows reports an installer that cannot start only after this
            // call, just before the updater quits the app all the same.
            const stayOpen = (event: Electron.Event) => {
              quits = true;
              if (failed) event.preventDefault();
            };
            app.on("before-quit", stayOpen);
            autoUpdater.quitAndInstall(silent, true);
            await new Promise((resolve) => setImmediate(resolve));
            app.off("before-quit", stayOpen);
            // It still counts the failed install as running. Asking again
            // starts nothing and clears that, so the next one can start.
            if (quits && failed) autoUpdater.quitAndInstall(silent, true);
            return quits && !failed;
          }
        : null,
    check,
    /** Settles once the check at start is done, with anything it downloads. */
    firstCheck,
    setReleaseCandidates: (on: boolean) => {
      includeCandidates = on;
      if (!on) dropCandidate();
      // The downloaded candidate stays on disk; it just must not install.
      if (!on && downloaded?.includes("-"))
        autoUpdater.autoInstallOnAppQuit = false;
      void check();
    },
  };
};
