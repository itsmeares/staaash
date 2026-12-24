import { isFilesFolderThere } from "@staaash/db/files-folder";

let wasThere = true;

/**
 * Whether work on the files may start. Without the files disk, a backup would
 * miss files, a check would call them lost, and changes would go to the empty
 * folder in its place.
 */
export const areFilesThere = async (filesRoot: string) => {
  const isThere = await isFilesFolderThere(filesRoot);
  if (isThere !== wasThere)
    if (isThere) console.info("[worker] The files are back.");
    else
      console.warn(
        "[worker] The files folder does not hold this Staaash's files, so all work waits. Connect the disk, then restart Staaash.",
        { folder: filesRoot },
      );
  wasThere = isThere;
  return isThere;
};

/** For work that read files for a long time, before it trusts what it saw. */
export const requireFiles = async (filesRoot: string) => {
  if (!(await areFilesThere(filesRoot)))
    throw new Error("The disk with your files is not connected.");
};
