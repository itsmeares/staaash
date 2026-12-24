import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";

import {
  dropSession,
  readUnfinishedUploads,
  type UnfinishedUpload,
} from "@/lib/transfers/unfinished-uploads";
import { Button } from "@staaash/ui/components/button";

import { TransferCard } from "./transfer-card";
import {
  useTransferContext,
  useUploads,
  type Upload,
} from "./transfer-context";

const LOOK_AGAIN_MS = 15_000;

/** Uploads an earlier visit left unfinished, that no tab is sending now. */
function useUnfinishedUploads(uploads: Upload[]) {
  const [found, setFound] = useState<UnfinishedUpload[]>([]);
  const look = useCallback(() => setFound(readUnfinishedUploads()), []);
  useEffect(() => {
    look();
    const timer = setInterval(look, LOOK_AGAIN_MS);
    window.addEventListener("storage", look);
    return () => {
      clearInterval(timer);
      window.removeEventListener("storage", look);
    };
  }, [look, uploads.length]);
  const forget = (item: UnfinishedUpload) => {
    dropSession(item.storageKey);
    look();
  };
  // A file on the list says for itself how it went.
  const listed = new Set(uploads.map((upload) => upload.sessionKey));
  return {
    unfinished: found.filter((item) => !listed.has(item.storageKey)),
    forget,
  };
}

// The folder every upload went into, when they share one.
const sharedFolder = (uploads: Upload[]) => {
  const into = (upload: Upload) => upload.folderUploadRootId ?? upload.folderId;
  const [first] = uploads;
  const id = first && into(first);
  return id && uploads.every((upload) => into(upload) === id)
    ? { id, name: first.destination }
    : null;
};

/** The drive's own uploads and zips, in the corner over every page. */
export function Transfers() {
  const {
    zips,
    currentFilesViewFolderId,
    cancelUploads,
    retryUploads,
    clearUploads,
    dismissZip,
  } = useTransferContext();
  const uploads = useUploads((files) => files);
  const { unfinished, forget } = useUnfinishedUploads(uploads);
  const folder = sharedFolder(uploads);
  return (
    <TransferCard
      closesItself
      destination={folder?.name}
      files={uploads}
      openButton={
        folder && folder.id !== currentFilesViewFolderId ? (
          <Button
            render={
              <Link params={{ folderId: folder.id }} to="/files/f/$folderId" />
            }
            size="xs"
            variant="outline"
          >
            Open
          </Button>
        ) : null
      }
      unfinished={unfinished}
      zips={zips}
      onCancel={cancelUploads}
      onClear={clearUploads}
      onDismissZip={dismissZip}
      onForget={forget}
      onRetry={retryUploads}
    />
  );
}
