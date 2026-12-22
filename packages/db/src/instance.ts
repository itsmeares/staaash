import { getDb, sql, toJson } from "./client";

/** Postgres channel notified when a check or a settings save changes the update state. */
export const UPDATE_STATE_CHANGED_CHANNEL = "staaash_update_state_changed";

export type UpdateRelease = {
  version: string;
  name: string | null;
  /** Release notes as written on GitHub (markdown). */
  notes: string;
  publishedAt: string | null;
  url: string | null;
};

export type InstanceUpdateState = {
  lastUpdateCheckAt: Date | null;
  updateCheckError: string | null;
  /** Newest first, on the channel that was active at check time. */
  updateReleases: UpdateRelease[];
};

const isRelease = (value: unknown): value is UpdateRelease =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as UpdateRelease).version === "string" &&
  typeof (value as UpdateRelease).notes === "string";

export const readInstanceUpdateState =
  async (): Promise<InstanceUpdateState> => {
    const row = await getDb()
      .selectFrom("Instance")
      .select(["lastUpdateCheckAt", "updateCheckError", "updateReleases"])
      .where("id", "=", "singleton")
      .executeTakeFirst();
    const releases: unknown = row?.updateReleases;
    return {
      lastUpdateCheckAt: row?.lastUpdateCheckAt ?? null,
      updateCheckError: row?.updateCheckError ?? null,
      updateReleases: Array.isArray(releases) ? releases.filter(isRelease) : [],
    };
  };

/**
 * Stores a check result and tells listening web processes. A failed check
 * keeps the releases from the last good one.
 */
export const writeInstanceUpdateCheck = async (
  result:
    | { checkedAt: Date; releases: UpdateRelease[] }
    | { checkedAt: Date; error: string },
): Promise<void> => {
  await getDb()
    .updateTable("Instance")
    .set({
      lastUpdateCheckAt: result.checkedAt,
      ...("error" in result
        ? { updateCheckError: result.error }
        : {
            updateCheckError: null,
            updateReleases: toJson(result.releases),
          }),
    })
    .where("id", "=", "singleton")
    .execute();
  await notifyUpdateStateChanged();
};

/** Tells listening web processes to resend the update state to open pages. */
export const notifyUpdateStateChanged = async () => {
  await sql`SELECT pg_notify(${UPDATE_STATE_CHANGED_CHANNEL}, '')`
    .execute(getDb())
    .catch(() => undefined);
};
