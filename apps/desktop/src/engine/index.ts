/// <reference types="electron" />
import { mkdirSync } from "node:fs";
import path from "node:path";

import watcher from "@parcel/watcher";

import type { EngineCommand, EngineEvent } from "../shared/types";
import { SyncEngine } from "./engine";
import { SYNC_LOG_NAME, createSyncLog } from "./log";

/**
 * The sync engine's own process: plain Node, started by the main process as
 * an Electron utility process, so a busy sync never stalls the tray.
 */
const port = process.parentPort;
const emit = (event: EngineEvent) => port.postMessage(event);

let nextRequest = 0;
const waiting = new Map<number, (error: string | null) => void>();

// The main process passes the data folder, which outlives every engine run.
const [dataDir, version] = process.argv.slice(-2);
mkdirSync(dataDir, { recursive: true });

let token: string | undefined;
const log = createSyncLog(
  path.join(dataDir, SYNC_LOG_NAME),
  version,
  () => token,
);
// Includes a database that can't open or upgrade. The main process restarts us.
process.on("uncaughtException", (error) => {
  log("sync engine crashed", error);
  process.exit(1);
});

// A timer that fires late means this process was too busy to send anything.
let lastTick = Date.now();
setInterval(() => {
  const late = Date.now() - lastTick - 1000;
  if (late > 2000) log("sync engine was busy", `${Math.round(late / 1000)} s`);
  lastTick = Date.now();
}, 1000).unref();

const engine = new SyncEngine(
  {
    emit,
    log,
    // Electron's shell.trashItem only exists in the main process.
    trash: (file) =>
      new Promise((resolve, reject) => {
        const requestId = (nextRequest += 1);
        waiting.set(requestId, (error) =>
          error ? reject(new Error(error)) : resolve(),
        );
        emit({ type: "trash", requestId, path: file });
      }),
    watch: async (dir, onChange) => {
      const subscription = await watcher.subscribe(dir, (error) => {
        if (!error) onChange();
      });
      return () => void subscription.unsubscribe();
    },
  },
  dataDir,
);

const report = (error: unknown) => {
  log("running a command", error);
  emit({
    type: "notify",
    title: "Sync needs you",
    body: error instanceof Error ? error.message : String(error),
  });
};

// One branch per command.
// fallow-ignore-next-line complexity
port.on("message", ({ data }: { data: EngineCommand }) => {
  switch (data.type) {
    case "configure":
      token = data.config.token;
      engine.configure(data.config).catch(report);
      return;
    case "sync-now":
      engine.request();
      return;
    case "resolve-conflict":
      engine.resolveConflict(data.id, data.choice).catch(report);
      return;
    case "resolve-pair":
      engine.resolvePair(data.pairId, data.choice).catch(report);
      return;
    case "open":
      void engine
        .open(data.fileId)
        .catch((error: unknown) => {
          log("opening a file", error);
          return { error: "Something went wrong. The sync log says what." };
        })
        .then((answer) =>
          emit({ type: "answer", requestId: data.requestId, answer }),
        );
      return;
    case "close-opened":
      engine
        .closeOpened(data.before)
        .then((answer) =>
          emit({ type: "answer", requestId: data.requestId, answer }),
        )
        .catch(report);
      return;
    case "opened-info":
      engine
        .openedInfo()
        .then((answer) =>
          emit({ type: "answer", requestId: data.requestId, answer }),
        )
        .catch(report);
      return;
    case "reopen":
      engine.reopen(data.ids).catch(report);
      return;
    case "trashed":
      waiting.get(data.requestId)?.(data.error);
      waiting.delete(data.requestId);
      return;
    case "stop":
      void engine
        .stop({ cancelUploads: data.cancelUploads })
        .finally(() => process.exit(0));
      return;
  }
});
