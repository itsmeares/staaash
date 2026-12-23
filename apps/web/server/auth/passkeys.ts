import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { getDb } from "@staaash/db/client";

import { AuthError } from "@/server/auth/errors";
import { getBaseUrl } from "@/server/request";

/** How long the device may take, from the first tap to the answer. */
const ANSWER_MS = 5 * 60_000;

/** Browsers tie a passkey to a domain name, so an address has none. */
export const readPasskeyHost = (headers: Headers) => {
  const { host, hostname } = new URL(getBaseUrl(headers));
  if (hostname.startsWith("[") || isIP(hostname)) return null;
  // The browser says which scheme it was. It offers passkeys only over HTTPS,
  // or on localhost, so a proxy that hides the scheme changes nothing.
  const origins = ["https", "http"].map(
    (scheme) => new URL(`${scheme}://${host}`).origin,
  );
  return { name: hostname, origins };
};

export type PasskeyHost = ReturnType<typeof readPasskeyHost>;

const requireHost = (host: PasskeyHost) => {
  if (!host) throw new AuthError("PASSKEY_NEEDS_DOMAIN");
  return host;
};

/** What a challenge is good for: signing in, or a new passkey of one person. */
const SIGN_IN = "sign-in";
const addingTo = (userId: string) => `add:${userId}`;

const HEAD_BYTES = 22;

// Gone after a restart, like `spent`. An answer from before it would otherwise
// work a second time.
const challengeKey = randomBytes(32);

const sign = (purpose: string, head: Buffer) =>
  createHmac("sha256", challengeKey)
    .update(`${purpose}:`)
    .update(head)
    .digest();

/**
 * Random bytes, when they run out, and a signature over both. The server knows
 * its own challenge again without keeping it, so nobody can fill the memory of
 * the server by asking for many.
 */
const makeChallenge = (purpose: string, now: Date) => {
  const head = randomBytes(HEAD_BYTES);
  head.writeUIntBE(now.getTime() + ANSWER_MS, 16, 6);
  return new Uint8Array(Buffer.concat([head, sign(purpose, head)]));
};

const isOurChallenge = (purpose: string, challenge: string, now: Date) => {
  const bytes = Buffer.from(challenge, "base64url");
  const head = bytes.subarray(0, HEAD_BYTES);
  const signature = bytes.subarray(HEAD_BYTES);
  const expected = sign(purpose, head);
  return (
    signature.length === expected.length &&
    timingSafeEqual(signature, expected) &&
    head.readUIntBE(16, 6) > now.getTime()
  );
};

/** Challenges that were answered already, until they run out. */
const spent = new Map<string, number>();

const spend = (challenge: string, now: Date) => {
  for (const [old, until] of spent) {
    if (until > now.getTime()) break;
    spent.delete(old);
  }
  if (spent.has(challenge)) return false;
  spent.set(challenge, now.getTime() + ANSWER_MS);
  return true;
};

export const hasPasskeysFor = async (host: PasskeyHost) =>
  host !== null &&
  (await getDb()
    .selectFrom("Passkey")
    .select("id")
    .where("host", "=", host.name)
    .limit(1)
    .executeTakeFirst()) !== undefined;

/** A person's passkeys as Settings lists them, newest first. */
export const listPasskeys = async (userId: string) => {
  const rows = await getDb()
    .selectFrom("Passkey")
    .select(["id", "name", "host", "createdAt", "lastUsedAt"])
    .where("userId", "=", userId)
    .orderBy("createdAt", "desc")
    .execute();
  return rows.map(({ createdAt, lastUsedAt, ...row }) => ({
    ...row,
    createdAt: createdAt.toISOString(),
    lastUsedAt: lastUsedAt?.toISOString() ?? null,
  }));
};

/** What the browser needs to make a passkey. */
export const startPasskey = async (
  user: { id: string; email: string; displayName: string | null },
  instanceName: string,
  given: PasskeyHost,
  now: Date,
) => {
  const host = requireHost(given);
  const known = await getDb()
    .selectFrom("Passkey")
    .select(["credentialId", "transports"])
    .where("userId", "=", user.id)
    .where("host", "=", host.name)
    .execute();
  return generateRegistrationOptions({
    rpID: host.name,
    rpName: instanceName,
    userID: new TextEncoder().encode(user.id),
    userName: user.email,
    userDisplayName: user.displayName ?? user.email,
    challenge: makeChallenge(addingTo(user.id), now),
    timeout: ANSWER_MS,
    // One per device is enough.
    excludeCredentials: known.map(({ credentialId, transports }) => ({
      id: credentialId,
      transports: transports as AuthenticatorTransport[],
    })),
    authenticatorSelection: {
      // The passkey knows whose it is, so nobody types an email.
      residentKey: "required",
      // It stands in for the password and the code: the device, and the finger,
      // face or PIN of the person who holds it.
      userVerification: "required",
    },
  });
};

