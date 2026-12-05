import { getPrisma, Prisma } from "@staaash/db/client";
import { z } from "zod";

import { env } from "@/lib/env";
import { authCrypto } from "@/server/auth/crypto";
import { AuthError } from "@/server/auth/errors";
import { filesService } from "@/server/files/service";
import { isLockedOpen, type Session } from "@/server/http/core";

/** Locked closes after this long without a click or key press. */
const LOCKED_OPEN_MS = 15 * 60_000;
/** How long after signing in again on Forgot PIN this browser may pick a PIN. */
const RESET_WINDOW_MS = 10 * 60_000;
const FREE_TRIES = 5;
const WAIT_MINUTES = [1, 5, 15, 60];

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
  LOCKED_WAIT: [429, "Too many wrong tries. Wait, then try again."],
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
  getPrisma().user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      lockedPinHash: true,
      lockedPinRetryAt: true,
      lockedPinClearedAt: true,
      passwordHash: true,
      oidcSubject: true,
    },
  });

/**
 * Counts a try before checking it, in one row update, so tries sent at the
 * same moment can't skip the wait. A right answer clears the count after.
 */
const claimTry = async (userId: string, now: Date) => {
  const steps = WAIT_MINUTES.map(
    (minutes, index) =>
      Prisma.sql`WHEN "lockedPinFailures" + 1 ${index === WAIT_MINUTES.length - 1 ? Prisma.sql`>=` : Prisma.sql`=`} ${FREE_TRIES + index} THEN ${now}::timestamp + make_interval(mins => ${minutes})`,
  );
  const [claimed] = await getPrisma().$queryRaw<{ id: string }[]>`
    UPDATE "User" SET "lockedPinFailures" = "lockedPinFailures" + 1,
      "lockedPinRetryAt" = CASE ${Prisma.join(steps, " ")} ELSE NULL END
    WHERE id = ${userId} AND ("lockedPinRetryAt" IS NULL OR "lockedPinRetryAt" <= ${now})
    RETURNING id`;
  if (!claimed) {
    const { lockedPinRetryAt } = await readPinState(userId);
    throw new LockedError("LOCKED_WAIT", {
      retryAt: (lockedPinRetryAt ?? now).toISOString(),
    });
  }
};

const clearTries = (userId: string) =>
  getPrisma().user.update({
    where: { id: userId },
    data: { lockedPinFailures: 0, lockedPinRetryAt: null },
  });

const failedTry = async (
  userId: string,
  code: "LOCKED_PIN_WRONG" | "LOCKED_PASSWORD_WRONG",
) => {
  const { lockedPinRetryAt } = await readPinState(userId);
  throw new LockedError(
    code,
    lockedPinRetryAt ? { retryAt: lockedPinRetryAt.toISOString() } : undefined,
  );
};

/** A counted password try for Forgot PIN that throws unless it is right. */
const checkPassword = async (userId: string, password: string, now: Date) => {
  const { passwordHash } = await readPinState(userId);
  if (!passwordResetAllowed(passwordHash)) {
    throw new LockedError("LOCKED_NO_PASSWORD");
  }
  await claimTry(userId, now);
  if (!(await authCrypto.verifyPassword(password, passwordHash!))) {
    await failedTry(userId, "LOCKED_PASSWORD_WRONG");
  }
};

const resetReady = async (sessionId: string, now: Date) => {
  const row = await getPrisma().session.findUnique({
    where: { id: sessionId },
    select: { lockedResetUntil: true },
  });
  return !!row?.lockedResetUntil && row.lockedResetUntil > now;
};

/** A counted PIN try that throws unless the PIN is right. */
const checkPin = async (userId: string, pin: string, now: Date) => {
  const { lockedPinHash } = await readPinState(userId);
  if (!lockedPinHash) throw new LockedError("LOCKED_NO_PIN");
  await claimTry(userId, now);
  if (!(await authCrypto.verifyPassword(pin, lockedPinHash))) {
    await failedTry(userId, "LOCKED_PIN_WRONG");
  }
};

