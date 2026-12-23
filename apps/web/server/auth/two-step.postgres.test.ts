import { randomUUID } from "node:crypto";

import { getDb } from "@staaash/db/client";
import { afterEach, beforeAll, expect, it } from "vite-plus/test";

import { authCrypto } from "@/server/auth/crypto";
import { authService } from "@/server/auth/service";
import { KNOWN_BROWSER_COOKIE_NAME } from "@/server/auth/known-browser";
import { SESSION_COOKIE_NAME } from "@/server/auth/session";
import { codeAt } from "@/server/auth/two-step";
import { app } from "@/server/http/app";
import { getSystemSettings } from "@/server/settings";

const db = getDb();
const PASSWORD = "correct horse battery";

beforeAll(async () => {
  await db
    .insertInto("Instance")
    .values({
      id: "singleton",
      name: "Home: Drive",
      authSecret: "test-only",
      storageProtocolVersion: 2,
    })
    .onConflict((conflict) =>
      conflict
        .column("id")
        .doUpdateSet({ name: "Home: Drive", storageProtocolVersion: 2 }),
    )
    .execute();
});

const requireForEveryone = async (requireTwoStep: boolean) => {
  await getSystemSettings();
  await db.updateTable("SystemSettings").set({ requireTwoStep }).execute();
};
afterEach(() => requireForEveryone(false));

