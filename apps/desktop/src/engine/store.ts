import { DatabaseSync } from "node:sqlite";

import type { LocalEntry } from "./local";

/** A server item as the change feed last described it. */
export type RemoteItem = {
  id: string;
  type: "folder" | "file";
  parentId: string | null;
  name: string;
  size: number | null;
  checksum: string | null;
  rev: number;
  /** Epoch ms of the uploader's modified time. */
  modifiedAt: number | null;
};

/** The last state both sides agreed on, for one path in one pair. */
export type BaseEntry = {
  pairId: string;
  rel: string;
  type: "folder" | "file";
  remoteId: string;
  rev: number;
  checksum: string | null;
  size: number;
  mtimeMs: number;
  ino: string;
};

export type PendingUpload = {
  pairId: string;
  rel: string;
  sessionId: string;
  size: number;
  mtimeMs: number;
  /** The folder, name and replace choice the session was started with. */
  target: string;
};

export type ConflictRow = {
  id: number;
  pairId: string;
  rel: string;
  copyRel: string;
};

const baseTable = (name: string) => `
  CREATE TABLE IF NOT EXISTS ${name} (
    pairId TEXT NOT NULL, rel TEXT NOT NULL, type TEXT NOT NULL,
    remoteId TEXT NOT NULL, rev INTEGER NOT NULL, checksum TEXT,
    size INTEGER NOT NULL, mtimeMs REAL NOT NULL, ino TEXT NOT NULL,
    PRIMARY KEY (pairId, rel)
  );
`;

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS remote (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, parentId TEXT, name TEXT NOT NULL,
    size INTEGER, checksum TEXT, rev INTEGER NOT NULL, modifiedAt INTEGER
  );
  CREATE INDEX IF NOT EXISTS remote_parent ON remote (parentId);
  ${baseTable("base")}
  CREATE TABLE IF NOT EXISTS upload (
    pairId TEXT NOT NULL, rel TEXT NOT NULL, sessionId TEXT NOT NULL,
    size INTEGER NOT NULL, mtimeMs REAL NOT NULL, target TEXT NOT NULL,
    PRIMARY KEY (pairId, rel)
  );
  CREATE TABLE IF NOT EXISTS conflict (
    id INTEGER PRIMARY KEY AUTOINCREMENT, pairId TEXT NOT NULL,
    rel TEXT NOT NULL, copyRel TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS locked_away (
    pairId TEXT NOT NULL, rel TEXT NOT NULL, type TEXT NOT NULL,
    size INTEGER NOT NULL, mtimeMs REAL NOT NULL, ino TEXT NOT NULL,
    PRIMARY KEY (pairId, rel)
  );
  CREATE TABLE IF NOT EXISTS opened (
    fileId TEXT PRIMARY KEY, usedAt INTEGER NOT NULL
  );
`;

/**
 * The engine's memory between runs. Synchronous writes with a full fsync:
 * after a crash the base must still match what is on disk and on the server.
 */
export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(SCHEMA);
      this.upgradeFileIds();
      this.upgradeUploads();
    } catch (error) {
      // Windows locks an open file, so a failed upgrade must not hold it.
      this.db.close();
      throw error;
    }
  }

  /** Uploads used to hash the file before sending; the checksum now comes at the end. */
  private upgradeUploads() {
    const old = this.db
      .prepare(
        "SELECT 1 FROM pragma_table_info('upload') WHERE name = 'checksum'",
      )
      .get();
    if (old) this.db.exec("ALTER TABLE upload DROP COLUMN checksum");
  }

  /**
   * File ids used to be saved as numbers, which rounds big Windows ids and
   * makes them unreadable. Ids above the safe range may be rounded, so they
   * become unknown ('0') and the next pass saves the real one.
   */
  private upgradeFileIds() {
    const column = this.db
      .prepare("SELECT type FROM pragma_table_info('base') WHERE name = 'ino'")
      .get() as { type: string };
    if (column.type === "TEXT") return;
    this.transaction(() =>
      this.db.exec(`
        ${baseTable("base_upgrade")}
        INSERT INTO base_upgrade
          SELECT pairId, rel, type, remoteId, rev, checksum, size, mtimeMs,
            CASE WHEN typeof(ino) = 'integer' AND ino <= ${Number.MAX_SAFE_INTEGER}
              THEN CAST(ino AS TEXT) ELSE '0' END
          FROM base;
        DROP TABLE base;
        ALTER TABLE base_upgrade RENAME TO base;
      `),
    );
  }

  close() {
    this.db.close();
  }

  private depth = 0;

  /** All or nothing; a transaction inside another joins it. */
  transaction<T>(run: () => T): T {
    if (this.depth > 0) {
      this.depth += 1;
      try {
        return run();
      } finally {
        this.depth -= 1;
      }
    }
    this.depth = 1;
    this.db.exec("BEGIN");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.depth = 0;
    }
  }

  getMeta(key: string) {
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string | null) {
    if (value === null) {
      this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
    } else {
      this.db
        .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
        .run(key, value);
    }
  }

  remoteItems() {
    return this.db.prepare("SELECT * FROM remote").all() as RemoteItem[];
  }

  putRemote(item: RemoteItem) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO remote
          (id, type, parentId, name, size, checksum, rev, modifiedAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.type,
        item.parentId,
        item.name,
        item.size,
        item.checksum,
        item.rev,
        item.modifiedAt,
      );
  }

  deleteRemote(ids: string[]) {
    const statement = this.db.prepare("DELETE FROM remote WHERE id = ?");
    for (const id of ids) statement.run(id);
  }

  clearRemote() {
    this.db.exec("DELETE FROM remote");
  }

  baseEntries(pairId: string) {
    return this.db
      .prepare("SELECT * FROM base WHERE pairId = ?")
      .all(pairId) as BaseEntry[];
  }

  /** Where a pair has the file with this server id, if anywhere. */
  fileBase(pairId: string, remoteId: string) {
    return (
      (this.db
        .prepare(
          "SELECT * FROM base WHERE pairId = ? AND remoteId = ? AND type = 'file'",
        )
        .get(pairId, remoteId) as BaseEntry | undefined) ?? null
    );
  }

  baseRemoteIds(pairId: string) {
    return (
      this.db
        .prepare("SELECT remoteId FROM base WHERE pairId = ?")
        .all(pairId) as { remoteId: string }[]
    ).map((row) => row.remoteId);
  }

  fileCount(pairId: string) {
    const row = this.db
      .prepare(
        "SELECT count(*) AS count FROM base WHERE pairId = ? AND type = 'file'",
      )
      .get(pairId) as { count: number };
    return row.count;
  }

  putBase(entry: BaseEntry) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO base
          (pairId, rel, type, remoteId, rev, checksum, size, mtimeMs, ino)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.pairId,
        entry.rel,
        entry.type,
        entry.remoteId,
        entry.rev,
        entry.checksum,
        entry.size,
        entry.mtimeMs,
        entry.ino,
      );
  }

  deleteBase(pairId: string, rel: string) {
    this.db
      .prepare("DELETE FROM base WHERE pairId = ? AND rel = ?")
      .run(pairId, rel);
  }

  /** Removes a folder's entry and everything under it. */
  deleteBaseTree(pairId: string, rel: string) {
    this.db
      .prepare(
        "DELETE FROM base WHERE pairId = ? AND (rel = ? OR substr(rel, 1, length(?)) = ?)",
      )
      .run(pairId, rel, `${rel}/`, `${rel}/`);
  }

  /** Renames a path and everything under it after a move on either side. */
  moveBaseTree(pairId: string, from: string, to: string) {
    const rows = this.db
      .prepare(
        "SELECT * FROM base WHERE pairId = ? AND (rel = ? OR substr(rel, 1, length(?)) = ?)",
      )
      .all(pairId, from, `${from}/`, `${from}/`) as BaseEntry[];
    this.transaction(() => {
      this.deleteBaseTree(pairId, from);
      for (const row of rows) {
        this.putBase({ ...row, rel: to + row.rel.slice(from.length) });
      }
    });
  }

  /** Drops everything remembered about pairs that are no longer synced. */
  forgetPairsExcept(pairIds: string[]) {
    const kept = new Set(pairIds);
    const known = new Set<string>();
    for (const table of ["base", "upload", "conflict", "locked_away"]) {
      for (const row of this.db
        .prepare(`SELECT DISTINCT pairId FROM ${table}`)
        .all() as { pairId: string }[]) {
        known.add(row.pairId);
      }
    }
    for (const row of this.db.prepare("SELECT key FROM meta").all() as {
      key: string;
    }[]) {
      const pairId =
        /^(?:ready|gone|allow-emptied|sizes|restored|left-open):(.+)$/.exec(
          row.key,
        )?.[1];
      if (pairId) known.add(pairId);
    }
    this.transaction(() => {
      for (const pairId of known) {
        if (kept.has(pairId)) continue;
        this.clearPair(pairId);
        for (const key of [
          "ready",
          "gone",
          "allow-emptied",
          "sizes",
          "restored",
          "left-open",
        ]) {
          this.setMeta(`${key}:${pairId}`, null);
        }
      }
    });
  }

  // Unfinished uploads stay: the engine forgets each one only once the
  // server has cancelled it, or its session keeps disk space reserved.
  clearPair(pairId: string) {
    this.transaction(() => {
      for (const table of ["base", "conflict", "locked_away"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE pairId = ?`).run(pairId);
      }
    });
  }

  /**
   * The drive went back to a backup, so what this computer knew of it is not
   * true anymore. Each pair starts over as if it was just added: what only this
   * computer has is new, and two versions of a file are both kept.
   */
  startOver(pairIds: string[]) {
    this.transaction(() => {
      this.setMeta("cursor", null);
      for (const pairId of pairIds) {
        this.setMeta(`ready:${pairId}`, null);
        this.setMeta(`restored:${pairId}`, "1");
      }
    });
  }

  /**
   * Before the pair is ready again, so no pass sees the old state. `leftOpen`
   * are the opened files that the restored drive does not have there.
   */
  forgetBaseAfterRestore(pairId: string, leftOpen: string[]) {
    if (!this.getMeta(`restored:${pairId}`)) return;
    this.transaction(() => {
      // Another restore can come before the files of the last one went up.
      this.setLeftOpen(pairId, [
        ...new Set([...this.leftOpen(pairId), ...leftOpen]),
      ]);
      this.db.prepare("DELETE FROM base WHERE pairId = ?").run(pairId);
      this.setMeta(`restored:${pairId}`, null);
    });
  }

  /** Opened files that only this computer has since a restore. They go up as new. */
  leftOpen(pairId: string) {
    return JSON.parse(this.getMeta(`left-open:${pairId}`) ?? "[]") as string[];
  }

  setLeftOpen(pairId: string, rels: string[]) {
    this.setMeta(
      `left-open:${pairId}`,
      rels.length ? JSON.stringify(rels) : null,
    );
  }

  /** Synced items whose server copy went into Locked, by their server ids. */
  markLockedAway(remoteIds: string[]) {
    const statement = this.db.prepare(
      `INSERT OR REPLACE INTO locked_away (pairId, rel, type, size, mtimeMs, ino)
        SELECT pairId, rel, type, size, mtimeMs, ino FROM base WHERE remoteId = ?`,
    );
    for (const id of remoteIds) statement.run(id);
  }

  /** The same for an item without a record yet, as it is on this computer. */
  putLockedAway(pairId: string, entry: LocalEntry) {
    this.db
      .prepare("INSERT OR REPLACE INTO locked_away VALUES (?, ?, ?, ?, ?, ?)")
      .run(pairId, entry.rel, entry.type, entry.size, entry.mtimeMs, entry.ino);
  }

  lockedAway(pairId: string) {
    return this.db
      .prepare(
        "SELECT rel, type, size, mtimeMs, ino FROM locked_away WHERE pairId = ?",
      )
      .all(pairId) as Pick<
      BaseEntry,
      "rel" | "type" | "size" | "mtimeMs" | "ino"
    >[];
  }

  forgetLockedAway(pairId: string, rel: string) {
    this.db
      .prepare("DELETE FROM locked_away WHERE pairId = ? AND rel = ?")
      .run(pairId, rel);
  }

  pendingUploads() {
    return this.db.prepare("SELECT * FROM upload").all() as PendingUpload[];
  }

  pendingUpload(pairId: string, rel: string) {
    return (
      (this.db
        .prepare("SELECT * FROM upload WHERE pairId = ? AND rel = ?")
        .get(pairId, rel) as PendingUpload | undefined) ?? null
    );
  }

  putUpload(upload: PendingUpload) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO upload
          (pairId, rel, sessionId, size, mtimeMs, target)
          VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        upload.pairId,
        upload.rel,
        upload.sessionId,
        upload.size,
        upload.mtimeMs,
        upload.target,
      );
  }

  deleteUpload(pairId: string, rel: string) {
    this.db
      .prepare("DELETE FROM upload WHERE pairId = ? AND rel = ?")
      .run(pairId, rel);
  }

  conflicts() {
    return this.db
      .prepare("SELECT * FROM conflict ORDER BY id")
      .all() as ConflictRow[];
  }

  addConflict(pairId: string, rel: string, copyRel: string) {
    this.db
      .prepare("INSERT INTO conflict (pairId, rel, copyRel) VALUES (?, ?, ?)")
      .run(pairId, rel, copyRel);
  }

  deleteConflict(id: number) {
    this.db.prepare("DELETE FROM conflict WHERE id = ?").run(id);
  }

  /** Files opened from the web drive, and when each was last opened. */
  openedFiles() {
    return this.db.prepare("SELECT * FROM opened").all() as {
      fileId: string;
      usedAt: number;
    }[];
  }

  markOpened(fileId: string, usedAt: number) {
    this.db
      .prepare("INSERT OR REPLACE INTO opened (fileId, usedAt) VALUES (?, ?)")
      .run(fileId, usedAt);
  }

  /**
   * Stops syncing an opened file: its row, its base at `rel`, and the
   * conflict that kept it in sync as a copy.
   */
  closeOpened(pairId: string, rel: string, fileId: string) {
    this.transaction(() => {
      this.db.prepare("DELETE FROM opened WHERE fileId = ?").run(fileId);
      this.deleteBase(pairId, rel);
      this.db
        .prepare("DELETE FROM conflict WHERE pairId = ? AND copyRel = ?")
        .run(pairId, rel);
    });
  }
}
