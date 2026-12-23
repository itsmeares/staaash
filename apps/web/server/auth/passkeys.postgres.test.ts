import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { getDb } from "@staaash/db/client";
import { afterEach, beforeAll, expect, it, vi } from "vite-plus/test";

import { authCrypto } from "@/server/auth/crypto";
import { listPasskeys } from "@/server/auth/passkeys";
import { authService } from "@/server/auth/service";
import { SESSION_COOKIE_NAME } from "@/server/auth/session";
import { confirmTwoStep, codeAt, startTwoStep } from "@/server/auth/two-step";
import { app } from "@/server/http/app";

const db = getDb();
const PASSWORD = "correct horse battery";
const HOST = "drive.example.com";

beforeAll(() =>
  db
    .insertInto("Instance")
    .values({
      id: "singleton",
      name: "Home",
      authSecret: "test-only",
      storageProtocolVersion: 2,
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({ storageProtocolVersion: 2 }),
    )
    .execute(),
);
afterEach(() => vi.useRealTimers());

const person = async (isOwner = false) => {
  const id = randomUUID();
  await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@passkey.test`,
      storageId: id,
      isOwner,
      isAdmin: isOwner,
      passwordHash: await authCrypto.hashPassword(PASSWORD),
    })
    .execute();
  await db
    .insertInto("UserPreference")
    .values({ userId: id, onboardingCompletedAt: new Date() })
    .execute();
  const { session } = await call("/api/auth/sign-in", {
    body: { email: `${id}@passkey.test`, password: PASSWORD },
  });
  return { id, cookie: session! };
};

const call = async (
  pathname: string,
  {
    body = {},
    cookie,
    host = HOST,
    method = "POST",
  }: { body?: unknown; cookie?: string; host?: string; method?: string } = {},
) => {
  const response = await app.request(`http://${host}${pathname}`, {
    method,
    headers: {
      host,
      origin: `https://${host}`,
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/150.0",
      ...(cookie ? { cookie } : {}),
    },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, any>,
    session: response.headers
      .getSetCookie()
      .map((line) => line.split(";")[0]!)
      .find((line) => line.startsWith(`${SESSION_COOKIE_NAME}=`)),
  };
};

const sha256 = (value: string | Buffer) =>
  createHash("sha256").update(value).digest();
const text = (value: string) =>
  Buffer.concat([Buffer.from([0x60 | value.length]), Buffer.from(value)]);

const PRESENT = 0x01;
const VERIFIED = 0x04;
const HAS_KEY = 0x40;

/** A device that holds one passkey, written from the WebAuthn standard. */
const device = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const { x, y } = publicKey.export({ format: "jwk" });
  const id = randomBytes(16);
  let uses = 0;
  const answer = (type: string, challenge: string, origin: string) =>
    Buffer.from(JSON.stringify({ type, challenge, origin }));
  const state = (rpId: string, flags: number) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(uses);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), count]);
  };
  const envelope = { id: id.toString("base64url"), type: "public-key" };
  return {
    make: (options: Record<string, any>, origin = `https://${HOST}`) => {
      const key = Buffer.concat([
        // {1: 2, 3: -7, -1: 1, -2: x, -3: y} as CBOR
        Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 32]),
        Buffer.from(x!, "base64url"),
        Buffer.from([0x22, 0x58, 32]),
        Buffer.from(y!, "base64url"),
      ]);
      const authData = Buffer.concat([
        state(options.rp.id, PRESENT | VERIFIED | HAS_KEY),
        Buffer.alloc(16),
        Buffer.from([0, id.length]),
        id,
        key,
      ]);
      const attestation = Buffer.concat([
        Buffer.from([0xa3]),
        text("fmt"),
        text("none"),
        text("attStmt"),
        Buffer.from([0xa0]),
        text("authData"),
        Buffer.from([0x58, authData.length]),
        authData,
      ]);
      return {
        ...envelope,
        rawId: envelope.id,
        clientExtensionResults: {},
        response: {
          clientDataJSON: answer(
            "webauthn.create",
            options.challenge,
            origin,
          ).toString("base64url"),
          attestationObject: attestation.toString("base64url"),
          transports: ["internal"],
        },
      };
    },
    use: (
      options: Record<string, any>,
      { origin = `https://${HOST}`, flags = PRESENT | VERIFIED } = {},
    ) => {
      uses += 1;
      const client = answer("webauthn.get", options.challenge, origin);
      const authData = state(options.rpId, flags);
      return {
        ...envelope,
        rawId: envelope.id,
        clientExtensionResults: {},
        response: {
          clientDataJSON: client.toString("base64url"),
          authenticatorData: authData.toString("base64url"),
          signature: sign(
            "sha256",
            Buffer.concat([authData, sha256(client)]),
            privateKey,
          ).toString("base64url"),
        },
      };
    },
  };
};

