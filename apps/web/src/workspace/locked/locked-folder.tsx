import { useSuspenseQuery } from "@tanstack/react-query";

import { FilesView } from "../files/files-view";
import { lockedFilesQuery } from "./locked-client";

export function LockedFolder({
  folderId,
  currentPath,
}: {
  folderId: string;
  currentPath: string;
}) {
  const { data } = useSuspenseQuery(lockedFilesQuery(folderId));
  return <FilesView {...data} currentPath={currentPath} />;
}
