type CopyFacts = {
  name: string;
  isFavorite: boolean;
  isPinned: boolean;
  /** By its own link, or by one to a folder it is in. */
  shared: "link" | "folder" | null;
  /** Older versions kept with it. */
  versions: number;
};

/** Why a copy matters more than the others, so it never goes on its own. */
export const reasonsOf = (copy: CopyFacts) =>
  [
    copy.shared === "link" && "Shared with a link",
    copy.shared === "folder" && "In a shared folder",
    copy.isFavorite && "Favorite",
    copy.isPinned && "Pinned",
    copy.versions > 0 &&
      `${copy.versions} older ${copy.versions === 1 ? "version" : "versions"}`,
  ].filter((reason) => typeof reason === "string");

/** "Photo (1).jpg", "Photo - Copy.jpg" and "Photo copy 2.jpg". */
const looksCopied = ({ name }: CopyFacts) =>
  /( \(\d{1,2}\)| - copy| copy( \d+)?)$/i.test(name.replace(/\.[^.]+$/, ""));

/**
 * Puts the copy to keep first: one that is in use, then one whose name does
 * not say it is a copy. Otherwise the order stays, so pass the oldest first.
 */
export const orderCopies = <T extends CopyFacts>(copies: T[]) =>
  [...copies].sort(
    (a, b) =>
      Number(reasonsOf(b).length > 0) - Number(reasonsOf(a).length > 0) ||
      Number(looksCopied(a)) - Number(looksCopied(b)),
  );
