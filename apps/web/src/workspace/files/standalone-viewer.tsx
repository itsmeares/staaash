import { useNavigate, useRouterState } from "@tanstack/react-router";
import { toast } from "@staaash/ui/components/toast";
import { loadViewerBatch } from "../list-actions";
import { canOpenOnComputer, openOnComputer } from "../open-on-computer";
import { useCoarsePointer } from "../use-coarse-pointer";
import { useCallback, useEffect, useState } from "react";

import {
  MediaViewer,
  type ViewerFile,
} from "@/components/file-list/media-viewer";

/** The viewer on its own page, for links and refresh. */
export function StandaloneViewer({
  files,
  start,
  total,
  folderId,
  fileId,
  backHref,
}: {
  files: ViewerFile[];
  start: number;
  total: number;
  folderId: string;
  fileId: string;
  backHref: string;
}) {
  const navigate = useNavigate();
  const isCoarsePointer = useCoarsePointer();
  // Read once and dropped from history, so a reload or Back opens the viewer, not the editor.
  const routedEditId = useRouterState({
    select: (state) => state.location.state.editFileId,
  });
  const [editFileId] = useState(routedEditId);
  useEffect(() => {
    if (routedEditId)
      void navigate({
        to: ".",
        search: true,
        replace: true,
        state: (prev) => ({ ...prev, editFileId: undefined }),
      });
  }, [navigate, routedEditId]);
  const viewHref = (id: string) =>
    `${backHref.startsWith("/locked") ? "/locked" : "/files"}/view/${id}`;
  const index = Math.max(
    0,
    files.findIndex((file) => file.id === fileId),
  );
  const load = useCallback(
    async (offset: number) => (await loadViewerBatch(folderId, offset)).files,
    [folderId],
  );
  return (
    <MediaViewer
      files={files}
      navigation={{
        position: start + index,
        total,
        start,
        load,
        onNavigate: (next) => {
          const file = files[next - start];
          if (file) void navigate({ replace: true, href: viewHref(file.id) });
          else
            void loadViewerBatch(folderId, next)
              .then((page) => {
                const nextFile = page.files[0];
                if (nextFile)
                  void navigate({ replace: true, href: viewHref(nextFile.id) });
              })
              .catch(() => toast.error("The file could not load. Try again."));
        },
      }}
      index={index}
      // The page shows nothing that a save changes.
      edit={{ startFileId: editFileId, onSaved: () => {} }}
      openOnComputer={(file) =>
        !file.locked && !isCoarsePointer && canOpenOnComputer(file)
          ? () => void openOnComputer(file.id)
          : undefined
      }
      onClose={() => void navigate({ href: backHref })}
      onIndexChange={(next) => {
        const file = files[next];
        if (file) void navigate({ replace: true, href: viewHref(file.id) });
      }}
    />
  );
}
