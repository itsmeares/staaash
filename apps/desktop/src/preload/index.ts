import { contextBridge, ipcRenderer } from "electron";

import type { AppState, DesktopApi } from "../shared/types";

/** Each call is one IPC message the main process answers. */
const call =
  (channel: string) =>
  (...args: unknown[]) =>
    ipcRenderer.invoke(channel, ...args);

const api: DesktopApi = {
  getState: call("get-state") as DesktopApi["getState"],
  onState: (listener) => {
    const handler = (_event: unknown, state: AppState) => listener(state);
    ipcRenderer.on("state", handler);
    return () => ipcRenderer.off("state", handler);
  },
  connect: call("connect") as DesktopApi["connect"],
  refreshProfile: call("refresh-profile") as DesktopApi["refreshProfile"],
  serverFolders: call("server-folders") as DesktopApi["serverFolders"],
  chooseFolder: call("choose-folder") as DesktopApi["chooseFolder"],
  folderWarning: call("folder-warning") as DesktopApi["folderWarning"],
  localFolders: call("local-folders") as DesktopApi["localFolders"],
  createServerFolder: call(
    "create-server-folder",
  ) as DesktopApi["createServerFolder"],
  savePairs: call("save-pairs") as DesktopApi["savePairs"],
  editPair: call("edit-pair") as DesktopApi["editPair"],
  updateSettings: call("update-settings") as DesktopApi["updateSettings"],
  pause: call("pause") as DesktopApi["pause"],
  openStaaash: call("open-staaash") as DesktopApi["openStaaash"],
  openFolder: call("open-folder") as DesktopApi["openFolder"],
  openSyncLog: call("open-sync-log") as DesktopApi["openSyncLog"],
  syncNow: call("sync-now") as DesktopApi["syncNow"],
  resolveConflict: call("resolve-conflict") as DesktopApi["resolveConflict"],
  resolvePair: call("resolve-pair") as DesktopApi["resolvePair"],
  takeCommand: call("take-command") as DesktopApi["takeCommand"],
  onCommand: (listener) => {
    const handler = () => listener();
    ipcRenderer.on("command", handler);
    return () => ipcRenderer.removeListener("command", handler);
  },
  onDriveTheme: (listener) => {
    const handler = (_event: unknown, dark: boolean) => listener(dark);
    ipcRenderer.on("drive-theme", handler);
    return () => ipcRenderer.off("drive-theme", handler);
  },
  installUpdate: call("install-update") as DesktopApi["installUpdate"],
  checkForUpdates: call("check-updates") as DesktopApi["checkForUpdates"],
  signOut: call("sign-out") as DesktopApi["signOut"],
  quit: call("quit") as DesktopApi["quit"],
  openFilesInfo: call("open-files-info") as DesktopApi["openFilesInfo"],
  showOpenFiles: call("show-open-files") as DesktopApi["showOpenFiles"],
  moveOpenFiles: call("move-open-files") as DesktopApi["moveOpenFiles"],
  clearOpenFiles: call("clear-open-files") as DesktopApi["clearOpenFiles"],
};

contextBridge.exposeInMainWorld("staaash", api);
