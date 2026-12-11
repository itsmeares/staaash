/** Names that this computer cannot hold, and names sync never touches. */

import {
  findNameProblem,
  WINDOWS_NAME_CHARACTERS,
} from "@staaash/config/file-names";

import type { SyncPair } from "../shared/types";

/** Windows and macOS file systems ignore case by default. */
const caseInsensitive =
  process.platform === "win32" || process.platform === "darwin";

/** The key two paths collide on: NFC, and folded case where the disk folds it. */
export const pathKey = (rel: string) => {
  const nfc = rel.normalize("NFC");
  return caseInsensitive ? nfc.toLowerCase() : nfc;
};

export const joinRel = (parent: string, name: string) =>
  parent ? `${parent}/${name}` : name;

export const parentRel = (rel: string) => {
  const slash = rel.lastIndexOf("/");
  return slash === -1 ? "" : rel.slice(0, slash);
};

export const baseName = (rel: string) => rel.slice(rel.lastIndexOf("/") + 1);

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
// Control characters are invalid in Windows names.
const hasControlCharacter = (name: string) => {
  for (let index = 0; index < name.length; index += 1) {
    if (name.charCodeAt(index) < 32) return true;
  }
  return false;
};

// A character in quotes; a quote mark itself goes in single quotes.
const quoted = (character: string) =>
  character === '"' ? `'"'` : `"${character}"`;

/** Why `name` cannot exist on this computer, or null when it can. Short: a list shows it beside the path. */
export const invalidNameReason = (
  name: string,
  platform: NodeJS.Platform = process.platform,
) => {
  if (platform === "win32") {
    const character = WINDOWS_NAME_CHARACTERS.exec(name)?.[0];
    if (character) return `Windows doesn't allow ${quoted(character)}`;
    if (hasControlCharacter(name)) {
      return "Windows doesn't allow control characters";
    }
    if (/[. ]$/.test(name)) {
      return "Windows doesn't allow a dot or space at the end";
    }
    if (WINDOWS_RESERVED.test(name)) return "Windows reserves this name";
  }
  if (Buffer.byteLength(name) > 255) return "Name is too long";
  return null;
};

/**
 * Why the server won't keep `name` as written, or null. Asked before an
 * upload, so a refused name waits here instead of failing on every pass.
 */
export const serverNameReason = (name: string, windowsNamesOnly: boolean) => {
  // The server trims names; the trimmed one would read as a different file.
  if (name.trim() !== name) {
    return "Server doesn't allow a space at the start or end";
  }
  const problem = findNameProblem(name, windowsNamesOnly);
  if (problem === "invalidCharacter") {
    // No disk here holds "/" or NUL in a name, so it is one of Windows'.
    const character = WINDOWS_NAME_CHARACTERS.exec(name)?.[0] ?? "/";
    // Finder shows the ":" a Mac file name holds as "/".
    const shown =
      character === ":" && process.platform === "darwin" ? "/" : character;
    return `Server doesn't allow ${quoted(shown)}`;
  }
  if (problem === "trailingSpaceOrDot") {
    return "Server doesn't allow a dot at the end";
  }
  if (problem === "reserved") return "Server reserves this name";
  if (problem === "tooLong") return "Name is too long";
  return null;
};

/** Temporary files this app writes next to the file they become. */
export const TEMP_PREFIX = ".staaash-part-";

/** Always skipped, whatever the user's ignore list says. */
const BUILT_IN_IGNORE = [
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
  "~$*",
  ".~lock.*",
  "*.tmp",
  "*.part",
  "*.crdownload",
  `${TEMP_PREFIX}*`,
];

const globToRegExp = (glob: string) =>
  new RegExp(
    `^${glob
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
    caseInsensitive ? "i" : "",
  );

/** Matches one name (not a path) against the built-in and user patterns. */
export const createIgnore = (patterns: string[]) => {
  const rules = [...BUILT_IN_IGNORE, ...patterns]
    .map((pattern) => pattern.trim())
    .filter(Boolean)
    .map(globToRegExp);
  return (name: string) => rules.some((rule) => rule.test(name));
};

/** What a pair leaves out: server folders by id, and folders by path on both sides. */
export const leftOutOf = (
  pair: Pick<SyncPair, "skipFolders" | "skipPaths">,
) => {
  const ids = new Set(pair.skipFolders?.map(({ id }) => id));
  const paths = new Set(pair.skipPaths?.map(pathKey));
  const local = (rel: string) => paths.has(pathKey(rel));
  return {
    ids,
    local,
    remote: (id: string, rel: string) => ids.has(id) || local(rel),
  };
};
