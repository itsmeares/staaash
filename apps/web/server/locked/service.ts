import { getDb } from "@staaash/db/client";
import { z } from "zod";

import { env } from "@/lib/env";
import { authCrypto } from "@/server/auth/crypto";
import { AuthError } from "@/server/auth/errors";
import { claimTry, clearTries, readRetryAt } from "@/server/auth/wrong-tries";
import { filesService } from "@/server/files/service";
import { isLockedOpen, type Session } from "@/server/http/core";

/** Which of a person's files and folders are in Locked, or were trashed from it. */
export const findLockedIds = async (ownerUserId: string, ids: string[]) => {
  const [files, folders] = await Promise.all([
    getDb()
      .selectFrom("File")
      .leftJoin("Folder", "Folder.id", "File.folderId")
      .leftJoin("TrashEntry", "TrashEntry.id", "File.trashEntryId")
      .select("File.id")
      .where("File.id", "in", ids)
      .where("File.ownerUserId", "=", ownerUserId)
      .where((eb) =>
        eb.or([
          eb("Folder.locked", "=", true),
          eb("TrashEntry.locked", "=", true),
        ]),
      )
      .execute(),
    getDb()
      .selectFrom("Folder")
      .leftJoin("TrashEntry", "TrashEntry.id", "Folder.trashEntryId")
      .select("Folder.id")
      .where("Folder.id", "in", ids)
      .where("Folder.ownerUserId", "=", ownerUserId)
      .where((eb) =>
        eb.or([
          eb("Folder.locked", "=", true),
          eb("TrashEntry.locked", "=", true),
        ]),
      )
      .execute(),
  ]);
  return [...files, ...folders].map((item) => item.id);
};

/** Locked closes after this long without a click or key press. */
const LOCKED_OPEN_MS = 15 * 60_000;
/** How long after signing in again on Forgot PIN this browser may pick a PIN. */
const RESET_WINDOW_MS = 10 * 60_000;

const pinSchema = z.string().regex(/^\d{6,32}$/, "Use 6 to 32 digits.");

const lockedErrors = {
  LOCKED_BROWSER_ONLY: [403, "Locked opens only in a browser."],
  LOCKED_NO_PIN: [409, "Set a PIN for Locked first."],
  LOCKED_PIN_EXISTS: [409, "Locked already has a PIN."],
  LOCKED_PIN_WRONG: [401, "That PIN is wrong."],
  LOCKED_PASSWORD_WRONG: [401, "That is not your password."],
  LOCKED_NO_PASSWORD: [409, "Your account has no password."],
  LOCKED_SIGN_IN_FIRST: [
    403,
    "Sign in again on Forgot PIN, then pick a new PIN.",
  ],
  LOCKED_OWN_PIN: [409, "Use Forgot PIN on the Locked page for your own PIN."],
} as const satisfies Record<string, readonly [number, string]>;

class LockedError extends Error {
  readonly status: number;
  constructor(
    readonly code: keyof typeof lockedErrors,
    readonly details?: { retryAt: string },
  ) {
    super(lockedErrors[code][1]);
    this.status = lockedErrors[code][0];
  }
}

const assertBrowser = (session: Session) => {
  if (session.deviceName || session.key) {
    throw new LockedError("LOCKED_BROWSER_ONLY");
  }
};

const readPinState = (userId: string) =>
  getDb()
    .selectFrom("User")
    .select([
      "lockedPinHash",
      "lockedPinClearedAt",
      "passwordHash",
      "oidcSubject",
    ])
    .where("id", "=", userId)
    .executeTakeFirstOrThrow();

/** PIN tries and Forgot PIN password tries share one wait per person. */
const tryKey = (userId: string) => `locked:${userId}`;

const failedTry = async (
  userId: string,
  code: "LOCKED_PIN_WRONG" | "LOCKED_PASSWORD_WRONG",
  now: Date,
) => {
  const retryAt = await readRetryAt(tryKey(userId), now);
  throw new LockedError(
    code,
    retryAt ? { retryAt: retryAt.toISOString() } : undefined,
  );
};

/** A counted password try for Forgot PIN that throws unless it is right. */
const checkPassword = async (userId: string, password: string, now: Date) => {
  const { passwordHash } = await readPinState(userId);
  if (!passwordResetAllowed(passwordHash)) {
    throw new LockedError("LOCKED_NO_PASSWORD");
  }
  await claimTry(tryKey(userId), now);
  if (!(await authCrypto.verifyPassword(password, passwordHash!))) {
    await failedTry(userId, "LOCKED_PASSWORD_WRONG", now);
  }
};