const add = async (cookie: string, phone = device()) => {
  const { body: options } = await call("/api/user/passkeys/options", {
    cookie,
  });
  const added = await call("/api/user/passkeys", {
    cookie,
    body: { response: phone.make(options) },
  });
  expect(added.status).toBe(200);
  return phone;
};

const ask = async (host = HOST) =>
  (await call("/api/auth/passkey/options", { host })).body;
const enter = (response: unknown, host = HOST) =>
  call("/api/auth/passkey", { body: { response }, host });

const settings = async (cookie: string) =>
  (await call("/api/views/settings", { cookie, method: "GET" })).body;

it("signs someone in without the password and the code", async () => {
  const { id, cookie } = await person();
  const entry = await call("/api/views/entry", {
    method: "GET",
    host: "new.example.com",
  });
  expect(entry.body.passkeys).toBe(false);
  const phone = await add(cookie);

  const user = await db
    .selectFrom("User")
    .select(["id", "email"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  const { setup } = await startTwoStep(user, "Home");
  const slot = Math.floor(Date.now() / 30_000);
  await confirmTwoStep(id, setup, codeAt(setup.split(".")[0]!, slot));

  const { status, session } = await enter(phone.use(await ask()));
  expect(status).toBe(200);
  const { profile } = await settings(session!);
  expect(profile.email).toBe(user.email);
  expect(profile.passkeys).toEqual([
    expect.objectContaining({ name: "Chrome on Windows", host: HOST }),
  ]);
  expect(profile.passkeys[0].lastUsedAt).not.toBeNull();
  expect(
    (await call("/api/views/entry", { method: "GET" })).body.passkeys,
  ).toBe(true);
});

it("takes an answer once, in time, from this address and after the finger", async () => {
  const { cookie } = await person();
  const phone = await add(cookie);

  const used = phone.use(await ask());
  expect((await enter(used)).status).toBe(200);
  expect((await enter(used)).body.code).toBe("PASSKEY_WRONG");

  const refused = [
    phone.use(await ask(), { origin: "https://drive.example.evil" }),
    phone.use(await ask(), { flags: PRESENT }),
    phone.use({ ...(await ask()), rpId: "example.evil" }),
    phone.use({
      ...(await ask()),
      challenge: randomBytes(54).toString("base64url"),
    }),
    // Someone else's device that claims to be this one.
    { ...device().use(await ask()), id: used.id, rawId: used.id },
  ];
  for (const response of refused)
    expect((await enter(response)).status).toBe(401);

  const old = await ask();
  vi.useFakeTimers({ now: Date.now() + 6 * 60_000, toFake: ["Date"] });
  expect((await enter(phone.use(old))).status).toBe(401);
  vi.useRealTimers();
  expect((await enter(phone.use(await ask()))).status).toBe(200);
});

it("does not take a challenge for one thing as the answer to another", async () => {
  const [one, two] = [await person(), await person()];
  const { body: options } = await call("/api/user/passkeys/options", {
    cookie: one.cookie,
  });
  const response = device().make(options);
  const stolen = await call("/api/user/passkeys", {
    cookie: two.cookie,
    body: { response },
  });
  expect(stolen.body.code).toBe("PASSKEY_NOT_ADDED");
  const signInChallenge = device().make({ ...options, ...(await ask()) });
  expect(
    (
      await call("/api/user/passkeys", {
        cookie: one.cookie,
        body: { response: signInChallenge },
      })
    ).status,
  ).toBe(400);
  const phone = await add(one.cookie);
  expect((await enter(phone.use({ rpId: HOST, ...options }))).status).toBe(401);
});

it("asks for the password unless they just signed in", async () => {
  const { id, cookie } = await person();
  await db
    .updateTable("Session")
    .set({ createdAt: new Date(Date.now() - 60 * 60_000) })
    .where("userId", "=", id)
    .execute();
  const start = (body: unknown) =>
    call("/api/user/passkeys/options", { cookie, body });
  expect((await start({})).body.code).toBe("PASSWORD_NEEDED");
  expect((await start({ password: "wrong" })).status).toBe(400);
  expect((await start({ password: PASSWORD })).status).toBe(200);
});

it("stops working once it is deleted, the account is off or the owner deletes it with a reset", async () => {
  const owner = await person(true);
  const one = await person();
  const phone = await add(one.cookie);
  const other = await person();
  const [passkey] = (await settings(one.cookie)).profile.passkeys;

  const remove = (cookie: string) =>
    call(`/api/user/passkeys/${passkey.id}`, { cookie, method: "DELETE" });
  await remove(other.cookie);
  expect((await enter(phone.use(await ask()))).status).toBe(200);
  await remove(one.cookie);
  expect((await enter(phone.use(await ask()))).status).toBe(401);

  const again = await add(one.cookie);
  await authService.turnOffUser(owner.id, one.id);
  expect((await enter(again.use(await ask()))).body.code).toBe(
    "ACCOUNT_DISABLED",
  );
  await authService.turnOnUser(owner.id, one.id);
  expect((await enter(again.use(await ask()))).status).toBe(200);
  const reset = (deletePasskeys: boolean) =>
    authService.resetTemporaryPassword(owner.id, one.id, {
      temporaryPassword: PASSWORD,
      confirmTemporaryPassword: PASSWORD,
      requirePasswordChange: false,
      deletePasskeys,
    });
  // A forgotten password is no reason to lose them.
  await reset(false);
  expect((await enter(again.use(await ask()))).status).toBe(200);
  await reset(true);
  expect((await enter(again.use(await ask()))).status).toBe(401);
});

it("says why there are none at a number address", async () => {
  const { cookie } = await person();
  for (const host of ["192.168.1.10:2113", "[fd00::1]:2113"]) {
    const { status, body } = await call("/api/user/passkeys/options", {
      cookie,
      host,
    });
    expect([status, body.code]).toEqual([409, "PASSKEY_NEEDS_DOMAIN"]);
  }
});

/** What a reset that deletes passkeys does, stopped just before it is saved. */
const duringReset = async <T>(userId: string, work: () => Promise<T>) => {
  let working: Promise<T>;
  await db.transaction().execute(async (tx) => {
    await tx
      .updateTable("User")
      .set({ passwordChangeRequiredAt: new Date() })
      .where("id", "=", userId)
      .execute();
    await tx.deleteFrom("Passkey").where("userId", "=", userId).execute();
    await tx
      .updateTable("Session")
      .set({ revokedAt: new Date() })
      .where("userId", "=", userId)
      .execute();
    working = work();
    await Promise.race([working, delay(500)]);
  });
  return working!;
};

it("adds no passkey and signs nobody in while the owner resets the password", async () => {
  const first = await person();
  const phone = device();
  const options = await call("/api/user/passkeys/options", {
    cookie: first.cookie,
  });
  const added = await duringReset(first.id, () =>
    call("/api/user/passkeys", {
      cookie: first.cookie,
      body: { response: phone.make(options.body) },
    }),
  );
  expect(added.status).not.toBe(200);
  expect(await listPasskeys(first.id)).toEqual([]);

  const second = await person();
  const known = await add(second.cookie);
  const asked = await ask();
  const signedIn = await duringReset(second.id, () => enter(known.use(asked)));
  expect(signedIn).toMatchObject({ body: { code: "PASSKEY_WRONG" } });
  const open = await db
    .selectFrom("Session")
    .select("id")
    .where("userId", "=", second.id)
    .where("revokedAt", "is", null)
    .execute();
  expect(open).toEqual([]);
});

it("does not bring a deleted passkey back with the answer that made it", async () => {
  const { id, cookie } = await person();
  const options = await call("/api/user/passkeys/options", { cookie });
  const body = { response: device().make(options.body) };
  await call("/api/user/passkeys", { cookie, body });
  const [passkey] = await listPasskeys(id);
  await call(`/api/user/passkeys/${passkey!.id}`, { cookie, method: "DELETE" });
  await call("/api/user/passkeys", { cookie, body });
  expect(await listPasskeys(id)).toEqual([]);
});

it("takes no answer from before a restart", async () => {
  const { cookie } = await person();
  const phone = await add(cookie);
  const answer = phone.use(await ask());
  vi.resetModules();
  const restarted = await import("@/server/auth/passkeys");
  await expect(
    restarted.checkPasskey(
      answer as never,
      { name: HOST, origins: [`https://${HOST}`] },
      new Date(),
    ),
  ).rejects.toMatchObject({ code: "PASSKEY_WRONG" });
});
