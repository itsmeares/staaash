import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { useRef, useState, type ReactNode } from "react";

import { MediaViewer } from "@/components/file-list/media-viewer";
import { privateFileUrl, privateViewerFiles } from "@/lib/private-viewer";
import { resolveViewerKind } from "@staaash/config/media-types";

import type { CopySet, Row } from "./data";

export type SetOf = (item: { id: string }) => CopySet | undefined;

const toViewerFiles = (rows: Row[], setOf: SetOf, open?: string) =>
  privateViewerFiles(
    rows
      // A file with copies stands in the row as the copy being looked at.
      .map((row): Row => setOf(row)?.items.find(({ id }) => id === open) ?? row)
      .map((row) => ({
        ...row,
        mimeType: row.mimeType ?? "",
        folderId: row.folderId ?? null,
        storageRevision: row.storageRevision ?? 0,
        viewerKind: resolveViewerKind(row.mimeType ?? "", row.name) ?? "text",
      })),
  ).map((file) => {
    const set = setOf(file);
    // Copies are the same bytes, so going from one to the next keeps the
    // picture, and a video goes on playing.
    return set
      ? { ...file, contentUrl: privateFileUrl(set.main, "content") }
      : file;
  });

/** Shows a file on top of the page, so closing it keeps the selection. */
export function useViewer(rows: Row[], setOf: SetOf) {
  const { in: inside, open } = useSearch({ from: "/_workspace/clean-up" });
  const navigate = useNavigate();
  const router = useRouter();
  const pushed = useRef(false);
  /** Files answered since the viewer opened. */
  const [answered, setAnswered] = useState<string[]>([]);
  const files = open ? toViewerFiles(rows, setOf, open) : [];
  const index = files.findIndex((file) => file.id === open);
  // Not rows[index]: the viewer leaves out files it can't show.
  const row =
    files[index] &&
    rows.find(
      (row) =>
        row.id === open || setOf(row)?.items.some(({ id }) => id === open),
    );
  // An undone one is back in the list, so it no longer counts.
  const left = new Set(rows.map((row) => row.id));
  const done = answered.filter((id) => !left.has(id)).length;

  const show = (id: string | undefined, replace: boolean) =>
    navigate({ to: "/clean-up", search: { in: inside, open: id }, replace });
  const close = () => {
    if (pushed.current) router.history.back();
    else void show(undefined, true);
    pushed.current = false;
  };
  /** The next file, or back to the page after the last one. */
  const next = async () => {
    const file = files[index + 1];
    if (file) await show(file.id, true);
    else close();
  };
  return {
    files,
    index,
    /** The row being looked at, or the copy of it. */
    row,
    copy: row && setOf(row)?.items.find(({ id }) => id === open),
    caption: `${index + done + 1} of ${files.length + done}`,
    close,
    move: (to: number) => void show(files[to]?.id, true),
    open: (row: Row) => {
      setAnswered([]);
      pushed.current = true;
      void show(row.id, false);
    },
    /** Another copy of the same file. */
    swap: (copy: Row) => void show(copy.id, true),
    skip: () => void next(),
    /**
     * The next file opens first. Otherwise the shown one is gone for a moment
     * and the viewer closes and opens again.
     */
    answer: async (act: () => void) => {
      setAnswered((ids) => [...ids, row!.id]);
      await next();
      act();
    },
  };
}
type Viewer = ReturnType<typeof useViewer>;

export function CleanUpViewer({
  viewer,
  panel,
}: {
  viewer: Viewer;
  panel: ReactNode;
}) {
  return (
    <MediaViewer
      blocked={(file) =>
        [null, "office"].includes(resolveViewerKind(file.mimeType, file.name))
          ? "No preview for this file"
          : null
      }
      caption={viewer.caption}
      files={viewer.files}
      index={viewer.index}
      panel={panel}
      onClose={viewer.close}
      onIndexChange={viewer.move}
    />
  );
}
