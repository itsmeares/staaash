import { useEffect, useRef } from "react";

import { isDemo } from "@/lib/demo";
import { createFolderUploadSelection } from "@/lib/transfers/folder-upload";
import { readFormFiles } from "@/lib/transfers/form-files";
import type { TransferStore } from "@/lib/transfers/transfer-list";
import { toast } from "@staaash/ui/components/toast";

import { chooseMoveDestination } from "./move-dialog";
import { useTransferContext, type Upload } from "./transfer-context";

// Also in public/from-phone-worker.js, which fills it.
const KEPT = "from-phone";

/** Someone else may sign in next, so nothing stays behind for them. */
export const forgetFilesFromPhone = () => {
  if ("caches" in window) void caches.delete(KEPT);
};

/** Resolves once every file is sent or off the list. Retry needs the rest. */
const untilSent = (uploads: TransferStore<Upload>, files: File[]) =>
  new Promise<void>((resolve) => {
    const ours = new Set(files);
    const check = () => {
      const left = uploads
        .get()
        .some(({ file, status }) => ours.has(file) && status !== "sent");
      if (left) return;
      stop();
      resolve();
    };
    const stop = uploads.subscribe(check);
    check();
  });

/**
 * Asks where to save the files that came from a phone's Share button. They
 * stay in the browser until they are sent, so closing the app halfway only
 * means it asks again the next time.
 */
export function FromPhone() {
  const { uploads, beginUpload } = useTransferContext();
  const begin = useRef(beginUpload);
  begin.current = beginUpload;

  useEffect(() => {
    // Browsers have these only over HTTPS or on localhost. The public demo
    // has a worker of its own and can't be installed.
    if (isDemo || !navigator.serviceWorker || !navigator.locks) return;
    navigator.serviceWorker
      .register("/from-phone-worker.js", { scope: "/from-phone" })
      .catch(() => undefined);

    const save = async (kept: Cache, key: Request, asked: () => void) => {
      const response = await kept.match(key);
      if (!response) return;
      const files = await readFormFiles(
        await response.blob(),
        response.headers.get("content-type") ?? "",
        // The same each time, so a large upload carries on where it stopped.
        Date.parse(response.headers.get("last-modified") ?? "") || 0,
      );
      if (files.length === 0) {
        toast.error("The files didn't arrive. Share them again.");
      } else {
        const folder = await chooseMoveDestination(
          files.map(({ name }, id) => ({ id: `${id}`, kind: "file", name })),
          { action: "Save" },
        );
        asked();
        if (folder) {
          const hasRoom = await begin.current(
            folder.id,
            "",
            createFolderUploadSelection(files),
            folder.name,
          );
          if (!hasRoom) return;
          await untilSent(uploads, files);
        }
      }
      await kept.delete(key);
    };

    void (async () => {
      const kept = await caches.open(KEPT);
      for (const key of await kept.keys()) {
        // One question at a time. The lock is held until the files are sent,
        // so another tab doesn't ask about them too.
        await new Promise<void>((asked) => {
          navigator.locks
            .request(key.url, { ifAvailable: true }, (lock) =>
              lock ? save(kept, key, asked) : undefined,
            )
            .catch(() =>
              toast.error("Those files couldn't be read. Share them again."),
            )
            .finally(asked);
        });
      }
    })().catch(() => undefined);
  }, [uploads]);

  return null;
}
