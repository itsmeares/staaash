import {
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";

import { getDb, sql } from "@staaash/db/client";

import { authCrypto, getAuthSecret } from "@/server/auth/crypto";
import { AuthError } from "@/server/auth/errors";
import type { KnownBrowser } from "@/server/auth/known-browser";
import { claimTry, clearTries, signInTryKey } from "@/server/auth/wrong-tries";

/** What every authenticator app takes when a QR code says nothing else. */
const SLOT_SECONDS = 30;
const DIGITS = 6;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const RECOVERY_CODES = 10;
/** No letters that look alike, and none that need Shift. */
const RECOVERY_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const RECOVERY_LENGTH = 10;
/** How long the QR code of a setup stays good. */
const SETUP_MS = 15 * 60_000;

const toBase32 = (bytes: Buffer) => {
  const bits = [...bytes]
    .map((byte) => byte.toString(2).padStart(8, "0"))
    .join("");
  return bits.replaceAll(/.{1,5}/g, (part) =>
    BASE32.charAt(parseInt(part.padEnd(5, "0"), 2)),
  );
};

const slotOf = (now: Date) => Math.floor(now.getTime() / 1000 / SLOT_SECONDS);

/** The code an authenticator app shows in this time slot (RFC 6238). */
// Exported for its tests.
// fallow-ignore-next-line unused-export
export const codeAt = (secret: string, slot: number) => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(slot));
  const mac = createHmac("sha1", Buffer.from(secret, "base64url"))
    .update(counter)
    .digest();
  const number = mac.readUInt32BE(mac[19]! & 0xf) & 0x7fffffff;
  return String(number % 10 ** DIGITS).padStart(DIGITS, "0");
};

/** The slot a code belongs to. One before and one after, for a clock that is off. */
const findSlot = (secret: string, code: string, now: Date) => {
  const current = slotOf(now);
  return (
    [current, current - 1, current + 1].find((slot) =>
      timingSafeEqual(Buffer.from(codeAt(secret, slot)), Buffer.from(code)),
    ) ?? null
  );
};

// People type codes with spaces, dashes and capitals.
const tidy = (code: string) => code.toLowerCase().replaceAll(/[\s-]/g, "");
const isAppCode = (code: string) => /^\d{6}$/.test(code);

/** A right code, used up in the same statement so it never works twice. */
const useCode = async (userId: string, typed: string, now: Date) => {
  const code = tidy(typed);
  if (!isAppCode(code)) {
    const hash = authCrypto.hashOpaqueToken(code);
    const { numUpdatedRows } = await getDb()
      .updateTable("User")
      .set({
        recoveryCodeHashes: sql`array_remove("recoveryCodeHashes", ${hash})`,
      })
      .where("id", "=", userId)
      .where(sql<boolean>`${hash} = ANY("recoveryCodeHashes")`)
      .executeTakeFirst();
    return numUpdatedRows > 0n;
  }
  const user = await getDb()
    .selectFrom("User")
    .select("twoStepSecret")
    .where("id", "=", userId)
    .executeTakeFirst();
  const slot = user?.twoStepSecret && findSlot(user.twoStepSecret, code, now);
  if (!slot) return false;
  const { numUpdatedRows } = await getDb()
    .updateTable("User")
    .set({ twoStepLastSlot: slot })
    .where("id", "=", userId)
    .where("twoStepSecret", "=", user!.twoStepSecret)
    .where((eb) =>
      eb.or([
        eb("twoStepLastSlot", "is", null),
        eb("twoStepLastSlot", "<", slot),
      ]),
    )
    .executeTakeFirst();
  return numUpdatedRows > 0n;
};

/**
 * The second step of a sign-in, after the right password. Wrong codes count
 * apart from wrong passwords: a right password clears its own count, and must
 * not give someone who knows it a fresh set of guesses at the code.
 */
export const checkSignInCode = async (
  userId: string,
  code: string | undefined,
  knownBrowser: KnownBrowser | null | undefined,
  now: Date,
) => {
  if (!code?.trim()) throw new AuthError("CODE_REQUIRED");
  await getAuthSecret();
  const key = signInTryKey(userId, knownBrowser, "code");
  await claimTry(key, now);
  if (!(await useCode(userId, code, now))) throw new AuthError("CODE_WRONG");
  await clearTries(key);
};

