import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  statfs,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { parseSemanticVersion } from "@staaash/config";
import { syncDirectory } from "@staaash/db/storage-mutation-executor";

const MARKER = "staaash-backups.json";
const DESCRIPTION = "backup.json";
const INCOMING = ".incoming";
const UNFINISHED = ".unfinished";
const DELETING = ".deleting-";
/** Every backup drive is a folder in here, one line each in the compose file. */
const DEFAULT_ROOT = "/backups";

const markerSchema = z.object({ driveId: z.string().min(1) });

const backupSchema = z.object({
  formatVersion: z.literal(1),
  finishedAt: z.coerce.date(),
  /** Null for one built from source, and for a value that is no version. */
  appVersion: z
    .string()
    .refine((version) => parseSemanticVersion(version) !== null)
    .nullable()
    .catch(null),
  fileCount: z.number(),
  sizeBytes: z.number(),
  /** What this backup added to the drive. The rest it shares with older ones. */
  addedBytes: z.number(),
  /** Which part of the copies was read again, so the next run takes the next. */
  checkedPart: z.number(),
  /** Files that were missing or damaged, on the drive or in the last backup. */
  problems: z.array(z.string()),
});

type BackupDescription = z.infer<typeof backupSchema>;
export type Backup = BackupDescription & { name: string; folder: string };

export type Drive = { name: string; folder: string };

const orNull = <T>(work: Promise<T>) => work.catch(() => null);

/**
 * The folders an install offers for backups. Docker mounts each one under
 * /backups. The Windows server lists them in BACKUP_FOLDERS instead.
 */
export const listDrives = async (
  env: NodeJS.ProcessEnv = process.env,
): Promise<Drive[]> => {
  const listed = env.BACKUP_FOLDERS?.split(";")
    .map((folder) => folder.trim())
    .filter(Boolean);
  if (listed?.length) return listed.map((folder) => ({ name: folder, folder }));
  const root = env.BACKUP_ROOT || DEFAULT_ROOT;
  const entries = (await orNull(readdir(root, { withFileTypes: true }))) ?? [];
  return entries
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => ({ name, folder: path.join(root, name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

const writeJson = async (file: string, value: unknown) => {
  const draft = `${file}.new`;
  const handle = await open(draft, "w");
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(draft, file);
  await syncDirectory(path.dirname(file));
};

const readJson = async <T>(file: string, schema: z.ZodType<T>) => {
  const text = await orNull(readFile(file, "utf8"));
  if (text === null) return null;
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    return null;
  }
};

const readDriveId = async ({ folder }: Drive) =>
  (await readJson(path.join(folder, MARKER), markerSchema))?.driveId ?? null;

/** Marks a drive the owner picked, so an empty folder is never taken for it. */
export const setUpDrive = async (drive: Drive) => {
  const existing = await readDriveId(drive);
  if (existing) return existing;
  const driveId = randomUUID();
  await writeJson(path.join(drive.folder, MARKER), { driveId });
  return driveId;
};

/** Whether one file can have two names here. exFAT and some shares refuse. */
const canShareFiles = async ({ folder }: Drive) => {
  const probe = path.join(folder, `.staaash-check-${randomUUID()}`);
  try {
    await (await open(probe, "wx")).close();
    await link(probe, `${probe}-2`);
    return true;
  } finally {
    await rm(`${probe}-2`, { force: true });
    await rm(probe, { force: true });
  }
};

export const readSpace = async (folder: string) => {
  const info = await statfs(folder, { bigint: true });
  return {
    freeBytes: info.bavail * info.bsize,
    totalBytes: info.blocks * info.bsize,
  };
};

const NO_LINKS = new Set([
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EISDIR",
]);

export const inspectDrive = async (
  drive: Drive,
  filesRoot: string,
  knownDriveId: string | null,
) => {
  if (knownDriveId && (await readDriveId(drive)) !== knownDriveId)
    return { status: "missing" as const };
  try {
    const [space, here, files] = await Promise.all([
      readSpace(drive.folder),
      stat(drive.folder),
      stat(filesRoot),
    ]);
    await canShareFiles(drive);
    return {
      status: "ready" as const,
      ...space,
      sameDisk: here.dev === files.dev,
    };
  } catch (error) {
    return {
      status: NO_LINKS.has((error as NodeJS.ErrnoException).code ?? "")
        ? ("unsupported" as const)
        : ("unreadable" as const),
    };
  }
};

/** The finished backups on a drive, newest first. */
export const listBackups = async (drive: Drive): Promise<Backup[]> => {
  const entries = await readdir(drive.folder, { withFileTypes: true });
  const backups = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map(async ({ name }) => {
        const folder = path.join(drive.folder, name);
        const description = await readJson(
          path.join(folder, DESCRIPTION),
          backupSchema,
        );
        return description && { ...description, name, folder };
      }),
  );
  return backups
    .filter((backup) => backup !== null)
    .sort((a, b) => b.finishedAt.getTime() - a.finishedAt.getTime());
};

export const backupPaths = (folder: string) => ({
  library: path.join(folder, "library"),
  database: path.join(folder, "database.dump"),
  fileList: path.join(folder, "files.jsonl"),
});

export const incomingFolder = (drive: Drive) =>
  path.join(drive.folder, INCOMING);

/** An empty folder to build a backup in. It gets its real name when complete. */
export const startBackup = async (drive: Drive) => {
  const folder = path.join(drive.folder, UNFINISHED);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder);
  return folder;
};

export const finishBackup = async (
  drive: Drive,
  unfinished: string,
  name: string,
  description: Omit<BackupDescription, "formatVersion">,
) => {
  await writeJson(path.join(unfinished, DESCRIPTION), {
    formatVersion: 1,
    ...description,
  });
  const folder = path.join(drive.folder, name);
  await rename(unfinished, folder);
  await syncDirectory(drive.folder);
  await rm(incomingFolder(drive), { recursive: true, force: true });
  return folder;
};

/** Renamed first, so a stopped delete never leaves half a backup in the list. */
export const deleteBackup = async (drive: Drive, backup: Backup) => {
  const leaving = path.join(drive.folder, `${DELETING}${backup.name}`);
  await rename(backup.folder, leaving);
  await syncDirectory(drive.folder);
  await rm(leaving, { recursive: true, force: true });
};

/**
 * Finishes deletes that were stopped halfway, and throws away a backup that was.
 * Its database copy would otherwise take the room that the next one needs.
 */
export const clearLeftovers = async (drive: Drive) => {
  for (const name of await readdir(drive.folder))
    if (name.startsWith(DELETING) || name === UNFINISHED)
      await rm(path.join(drive.folder, name), { recursive: true, force: true });
};