const resetReady = async (sessionId: string, now: Date) => {
  const row = await getDb()
    .selectFrom("Session")
    .select("lockedResetUntil")
    .where("id", "=", sessionId)
    .executeTakeFirst();
  return !!row?.lockedResetUntil && row.lockedResetUntil > now;
};

/** A counted PIN try that throws unless the PIN is right. */
const checkPin = async (userId: string, pin: string, now: Date) => {
  const { lockedPinHash } = await readPinState(userId);
  if (!lockedPinHash) throw new LockedError("LOCKED_NO_PIN");
  await claimTry(tryKey(userId), now);
  if (!(await authCrypto.verifyPassword(pin, lockedPinHash))) {
    await failedTry(userId, "LOCKED_PIN_WRONG", now);
  }
};

const openFor = async (sessionId: string, now: Date) => {
  const lockedUntil = new Date(now.getTime() + LOCKED_OPEN_MS);
  // Opening also ends a Forgot PIN window, so one sign-in sets one PIN.
  await getDb()
    .updateTable("Session")
    .set({ lockedUntil, lockedResetUntil: null })
    .where("id", "=", sessionId)
    .returning("id")
    .executeTakeFirstOrThrow();
  return lockedUntil;
};

/**
 * A new PIN closes Locked everywhere else this person is signed in, and ends
 * any Forgot PIN window there, so it can't replace the new PIN.
 */
const closeOtherBrowsers = (userId: string, keepSessionId: string) =>
  getDb()
    .updateTable("Session")
    .set({ lockedUntil: null, lockedResetUntil: null })
    .where("userId", "=", userId)
    .where((eb) =>
      eb.or([
        eb("lockedUntil", "is not", null),
        eb("lockedResetUntil", "is not", null),
      ]),
    )
    .where("id", "!=", keepSessionId)
    .execute();

