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
  // See the files folder route: one fresh view per folder.
  return <FilesView key={folderId} {...data} currentPath={currentPath} />;
}