export const addPasskey = async (
  { id: sessionId, user: { id: userId } }: { id: string; user: { id: string } },
  response: RegistrationResponseJSON,
  given: PasskeyHost,
  name: string,
  now: Date,
) => {
  const host = requireHost(given);
  let answered = "";
  // The library throws for each thing that does not fit.
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge: (challenge) => {
      answered = challenge;
      return isOurChallenge(addingTo(userId), challenge, now);
    },
    expectedOrigin: host.origins,
    expectedRPID: host.name,
  }).catch(() => null);
  if (!result?.verified || !spend(answered, now)) {
    throw new AuthError("PASSKEY_NOT_ADDED");
  }
  const { credential } = result.registrationInfo;
  const added = await getDb()
    .transaction()
    .execute(async (tx) => {
      // A new password signs this session out and may delete the passkeys. This
      // waits for one that is halfway, and holds back one that comes now.
      await tx
        .selectFrom("User")
        .select("id")
        .where("id", "=", userId)
        .forShare()
        .execute();
      const session = await tx
        .selectFrom("Session")
        .select("id")
        .where("id", "=", sessionId)
        .where("revokedAt", "is", null)
        .executeTakeFirst();
      if (!session) return;
      return tx
        .insertInto("Passkey")
        .values({
          userId,
          credentialId: credential.id,
          publicKey: Buffer.from(credential.publicKey).toString("base64url"),
          counter: credential.counter,
          transports: credential.transports ?? [],
          host: host.name,
          name,
        })
        .onConflict((conflict) => conflict.column("credentialId").doNothing())
        .returning("id")
        .executeTakeFirst();
    });
  if (!added) throw new AuthError("PASSKEY_NOT_ADDED");
};

export const deletePasskey = (userId: string, passkeyId: string) =>
  getDb()
    .deleteFrom("Passkey")
    .where("id", "=", passkeyId)
    .where("userId", "=", userId)
    .execute();

/** What the browser needs to ask for a passkey. It finds the right one itself. */
export const askForPasskey = async (given: PasskeyHost, now = new Date()) =>
  generateAuthenticationOptions({
    rpID: requireHost(given).name,
    challenge: makeChallenge(SIGN_IN, now),
    timeout: ANSWER_MS,
    userVerification: "required",
  });

/** The passkey that gave this answer. Each answer works once. */
export const checkPasskey = async (
  response: AuthenticationResponseJSON,
  given: PasskeyHost,
  now: Date,
) => {
  const host = requireHost(given);
  const passkey = await getDb()
    .selectFrom("Passkey")
    .selectAll()
    .where("credentialId", "=", String(response.id))
    .where("host", "=", host.name)
    .executeTakeFirst();
  if (!passkey) throw new AuthError("PASSKEY_WRONG");
  let answered = "";
  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge: (challenge) => {
      answered = challenge;
      return isOurChallenge(SIGN_IN, challenge, now);
    },
    expectedOrigin: host.origins,
    expectedRPID: host.name,
    credential: {
      id: passkey.credentialId,
      publicKey: new Uint8Array(Buffer.from(passkey.publicKey, "base64url")),
      counter: Number(passkey.counter),
    },
  }).catch(() => null);
  if (!result?.verified || !spend(answered, now)) {
    throw new AuthError("PASSKEY_WRONG");
  }
  await getDb()
    .updateTable("Passkey")
    .set({
      counter: BigInt(result.authenticationInfo.newCounter),
      lastUsedAt: now,
    })
    .where("id", "=", passkey.id)
    .execute();
  return passkey;
};

/** Waits for a delete that is halfway. */
export const passkeyExists = async (passkeyId: string) =>
  (await getDb()
    .selectFrom("Passkey")
    .select("id")
    .where("id", "=", passkeyId)
    .forShare()
    .executeTakeFirst()) !== undefined;
