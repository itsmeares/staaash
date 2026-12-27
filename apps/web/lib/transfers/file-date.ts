// Older Chrome on Android gives this for a file whose date it can't read.
const NO_DATE = Date.UTC(1601, 0, 1);

/** When the file last changed, or null when the browser doesn't know. */
export const fileDate = ({ lastModified }: Pick<File, "lastModified">) =>
  lastModified === NO_DATE ? null : new Date(lastModified).toISOString();