const openFor = async (sessionId: string, now: Date) => {
  const lockedUntil = new Date(now.getTime() + LOCKED_OPEN_MS);
  // Opening also ends a Forgot PIN window, so one sign-in sets one PIN.
  await getPrisma().session.update({
    where: { id: sessionId },
    data: { lockedUntil, lockedResetUntil: null },
  });
  return lockedUntil;
};

/**
 * A new PIN closes Locked everywhere else this person is signed in, and ends
 * any Forgot PIN window there, so it can't replace the new PIN.
 */
const closeOtherBrowsers = (userId: string, keepSessionId: string) =>
  getPrisma().session.updateMany({
    where: {
      userId,
      OR: [{ lockedUntil: { not: null } }, { lockedResetUntil: { not: null } }],
      id: { not: keepSessionId },
    },
    data: { lockedUntil: null, lockedResetUntil: null },
  });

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
        user.lockedPinRetryAt && user.lockedPinRetryAt > now
          ? user.lockedPinRetryAt.toISOString()
          : null,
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
    const { count } = await getPrisma().user.updateMany({
      where: { id: session.user.id, lockedPinHash: null },
      data: {
        lockedPinHash: hash,
        lockedPinFailures: 0,
        lockedPinRetryAt: null,
        lockedPinClearedAt: null,
      },
    });
    if (count !== 1) throw new LockedError("LOCKED_PIN_EXISTS");
    await openFor(session.id, now);
  },

  async unlock(session: Session, pin: string, now = new Date()) {
    assertBrowser(session);
    await checkPin(session.user.id, pin, now);
    await clearTries(session.user.id);
    await filesService.ensureLockedRoot(session.user.id);
    await openFor(session.id, now);
  },

  async lock(session: Session) {
    await getPrisma().session.update({
      where: { id: session.id },
      data: { lockedUntil: null },
    });
  },

  /** A click or key press keeps Locked open; a page left alone does not. */
  async touch(session: Session, now = new Date()) {
    if (!isLockedOpen(session, now)) return null;
    // The session was read when the request came in. A Lock saved since
    // then must win, so the update checks again instead of reopening.
    const { count } = await getPrisma().session.updateMany({
      where: { id: session.id, lockedUntil: { gt: now } },
      data: {
        lockedUntil: new Date(now.getTime() + LOCKED_OPEN_MS),
        lockedResetUntil: null,
      },
    });
    return count === 1 ? LOCKED_OPEN_MS : null;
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
    await getPrisma().user.update({
      where: { id: session.user.id },
      data: {
        lockedPinHash: hash,
        lockedPinFailures: 0,
        lockedPinRetryAt: null,
      },
    });
    await closeOtherBrowsers(session.user.id, session.id);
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
    const user = await getPrisma().user.findUniqueOrThrow({
      where: { id: session.user.id },
      select: { oidcIssuer: true, oidcSubject: true, passwordHash: true },
    });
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
    await getPrisma().session.update({
      where: { id: session.id },
      data: { lockedResetUntil: new Date(now.getTime() + RESET_WINDOW_MS) },
    });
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
    await getPrisma().user.update({
      where: { id: session.user.id },
      data: {
        lockedPinHash: hash,
        lockedPinFailures: 0,
        lockedPinRetryAt: null,
        lockedPinClearedAt: null,
      },
    });
    await closeOtherBrowsers(session.user.id, session.id);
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
    const target = await getPrisma().user.findUnique({
      where: { id: targetUserId },
      select: { id: true },
    });
    if (!target) throw new AuthError("USER_NOT_FOUND");
    await getPrisma().$transaction([
      getPrisma().user.update({
        where: { id: targetUserId },
        data: {
          lockedPinHash: null,
          lockedPinFailures: 0,
          lockedPinRetryAt: null,
          lockedPinClearedAt: now,
        },
      }),
      getPrisma().session.updateMany({
        where: { userId: targetUserId, deviceName: null, revokedAt: null },
        data: { revokedAt: now, lockedUntil: null, lockedResetUntil: null },
      }),
    ]);
  },
};