const makeRecoveryCodes = async () => {
  await getAuthSecret();
  const codes = Array.from({ length: RECOVERY_CODES }, () =>
    Array.from({ length: RECOVERY_LENGTH }, () =>
      RECOVERY_ALPHABET.charAt(randomInt(RECOVERY_ALPHABET.length)),
    ).join(""),
  );
  return {
    hashes: codes.map(authCrypto.hashOpaqueToken),
    /** Shown once, in two halves that are easier to copy by hand. */
    shown: codes.map((code) => `${code.slice(0, 5)}-${code.slice(5)}`),
  };
};

const readSecret = (userId: string) =>
  getDb()
    .selectFrom("User")
    .select(["twoStepSecret", "twoStepLastSlot"])
    .where("id", "=", userId)
    .executeTakeFirstOrThrow();
type Current = Awaited<ReturnType<typeof readSecret>>;

/**
 * Signed together with what it replaces, so a setup is over once it was used,
 * another one was, or two-step sign-in was turned off.
 */
const sign = async (
  userId: string,
  current: Current,
  secret: string,
  expiresAt: string,
) =>
  createHmac("sha256", await getAuthSecret())
    .update(
      `two-step:${userId}.${current.twoStepSecret ?? current.twoStepLastSlot}.${secret}.${expiresAt}`,
    )
    .digest();

/**
 * A new secret for an authenticator app. Nothing is saved until a code from
 * the app proves that it works; until then the browser holds the setup, signed
 * so it cannot be made up.
 */
export const startTwoStep = async (
  user: { id: string; email: string },
  instanceName: string,
  now = new Date(),
) => {
  const bytes = randomBytes(20);
  const secret = bytes.toString("base64url");
  const expiresAt = String(now.getTime() + SETUP_MS);
  const signature = (
    await sign(user.id, await readSecret(user.id), secret, expiresAt)
  ).toString("base64url");
  const key = toBase32(bytes);
  // A colon would split the name the app shows.
  const issuer = encodeURIComponent(instanceName.replaceAll(":", " "));
  return {
    setup: `${secret}.${expiresAt}.${signature}`,
    key,
    url: `otpauth://totp/${issuer}:${encodeURIComponent(user.email)}?secret=${key}&issuer=${issuer}`,
  };
};

const openSetup = async (
  userId: string,
  current: Current,
  setup: string,
  now: Date,
) => {
  const [secret = "", expiresAt = "", signature = ""] = setup.split(".");
  const expected = await sign(userId, current, secret, expiresAt);
  const actual = Buffer.from(signature, "base64url");
  if (
    actual.length !== expected.length ||
    !timingSafeEqual(actual, expected) ||
    Number(expiresAt) <= now.getTime()
  ) {
    throw new AuthError("TWO_STEP_SETUP_EXPIRED");
  }
  return secret;
};

/** Turns two-step sign-in on, or moves it to another app. Returns the recovery codes. */
export const confirmTwoStep = async (
  userId: string,
  setup: string,
  typed: string,
  now = new Date(),
) => {
  const current = await readSecret(userId);
  const secret = await openSetup(userId, current, setup, now);
  const code = tidy(typed);
  const slot = isAppCode(code) ? findSlot(secret, code, now) : null;
  if (slot === null) throw new AuthError("CODE_WRONG");
  const { hashes, shown } = await makeRecoveryCodes();
  const { numUpdatedRows } = await getDb()
    .updateTable("User")
    .set({
      twoStepSecret: secret,
      twoStepLastSlot: slot,
      recoveryCodeHashes: hashes,
    })
    .where("id", "=", userId)
    .where("twoStepSecret", "is not distinct from", current.twoStepSecret)
    .executeTakeFirst();
  if (!numUpdatedRows) throw new AuthError("TWO_STEP_SETUP_EXPIRED");
  return shown;
};

/** Ten new recovery codes. The old ones stop working. */
export const renewRecoveryCodes = async (userId: string) => {
  const { hashes, shown } = await makeRecoveryCodes();
  const { numUpdatedRows } = await getDb()
    .updateTable("User")
    .set({ recoveryCodeHashes: hashes })
    .where("id", "=", userId)
    .where("twoStepSecret", "is not", null)
    .executeTakeFirst();
  if (!numUpdatedRows) throw new AuthError("TWO_STEP_OFF");
  return shown;
};

export const turnOffTwoStep = (userId: string) =>
  getDb()
    .updateTable("User")
    // The last slot stays: it tells a setup from before this apart.
    .set({ twoStepSecret: null, recoveryCodeHashes: [] })
    .where("id", "=", userId)
    .execute();
