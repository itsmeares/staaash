import { getDb, sql } from "@staaash/db/client";

import type { KnownBrowser } from "@/server/auth/known-browser";

const FREE_TRIES = 5;
const WAIT_MINUTES = [1, 5, 15, 60];
/** Rare typos never add up to a wait: the count starts over after this. */
const FORGET_AFTER_MS = 24 * 60 * 60_000;

class TooManyTriesError extends Error {
  readonly code = "TOO_MANY_TRIES";
  readonly status = 429;
  readonly details: { retryAt: string };

  constructor(retryAt: Date, now: Date) {
    const minutes = Math.max(
      1,
      Math.ceil((retryAt.getTime() - now.getTime()) / 60_000),
    );
    super(
      `Too many wrong tries. Try again in ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`,
    );
    this.name = "TooManyTriesError";
    this.details = { retryAt: retryAt.toISOString() };
  }
}

/** When the next try for this key may come, or null when it may come now. */
export const readRetryAt = async (key: string, now: Date) => {
  const row = await getDb()
    .selectFrom("PasswordTry")
    .select("retryAt")
    .where("key", "=", key)
    .executeTakeFirst();
  return row?.retryAt && row.retryAt > now ? row.retryAt : null;
};

/**
 * Counts a try before it is checked, in one statement, so tries sent at the
 * same moment can't skip the wait, and a waiting try never runs the hash.
 * Call `clearTries` after a right answer.
 */
export const claimTry = async (key: string, now: Date) => {
  const tries = sql`(CASE WHEN t."triedAt" <= ${new Date(now.getTime() - FORGET_AFTER_MS)} THEN 1 ELSE t."tries" + 1 END)`;
  // The 5th try starts a 1 minute wait, the 6th 5 minutes, and so on.
  const waitMinutes = sql`(ARRAY[${sql.join(WAIT_MINUTES)}]::int[])[LEAST(${tries} - ${FREE_TRIES - 1}, ${WAIT_MINUTES.length})]`;
  const claimed = await sql`
    INSERT INTO "PasswordTry" AS t ("key", "tries", "triedAt")
    VALUES (${key}, 1, ${now})
    ON CONFLICT ("key") DO UPDATE SET
      "tries" = ${tries},
      "retryAt" = ${now}::timestamptz + make_interval(mins => ${waitMinutes}),
      "triedAt" = ${now}
    WHERE t."retryAt" IS NULL OR t."retryAt" <= ${now}
    RETURNING "key"`.execute(getDb());
  if (claimed.rows.length === 0) {
    throw new TooManyTriesError((await readRetryAt(key, now)) ?? now, now);
  }
};

export const clearTries = async (key: string) => {
  await getDb().deleteFrom("PasswordTry").where("key", "=", key).execute();
};

/**
 * The count a password or code check for this account uses. A browser that
 * signed in here before has its own; everyone else shares one.
 */
export const signInTryKey = (
  userId: string,
  knownBrowser?: KnownBrowser | null,
  step: "sign-in" | "code" = "sign-in",
) =>
  knownBrowser?.userId === userId
    ? `${step}:${userId}:${knownBrowser.browserId}`
    : `${step}:${userId}`;

/** A new password from the owner: every browser may try again at once. */
export const clearSignInTries = async (userId: string) => {
  await getDb()
    .deleteFrom("PasswordTry")
    .where((eb) =>
      eb.or(
        (["sign-in", "code"] as const).flatMap((step) => {
          const key = signInTryKey(userId, null, step);
          return [
            eb("key", "=", key),
            eb(eb.fn("starts_with", ["key", eb.val(`${key}:`)]), "=", true),
          ];
        }),
      ),
    )
    .execute();
};