const savePin = async (session: Session, hash: string) => {
  await getDb()
    .updateTable("User")
    .set({ lockedPinHash: hash, lockedPinClearedAt: null })
    .where("id", "=", session.user.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  await clearTries(tryKey(session.user.id));
  await closeOtherBrowsers(session.user.id, session.id);
};

const passwordResetAllowed = (passwordHash: string | null) =>
  passwordHash !== null && (env.oidc?.passwordLogin ?? true);

/** How Forgot PIN proves who you are: password, the provider, or the owner. */
const resetWay = (user: {
  passwordHash: string | null;
  oidcSubject: string | null;
}) => {
  if (passwordResetAllowed(user.passwordHash)) return "password" as const;
  return env.oidc && user.oidcSubject
    ? ("sign-in" as const)
    : ("owner" as const);
};

export const lockedService = {
  async hasPin(userId: string) {
    return (await readPinState(userId)).lockedPinHash !== null;
  },

  async state(session: Session, now = new Date()) {
    const user = await readPinState(session.user.id);
    const open = isLockedOpen(session, now);
    return {
      hasPin: user.lockedPinHash !== null,
      open,
      // A count, not a time: the browser's clock may not match ours.
      closesInMs: open ? session.lockedUntil!.getTime() - now.getTime() : null,
      retryAt:
        (await readRetryAt(tryKey(session.user.id), now))?.toISOString() ??
        null,
      // Shown once, on the setup screen after the owner cleared the PIN.
      clearedAt:
        user.lockedPinHash === null && user.lockedPinClearedAt
          ? user.lockedPinClearedAt.toISOString()
          : null,
      resetWith: resetWay(user),
      providerName: env.oidc?.providerName ?? null,
      // Back from the provider on Forgot PIN: pick a new PIN without one.
      resetReady: await resetReady(session.id, now),
      // Moving into Locked needs its folder, not the PIN.
      rootId: user.lockedPinHash
        ? (await filesService.ensureLockedRoot(session.user.id)).id
        : null,
    };
  },

  async setPin(session: Session, pin: string, now = new Date()) {
    assertBrowser(session);
    const hash = await authCrypto.hashPassword(pinSchema.parse(pin));
    await filesService.ensureLockedRoot(session.user.id);
    const { numUpdatedRows: count } = await getDb()
      .updateTable("User")
      .set({ lockedPinHash: hash, lockedPinClearedAt: null })
      .where("id", "=", session.user.id)
      .where("lockedPinHash", "is", null)
      .executeTakeFirst();
    if (count !== 1n) throw new LockedError("LOCKED_PIN_EXISTS");
    await clearTries(tryKey(session.user.id));
    await openFor(session.id, now);
  },

  async unlock(session: Session, pin: string, now = new Date()) {
    assertBrowser(session);
    await checkPin(session.user.id, pin, now);
    await clearTries(tryKey(session.user.id));
    await filesService.ensureLockedRoot(session.user.id);
    await openFor(session.id, now);
  },

  async lock(session: Session) {
    await getDb()
      .updateTable("Session")
      .set({ lockedUntil: null })
      .where("id", "=", session.id)
      .returning("id")
      .executeTakeFirstOrThrow();
  },

  /** A click or key press keeps Locked open; a page left alone does not. */
  async touch(session: Session, now = new Date()) {
    if (!isLockedOpen(session, now)) return null;
    // The session was read when the request came in. A Lock saved since
    // then must win, so the update checks again instead of reopening.
    const { numUpdatedRows: count } = await getDb()
      .updateTable("Session")
      .set({
        lockedUntil: new Date(now.getTime() + LOCKED_OPEN_MS),
        lockedResetUntil: null,
      })
      .where("id", "=", session.id)
      .where("lockedUntil", ">", now)
      .executeTakeFirst();
    return count === 1n ? LOCKED_OPEN_MS : null;
  },

  async changePin(
    session: Session,
    currentPin: string,
    newPin: string,
    now = new Date(),
  ) {
    assertBrowser(session);
    const hash = await authCrypto.hashPassword(pinSchema.parse(newPin));
    await checkPin(session.user.id, currentPin, now);
    await savePin(session, hash);
  },

  /**
   * Forgot PIN for an account with no password: the provider just proved who
   * it is, so this browser may pick a new PIN for a few minutes.
   */
  async allowReset(
    session: Session,
    identity: { issuer: string; subject: string },
    now = new Date(),
  ) {
    assertBrowser(session);
    const user = await getDb()
      .selectFrom("User")
      .select(["oidcIssuer", "oidcSubject", "passwordHash"])
      .where("id", "=", session.user.id)
      .executeTakeFirstOrThrow();
    // An account with a password resets with it, not around it.
    if (passwordResetAllowed(user.passwordHash)) {
      throw new AuthError("OIDC_USE_PASSWORD");
    }
    if (
      user.oidcIssuer !== identity.issuer ||
      user.oidcSubject !== identity.subject
    ) {
      throw new AuthError("OIDC_OTHER_ACCOUNT");
    }
    await getDb()
      .updateTable("Session")
      .set({ lockedResetUntil: new Date(now.getTime() + RESET_WINDOW_MS) })
      .where("id", "=", session.id)
      .returning("id")
      .executeTakeFirstOrThrow();
  },

  /**
   * Forgot PIN: the account password, which shares the wait, or a sign-in
   * with the provider moments ago proves who it is.
   */
  async resetPin(
    session: Session,
    password: string | undefined,
    newPin: string,
    now = new Date(),
  ) {
    assertBrowser(session);
    const hash = await authCrypto.hashPassword(pinSchema.parse(newPin));
    if (password !== undefined) {
      await checkPassword(session.user.id, password, now);
    } else if (!(await resetReady(session.id, now))) {
      throw new LockedError("LOCKED_SIGN_IN_FIRST");
    }
    await filesService.ensureLockedRoot(session.user.id);
    await savePin(session, hash);
    await openFor(session.id, now);
  },

  /**
   * The owner's way back in for a member who can't reset alone. Their files
   * stay as they are; they set a new PIN and are told the owner cleared it.
   * Their browsers are signed out, so only someone who signs in again can
   * pick that PIN. Desktop devices and keys never open Locked, so they stay.
   */
  async clearPin(ownerUserId: string, targetUserId: string, now = new Date()) {
    // Your own PIN resets on Forgot PIN, so someone at your open browser
    // can't get around it here.
    if (targetUserId === ownerUserId) throw new LockedError("LOCKED_OWN_PIN");
    const target = await getDb()
      .selectFrom("User")
      .select("id")
      .where("id", "=", targetUserId)
      .executeTakeFirst();
    if (!target) throw new AuthError("USER_NOT_FOUND");
    await getDb()
      .transaction()
      .execute(async (tx) => {
        await tx
          .updateTable("User")
          .set({ lockedPinHash: null, lockedPinClearedAt: now })
          .where("id", "=", targetUserId)
          .returning("id")
          .executeTakeFirstOrThrow();
        await tx
          .deleteFrom("PasswordTry")
          .where("key", "=", tryKey(targetUserId))
          .execute();
        await tx
          .updateTable("Session")
          .set({ revokedAt: now, lockedUntil: null, lockedResetUntil: null })
          .where("userId", "=", targetUserId)
          .where("deviceName", "is", null)
          .where("revokedAt", "is", null)
          .execute();
      });
  },
};
