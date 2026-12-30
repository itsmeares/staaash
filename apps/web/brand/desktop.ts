import type { Page } from "@playwright/test";
import type { AppState, DesktopApi } from "../../desktop/src/shared/types";

/** The desktop app's window, served by the brand config's second server. */
export const desktopURL = `http://127.0.0.1:${process.env.STAAASH_DESKTOP_UI_PORT}/`;

const MB = 1024 ** 2;

/**
 * Stands in for the desktop app's main process, so the real window shows the
 * demo household mid-sync. Only the desktop server's frames get it.
 */
export async function showDesktop(page: Page) {
  await page.addInitScript(
    ({ port, MB }) => {
      if (location.port !== port) return;
      const minutes = (count: number) => Date.now() - count * 60_000;
      const pair = (id: string, remoteLabel: string, folder: string) => ({
        id,
        localPath: `C:\\Users\\Jesse\\Staaash\\${folder}`,
        remoteFolderId: id,
        remoteLabel,
        mode: "two-way" as const,
      });
      const state: AppState = {
        appVersion: "2.0.0",
        signedIn: true,
        avatarUrl: null,
        serverVersion: "2.0.0",
        versionProblem: null,
        update: null,
        settings: {
          serverUrl: "https://drive.devries.home",
          email: "jesse@devries.home",
          deviceName: "Jesse's laptop",
          pairs: [
            pair("renovation", "Home renovation", "Home renovation"),
            pair("photos", "Photos", "Photos"),
            pair("documents", "Documents", "Documents"),
            pair("music", "Music", "Music"),
          ],
          ignore: [],
          minFreeBytes: 1024 * MB,
          uploadLimitKBps: null,
          downloadLimitKBps: null,
          pausedUntil: null,
          startAtLogin: true,
          setupSkipped: false,
          updateChannel: "auto",
          updateTried: null,
          confirmStopSync: true,
          hiddenLinks: 0,
          filesAtOnce: 4,
          theme: "system",
          openFilesPath: null,
          openFilesMove: null,
          filesRootId: "files",
        },
        status: {
          state: "syncing",
          needsReview: false,
          uploadSpeed: 18 * MB,
          uploadRemainingBytes: 214 * MB,
          pendingFiles: 23,
          pendingBytes: 214 * MB,
          movedBytes: 296 * MB,
          uncheckedFolders: 0,
          waitingFiles: { next: [], biggest: [] },
          fileCount: 1284,
          conflicts: [],
          issues: [],
          links: [],
          folderSizes: {},
          activity: (
            [
              ["renovation", "Kitchen walkthrough.mp4", "up", 148, 98, 0],
              ["renovation", "Attic room.jpg", "up", 4.1, 1.2, 0],
              ["renovation", "Sage paint.jpg", "up", 3.8, 3.8, 1],
              ["renovation", "Study window.jpg", "up", 4.4, 4.4, 1],
              ["documents", "Mortgage statement 2026.pdf", "down", 0.6, 0.6, 4],
              ["music", "Piano practice.m4a", "down", 7.2, 7.2, 12],
              ["photos", "Lisbon 2026/IMG_4255.jpg", "up", 4.1, 4.1, 26],
            ] as const
          ).map(([pairId, rel, direction, size, done, minutesAgo]) => ({
            pairId,
            rel,
            direction,
            state: done < size ? ("active" as const) : ("done" as const),
            bytes: size * MB,
            doneBytes: done * MB,
            at: minutes(minutesAgo),
          })),
        },
      };
      const done = async () => {};
      const openFiles = {
        folder:
          "C:\\Users\\Jesse\\AppData\\Roaming\\Staaash\\Open files\\jesse@devries.home (drive.devries.home)",
        bytes: 6.4 * MB,
        files: 3,
        unsent: 0,
      };
      const api: DesktopApi = {
        getState: async () => state,
        onState: () => () => {},
        connect: async () => ({ error: null }),
        refreshProfile: done,
        serverFolders: async () => ({ error: "Not in the brand kit." }),
        chooseFolder: async () => null,
        folderWarning: async () => null,
        localFolders: async () => [],
        createServerFolder: async () => ({ error: "Not in the brand kit." }),
        savePairs: async () => ({ error: null }),
        editPair: async () => ({ error: null }),
        updateSettings: done,
        pause: done,
        openStaaash: async () => ({ error: null }),
        openFolder: done,
        openSyncLog: done,
        openFilesInfo: async () => openFiles,
        showOpenFiles: done,
        moveOpenFiles: async () => null,
        clearOpenFiles: async () => openFiles,
        syncNow: done,
        resolveConflict: done,
        resolvePair: done,
        takeCommand: async () => null,
        onCommand: () => () => {},
        onDriveTheme: () => () => {},
        installUpdate: done,
        checkForUpdates: async () => "current",
        signOut: done,
      };
      Object.assign(window, { staaash: api });
    },
    { port: process.env.STAAASH_DESKTOP_UI_PORT!, MB },
  );
}
