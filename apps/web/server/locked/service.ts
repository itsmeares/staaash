import { getPrisma, Prisma } from "@staaash/db/client";
import { z } from "zod";

import { env } from "@/lib/env";
import { authCrypto } from "@/server/auth/crypto";
import { AuthError } from "@/server/auth/errors";
import { filesService } from "@/server/files/service";
import { isLockedOpen, type Session } from "@/server/http/core";

/** Locked closes after this long without a click or key press. */
const LOCKED_OPEN_MS = 15 * 60_000;
const FREE_TRIES = 5;
const WAIT_MINUTES = [1, 5, 15, 60];

const pinSchema = z.string().regex(/^\d{6,32}$/, "Use 6 to 32 digits.");

const lockedErrors = {
  LOCKED_BROWSER_ONLY: [403, "Locked opens only in a browser."],
  LOCKED_NO_PIN: [409, "Set a PIN for Locked first."],
  LOCKED_PIN_EXISTS: [409, "Locked already has a PIN."],
  LOCKED_PIN_WRONG: [401, "That PIN is wrong."],
  LOCKED_PASSWORD_WRONG: [401, "That is not your password."],
  LOCKED_NO_PASSWORD: [
    409,
    "Your account has no password. Ask the owner of this server to clear your PIN.",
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
  await getPrisma().session.update({
    where: { id: sessionId },
    data: { lockedUntil },
  });
  return lockedUntil;
};

/** A new PIN closes Locked everywhere else this person is signed in. */
const closeOtherBrowsers = (userId: string, keepSessionId: string | null) =>
  getPrisma().session.updateMany({
    where: {
      userId,
      lockedUntil: { not: null },
      ...(keepSessionId ? { id: { not: keepSessionId } } : {}),
    },
    data: { lockedUntil: null },
  });

const passwordResetAllowed = (passwordHash: string | null) =>
  passwordHash !== null && (env.oidc?.passwordLogin ?? true);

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
      openUntil: open ? session.lockedUntil!.toISOString() : null,
      retryAt:
        user.lockedPinRetryAt && user.lockedPinRetryAt > now
          ? user.lockedPinRetryAt.toISOString()
          : null,
      // Shown once, on the setup screen after the owner cleared the PIN.
      clearedAt:
        user.lockedPinHash === null && user.lockedPinClearedAt
          ? user.lockedPinClearedAt.toISOString()
          : null,
      canResetWithPassword: passwordResetAllowed(user.passwordHash),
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
    return (await openFor(session.id, now)).toISOString();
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

  /** Forgot PIN: the account password proves who it is, and shares the wait. */
  async resetPin(
    session: Session,
    password: string,
    newPin: string,
    now = new Date(),
  ) {
    assertBrowser(session);
    const hash = await authCrypto.hashPassword(pinSchema.parse(newPin));
    const { passwordHash } = await readPinState(session.user.id);
    if (!passwordResetAllowed(passwordHash)) {
      throw new LockedError("LOCKED_NO_PASSWORD");
    }
    await claimTry(session.user.id, now);
    if (!(await authCrypto.verifyPassword(password, passwordHash!))) {
      return failedTry(session.user.id, "LOCKED_PASSWORD_WRONG");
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
   * The owner's way out for someone with no password. Their files stay as
   * they are; they set a new PIN and are told the owner cleared the old one.
   */
  async clearPin(ownerUserId: string, targetUserId: string, now = new Date()) {
    const target = await getPrisma().user.findUnique({
      where: { id: targetUserId },
      select: { passwordHash: true },
    });
    if (!target) throw new AuthError("USER_NOT_FOUND");
    // Someone at the owner's open browser must not get around the PIN here.
    if (targetUserId === ownerUserId && target.passwordHash !== null) {
      throw new LockedError("LOCKED_OWN_PIN");
    }
    await getPrisma().user.update({
      where: { id: targetUserId },
      data: {
        lockedPinHash: null,
        lockedPinFailures: 0,
        lockedPinRetryAt: null,
        lockedPinClearedAt: now,
      },
    });
    await closeOtherBrowsers(targetUserId, null);
  },
};