const person = async (isOwner = false) => {
  const id = randomUUID();
  const user = await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@two-step.test`,
      storageId: id,
      isOwner,
      isAdmin: isOwner,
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

const call = async (
  method: "GET" | "POST",
  pathname: string,
  { body, cookie }: { body?: unknown; cookie?: string } = {},
) => {
  const response = await app.request(`http://localhost:3000${pathname}`, {
    method,
    headers: {
      host: "localhost:3000",
      origin: "http://localhost:3000",
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const cookies = response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0]!);
  return {
    status: response.status,
    body: (await response.json()) as Record<string, any>,
    session: cookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`)),
    browser: cookies.find((c) => c.startsWith(`${KNOWN_BROWSER_COOKIE_NAME}=`)),
  };
};

const signIn = (email: string, code?: string, cookie?: string) =>
  call("POST", "/api/auth/sign-in", {
    body: { email, password: PASSWORD, code },
    cookie,
  });

const slotNow = () => Math.floor(Date.now() / 30_000);

const secretOf = async (userId: string) =>
  (
    await db
      .selectFrom("User")
      .select("twoStepSecret")
      .where("id", "=", userId)
      .executeTakeFirstOrThrow()
  ).twoStepSecret;

/**
 * Turns it on the way the page does. `nextCode` is the one the app shows after
 * the code used here, which the server takes a little early.
 */
const turnOn = async (cookie: string) => {
  const started = await call("POST", "/api/user/two-step/start", {
    body: {},
    cookie,
  });
  expect(started.status).toBe(200);
  const secret = String(started.body.setup).split(".")[0]!;
  const slot = slotNow();
  const confirmed = await call("POST", "/api/user/two-step/confirm", {
    body: { setup: started.body.setup, code: codeAt(secret, slot) },
    cookie,
  });
  expect(confirmed.status).toBe(200);
  return {
    usedCode: codeAt(secret, slot),
    nextCode: codeAt(secret, slot + 1),
    url: String(started.body.url),
    recoveryCodes: confirmed.body.recoveryCodes as string[],
  };
};

it("asks for a code after the password, and takes each code once", async () => {
  const { id, email } = await person();
  const { session } = await signIn(email);
  const { usedCode, nextCode, url, recoveryCodes } = await turnOn(session!);
  expect(url).toMatch(
    /^otpauth:\/\/totp\/Home%20%20Drive:[^?]+\?secret=[A-Z2-7]{32}&issuer=Home%20%20Drive$/,
  );
  expect(new Set(recoveryCodes).size).toBe(10);
  // Nothing in the database reads as a recovery code.
  const { recoveryCodeHashes } = await db
    .selectFrom("User")
    .select("recoveryCodeHashes")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  expect(recoveryCodeHashes).toHaveLength(10);
  expect(recoveryCodeHashes).not.toContain(recoveryCodes[0]);

  const asked = await signIn(email);
  expect(asked).toMatchObject({ status: 401, session: undefined });
  expect(asked.body.code).toBe("CODE_REQUIRED");

  expect((await signIn(email, usedCode)).body.code).toBe("CODE_WRONG");
  expect((await signIn(email, nextCode)).status).toBe(200);
  expect((await signIn(email, nextCode)).body.code).toBe("CODE_WRONG");
});

it("takes a code once even when two sign-ins send it together", async () => {
  const { email } = await person();
  const { nextCode, recoveryCodes } = await turnOn(
    (await signIn(email)).session!,
  );
  const together = async (code: string) =>
    (await Promise.all([signIn(email, code), signIn(email, code)]))
      .map(({ status }) => status)
      .sort();
  expect(await together(nextCode)).toEqual([200, 401]);
  expect(await together(recoveryCodes[0]!)).toEqual([200, 401]);
});

it("takes a recovery code once, however it is typed", async () => {
  const { email } = await person();
  const { session } = await signIn(email);
  const { recoveryCodes } = await turnOn(session!);
  const typed = ` ${recoveryCodes[3]!.replace("-", " ").toUpperCase()} `;
  expect((await signIn(email, typed)).status).toBe(200);
  expect((await signIn(email, typed)).body.code).toBe("CODE_WRONG");

  const view = await call("GET", "/api/views/settings", { cookie: session });
  expect(view.body.profile.twoStep).toEqual({
    on: true,
    recoveryCodesLeft: 9,
    required: false,
  });

  const renewed = await call("POST", "/api/user/two-step/recovery-codes", {
    body: { password: PASSWORD },
    cookie: session,
  });
  expect((await signIn(email, recoveryCodes[4])).body.code).toBe("CODE_WRONG");
  expect((await signIn(email, renewed.body.recoveryCodes[0])).status).toBe(200);
});

it("stops guesses at the code, which the right password never resets", async () => {
  const { id, email } = await person();
  const first = await signIn(email);
  const { recoveryCodes } = await turnOn(first.session!);
  for (let i = 0; i < 5; i += 1) {
    expect((await signIn(email, "wrong-code")).body.code).toBe("CODE_WRONG");
  }
  expect((await signIn(email, recoveryCodes[0])).status).toBe(429);
  // The browser that signed in before has its own count.
  expect((await signIn(email, recoveryCodes[0], first.browser)).status).toBe(
    200,
  );

  // The owner's turn-off clears the wait too.
  const owner = await person(true);
  await authService.turnOffUserTwoStep(owner.id, id);
  expect((await signIn(email)).status).toBe(200);
  expect(await secretOf(id)).toBeNull();
});

it("asks for the password once the sign-in is not fresh", async () => {
  const { id, email } = await person();
  const { session } = await signIn(email);
  await db
    .updateTable("Session")
    .set({ createdAt: new Date(Date.now() - 11 * 60_000) })
    .where("userId", "=", id)
    .execute();
  const start = (body: unknown) =>
    call("POST", "/api/user/two-step/start", { body, cookie: session });
  expect((await start({})).body.code).toBe("PASSWORD_NEEDED");
  expect((await start({ password: "not this one" })).body.code).toBe(
    "CURRENT_PASSWORD_WRONG",
  );
  expect((await start({ password: PASSWORD })).status).toBe(200);
  expect(await secretOf(id)).toBeNull();
});

it("refuses a setup made for someone else, changed, or with a wrong code", async () => {
  const one = await person();
  const two = await person();
  const { session } = await signIn(one.email);
  const other = (await signIn(two.email)).session!;
  const { setup } = (
    await call("POST", "/api/user/two-step/start", { body: {}, cookie: other })
  ).body;
  const [secret, expiresAt, signature] = String(setup).split(".");
  const code = codeAt(secret!, slotNow());
  const confirm = async (tried: string, cookie: string, typed = code) =>
    (
      await call("POST", "/api/user/two-step/confirm", {
        body: { setup: tried, code: typed },
        cookie,
      })
    ).body.code;
  expect(await confirm(setup, session!)).toBe("TWO_STEP_SETUP_EXPIRED");
  expect(
    await confirm(`${secret}.${Number(expiresAt) + 1}.${signature}`, other),
  ).toBe("TWO_STEP_SETUP_EXPIRED");
  expect(await confirm(setup, other, "12345")).toBe("CODE_WRONG");
  expect(await secretOf(two.id)).toBeNull();
});

it("takes a setup once, and none from before another one or a turn-off", async () => {
  const { id, email } = await person();
  const { session } = await signIn(email);
  const start = async () =>
    String(
      (
        await call("POST", "/api/user/two-step/start", {
          body: { password: PASSWORD },
          cookie: session,
        })
      ).body.setup,
    );
  const secretIn = (setup: string) => setup.split(".")[0]!;
  const confirm = (setup: string) =>
    call("POST", "/api/user/two-step/confirm", {
      body: { setup, code: codeAt(secretIn(setup), slotNow()) },
      cookie: session,
    });
  const forgotten = await start();
  const setup = await start();
  const together = await Promise.all([confirm(setup), confirm(setup)]);
  expect(together.map(({ status }) => status).sort()).toEqual([200, 400]);
  expect(await secretOf(id)).toBe(secretIn(setup));

  const next = codeAt(secretIn(setup), slotNow() + 1);
  expect((await signIn(email, next)).status).toBe(200);
  for (const old of [setup, forgotten]) {
    expect((await confirm(old)).body.code).toBe("TWO_STEP_SETUP_EXPIRED");
  }
  expect((await signIn(email, next)).body.code).toBe("CODE_WRONG");

  const another = await start();
  await authService.turnOffUserTwoStep((await person(true)).id, id);
  for (const old of [setup, forgotten, another]) {
    expect((await confirm(old)).body.code).toBe("TWO_STEP_SETUP_EXPIRED");
  }
  expect(await secretOf(id)).toBeNull();
  expect((await confirm(await start())).status).toBe(200);
});

it("holds everyone back until it is set up when the owner wants it", async () => {
  const { email } = await person();
  const before = await signIn(email);
  await requireForEveryone(true);

  // Someone signed in already is stopped too, but not signed out.
  const files = (cookie: string) =>
    call("GET", "/api/views/settings", { cookie });
  expect((await files(before.session!)).status).toBe(401);
  const entry = await call("GET", "/api/views/entry", {
    cookie: before.session,
  });
  expect(entry.body).toMatchObject({ state: "signed-in", twoStepDue: true });

  const again = await signIn(email);
  expect(again.body.twoStepDue).toBe(true);
  await turnOn(again.session!);
  expect((await files(again.session!)).status).toBe(200);
  expect((await files(before.session!)).status).toBe(200);

  const off = await call("POST", "/api/user/two-step/off", {
    body: { password: PASSWORD },
    cookie: again.session,
  });
  expect(off).toMatchObject({
    status: 403,
    body: { code: "TWO_STEP_REQUIRED" },
  });
});

it("holds the owner back from the first-run settings too", async () => {
  const { email } = await person(true);
  const { session } = await signIn(email);
  await requireForEveryone(true);
  const saved = await call("POST", "/api/auth/onboarding/settings", {
    body: {
      mediaPreviewEnabled: false,
      mediaPreviewGenerateOnUpload: false,
      mediaPreviewGenerateOnFirstView: false,
      mediaPreviewGenerateOnShare: false,
      updateCheckEnabled: false,
    },
    cookie: session,
  });
  expect(saved.status).toBe(403);
});

it("leaves desktop apps and single sign-on alone when the owner wants it", async () => {
  const { id } = await person();
  await requireForEveryone(true);
  const due = async (values: { deviceName?: string; viaOidc?: boolean }) => {
    const token = authCrypto.issueOpaqueToken();
    await db
      .insertInto("Session")
      .values({
        userId: id,
        tokenHash: token.tokenHash,
        expiresAt: new Date(Date.now() + 60_000),
        ...values,
      })
      .execute();
    return (await authService.getSession(token.token))?.twoStepDue;
  };
  expect(await due({})).toBe(true);
  expect(await due({ deviceName: "Laptop" })).toBe(false);
  expect(await due({ viaOidc: true })).toBe(false);
});

it("turns off with the password only", async () => {
  const { id, email } = await person();
  const { session } = await signIn(email);
  await turnOn(session!);
  const off = (password: string) =>
    call("POST", "/api/user/two-step/off", {
      body: { password },
      cookie: session,
    });
  expect((await off("not this one")).status).not.toBe(200);
  expect(await secretOf(id)).not.toBeNull();
  expect((await off(PASSWORD)).status).toBe(200);
  expect((await signIn(email)).status).toBe(200);
});

it("lets only the owner turn it off for someone else", async () => {
  const owner = await person(true);
  const admin = await person();
  await db
    .updateTable("User")
    .set({ isAdmin: true })
    .where("id", "=", admin.id)
    .execute();
  const member = await person();
  const { session } = await signIn(member.email);
  await turnOn(session!);
  await expect(
    authService.turnOffUserTwoStep(admin.id, member.id),
  ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  await expect(
    authService.turnOffUserTwoStep(owner.id, owner.id),
  ).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  expect(await secretOf(member.id)).not.toBeNull();
});
