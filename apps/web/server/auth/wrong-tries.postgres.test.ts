import { randomUUID } from "node:crypto";

import { getDb } from "@staaash/db/client";
import { beforeAll, expect, it } from "vite-plus/test";

import { authCrypto } from "@/server/auth/crypto";
import { issueWebSessionCode } from "@/server/auth/device";
import { KNOWN_BROWSER_COOKIE_NAME } from "@/server/auth/known-browser";
import { authService } from "@/server/auth/service";
import { SESSION_COOKIE_NAME } from "@/server/auth/session";
import {
  claimTry,
  clearSignInTries,
  readRetryAt,
  signInTryKey,
} from "@/server/auth/wrong-tries";
import { app } from "@/server/http/app";
import { sharingService } from "@/server/sharing/service";

const db = getDb();
const PASSWORD = "correct horse battery";

beforeAll(async () => {
  await db
    .insertInto("Instance")
    .values({
      id: "singleton",
      name: "Wrong tries test",
      authSecret: "test-only",
      storageProtocolVersion: 2,
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({ storageProtocolVersion: 2 }),
    )
    .execute();
});

const person = async () => {
  const id = randomUUID();
  const user = await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@wrong-tries.test`,
      storageId: id,
      passwordHash: await authCrypto.hashPassword(PASSWORD),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await db
    .insertInto("UserPreference")
    .values({ userId: id, onboardingCompletedAt: new Date() })
    .execute();
  return user;
};

const post = (pathname: string, body: unknown, cookie?: string) =>
  app.request(`http://localhost:3000${pathname}`, {
    method: "POST",
    headers: {
      host: "localhost:3000",
      origin: "http://localhost:3000",
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });

const signIn = (email: string, password: string, cookie?: string) =>
  post("/api/auth/sign-in", { email, password }, cookie);

const knownBrowserCookie = (response: Response) => {
  const cookie = response.headers
    .getSetCookie()
    .find((line) => line.startsWith(`${KNOWN_BROWSER_COOKIE_NAME}=`));
  expect(cookie).toBeDefined();
  return cookie!.split(";")[0]!;
};

it("makes strangers wait after five wrong passwords, while a browser that signed in before goes on", async () => {
  const { email } = await person();
  const first = await signIn(email, PASSWORD);
  expect(first.status).toBe(200);
  const known = knownBrowserCookie(first);
  const other = await person();
  const otherAccount = knownBrowserCookie(await signIn(other.email, PASSWORD));

  for (let i = 0; i < 5; i += 1) {
    expect((await signIn(email, "wrong password")).status).toBe(401);
  }
  const waiting = await signIn(email, PASSWORD);
  expect(waiting.status).toBe(429);
  expect(await waiting.json()).toMatchObject({
    code: "TOO_MANY_TRIES",
    details: { retryAt: expect.any(String) },
  });

  // Another account's cookie, or a changed one, waits like a stranger.
  expect((await signIn(email, PASSWORD, otherAccount)).status).toBe(429);
  const [, value] = known.split("=");
  const [userId, , signature] = value!.split(".");
  expect(
    (
      await signIn(
        email,
        PASSWORD,
        `${KNOWN_BROWSER_COOKIE_NAME}=${userId}.forged.${signature}`,
      )
    ).status,
  ).toBe(429);

  expect((await signIn(email, PASSWORD, known)).status).toBe(200);
});

it("gives a desktop app's browser window no free tries of its own", async () => {
  const { id, email } = await person();
  const known = knownBrowserCookie(await signIn(email, PASSWORD));
  const device = await authService.createSession(id, {});
  await db
    .updateTable("Session")
    .set({ deviceName: "Laptop" })
    .where("id", "=", device.session.id)
    .returning("id")
    .executeTakeFirstOrThrow();
  const { code } = await issueWebSessionCode({
    id: device.session.id,
    userId: id,
  });
  const opened = await app.request(
    `http://localhost:3000/auth/device-callback?code=${code}`,
    { headers: { host: "localhost:3000" } },
  );
  const cookies = opened.headers.getSetCookie();
  expect(
    cookies.some((line) => line.startsWith(`${SESSION_COOKIE_NAME}=`)),
  ).toBe(true);
  expect(
    cookies.some((line) => line.startsWith(`${KNOWN_BROWSER_COOKIE_NAME}=`)),
  ).toBe(false);
  const windowSession = cookies
    .find((line) => line.startsWith(`${SESSION_COOKIE_NAME}=`))!
    .split(";")[0]!;

  for (let i = 0; i < 5; i += 1) {
    expect((await signIn(email, "wrong password")).status).toBe(401);
  }
  const change = (cookie: string) =>
    post(
      "/api/user/password",
      {
        currentPassword: PASSWORD,
        password: "a brand new password",
        confirmPassword: "a brand new password",
      },
      cookie,
    );
  // The window's session shares the strangers' wait for the password too.
  expect((await change(windowSession)).status).toBe(429);
  expect((await change(`${windowSession}; ${known}`)).status).toBe(200);
});

it("forgets wrong tries a day after the last one", async () => {
  const key = `test:${randomUUID()}`;
  const start = new Date();
  for (let i = 0; i < 4; i += 1) await claimTry(key, start);

  const nextDay = new Date(start.getTime() + 24 * 60 * 60_000 + 1);
  for (let i = 0; i < 4; i += 1) await claimTry(key, nextDay);
  expect(await readRetryAt(key, nextDay)).toBeNull();

  await claimTry(key, nextDay);
  expect(await readRetryAt(key, nextDay)).toEqual(
    new Date(nextDay.getTime() + 60_000),
  );
});

it("clears every sign-in wait for one account and no other", async () => {
  const userId = randomUUID();
  const now = new Date();
  const keys = [
    signInTryKey(userId),
    signInTryKey(userId, { userId, browserId: "browser" }),
    signInTryKey(`${userId}x`),
  ];
  for (const key of keys) await claimTry(key, now);

  await clearSignInTries(userId);

  expect(
    (
      await db
        .selectFrom("PasswordTry")
        .selectAll()
        .where("key", "in", keys)
        .execute()
    ).map((row) => row.key),
  ).toEqual([signInTryKey(`${userId}x`)]);
});

it("makes one link wait after five wrong passwords, and a new password starts over", async () => {
  const owner = await person();
  const actor = { actorUserId: owner.id, actorRole: "member" as const };
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: owner.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const link = async (name: string) => {
    const folder = await db
      .insertInto("Folder")
      .values({ ownerUserId: owner.id, name, parentId: root.id })
      .returningAll()
      .executeTakeFirstOrThrow();
    return sharingService.createOrReissueShare({
      ...actor,
      targetType: "folder",
      folderId: folder.id,
      password: "open sesame",
    });
  };
  const first = await link("First");
  const second = await link("Second");
  const unlock = (token: string, password: string) =>
    post(`/s/${token}/unlock`, { password });

  for (let i = 0; i < 5; i += 1) {
    expect((await unlock(first.token, "wrong")).status).toBe(401);
  }
  const waiting = await unlock(first.token, "open sesame");
  expect(waiting.status).toBe(429);
  expect(await waiting.json()).toMatchObject({ code: "TOO_MANY_TRIES" });
  expect((await unlock(second.token, "open sesame")).status).toBe(200);

  await sharingService.updateSharePassword({
    ...actor,
    shareId: first.share.id,
    password: "new sesame",
  });
  expect((await unlock(first.token, "new sesame")).status).toBe(200);
});
