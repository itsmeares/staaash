import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";

import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import type { OidcEnv } from "@/lib/env";
import { authCrypto } from "@/server/auth/crypto";
import { authRepository } from "@/server/auth/repository";
import { createAuthService } from "@/server/auth/service";
import { getStoragePath } from "@/server/storage";

import {
  createInstance,
  insert,
  row,
  rows,
  sql,
} from "../plain-sql.test-helper";

const PASSWORD = "correct horse battery";
const now = new Date();
const nowText = expect.toSatisfy(
  (value: string) => new Date(value).getTime() === now.getTime(),
);
const service = createAuthService({ now: () => now });

let passwordHash: string;
let ownerId: string;
beforeAll(async () => {
  passwordHash = await authCrypto.hashPassword(PASSWORD);
  await createInstance();
  ownerId = (await person({ isOwner: true, isAdmin: true })).id;
});
afterEach(() => vi.restoreAllMocks());

const person = async (values: Record<string, unknown> = {}) => {
  const id = randomUUID();
  const email = `${id}@service.test`;
  await insert("User", { id, email, storageId: id, passwordHash, ...values });
  return { id, email };
};
const signIn = (email: string, password = PASSWORD) =>
  service.signIn({ email, password });
const openSessions = async (userId: string) =>
  (await service.listOwnSessions(userId)).map((session) => session.id).sort();
const code = (value: string) => ({ code: value });

it("keeps the password alone out when two-step sign-in turns on meanwhile", async () => {
  const { id, email } = await person();
  const { findUserByEmail } = authRepository;
  vi.spyOn(authRepository, "findUserByEmail").mockImplementationOnce(
    async (address) => {
      const before = await findUserByEmail(address);
      await sql(`UPDATE "User" SET "twoStepSecret" = 'on' WHERE id = $1`, [id]);
      return before;
    },
  );

  await expect(signIn(email)).rejects.toMatchObject(code("CODE_REQUIRED"));
  expect(await openSessions(id)).toEqual([]);
});

it("signs in while storage still needs recovery", async () => {
  const { id, email } = await person();
  await sql(`UPDATE "Instance" SET "storageProtocolVersion" = 1`);
  try {
    expect((await signIn(email)).user.id).toBe(id);
  } finally {
    await sql(`UPDATE "Instance" SET "storageProtocolVersion" = 2`);
  }
});

it("creates someone with a temporary password to replace and a place for their files", async () => {
  const { user, temporaryPassword } = await service.createUser(ownerId, {
    email: "new@example.com",
    generateTemporaryPassword: true,
    requirePasswordChange: true,
    isAdmin: true,
  });

  expect(temporaryPassword).toHaveLength(12);
  expect(user).toMatchObject({
    storageId: "new",
    isAdmin: true,
    passwordChangeRequiredAt: now,
  });
  expect((await stat(getStoragePath("files/new"))).isDirectory()).toBe(true);
  expect((await signIn("new@example.com", temporaryPassword!)).user.id).toBe(
    user.id,
  );
});

it("keeps the limit and role when an edit leaves them out", async () => {
  const admin = await person({ isAdmin: true, storageLimitBytes: 500 });

  await service.updateUser(ownerId, admin.id, { displayName: "Ada" });
  expect(await row("User", admin.id)).toMatchObject({
    displayName: "Ada",
    isAdmin: true,
    storageLimitBytes: 500,
  });
  await service.updateUser(ownerId, admin.id, { storageLimitBytes: null });
  expect((await row("User", admin.id))?.storageLimitBytes).toBeNull();
});

it("signs someone out everywhere when the owner resets their password", async () => {
  const { id, email } = await person();
  await signIn(email);

  const result = await service.resetTemporaryPassword(ownerId, id, {
    generateTemporaryPassword: false,
    temporaryPassword: "new-member-pass",
    confirmTemporaryPassword: "new-member-pass",
    requirePasswordChange: true,
  });

  expect(result.temporaryPassword).toBe("new-member-pass");
  expect(result.user.passwordChangeRequiredAt).toEqual(now);
  expect(await openSessions(id)).toEqual([]);
});

it("locks a turned-off person out of every way in until turned on", async () => {
  const { id, email } = await person();
  const before = await signIn(email);

  await service.turnOffUser(ownerId, id);

  expect(await service.getSession(before.sessionToken)).toBeNull();
  await expect(signIn(email)).rejects.toMatchObject(code("ACCOUNT_DISABLED"));
  await expect(
    service.createSession(id, { deviceName: "Laptop" }),
  ).rejects.toMatchObject(code("ACCOUNT_DISABLED"));

  await service.turnOnUser(ownerId, id);

  const after = await signIn(email);
  expect(await service.getSession(after.sessionToken)).not.toBeNull();
  expect(await service.getSession(before.sessionToken)).toBeNull();
});

it("deletes only a turned-off member, and only after their own email", async () => {
  const admin = await person({ isAdmin: true });
  const { id, email } = await person();
  const remove = (actorId: string, typed: string) =>
    service.deleteUser(actorId, id, typed);

  await expect(remove(ownerId, email)).rejects.toMatchObject(
    code("TURN_OFF_FIRST"),
  );
  await service.turnOffUser(ownerId, id);
  await expect(remove(ownerId, email.slice(0, -1))).rejects.toMatchObject(
    code("DELETE_CONFIRM_MISMATCH"),
  );
  await expect(remove(admin.id, email)).rejects.toMatchObject(
    code("ACCESS_DENIED"),
  );
  await expect(service.turnOffUser(ownerId, ownerId)).rejects.toMatchObject(
    code("USER_IS_OWNER"),
  );

  await remove(ownerId, `  ${email.toUpperCase()} `);

  expect(await row("User", id)).toMatchObject({ deletingAt: nowText });
  await expect(service.turnOnUser(ownerId, id)).rejects.toMatchObject(
    code("ACCOUNT_DELETING"),
  );
  await expect(remove(ownerId, email)).rejects.toMatchObject(
    code("ACCOUNT_DELETING"),
  );
});

it("keeps an account only when its delete stopped on unknown files", async () => {
  const { id } = await person({
    disabledAt: now,
    deletingAt: now,
    deleteStopJson: { reason: "review", mutationId: "mutation-1" },
  });

  await expect(service.keepAccount(ownerId, id)).rejects.toMatchObject(
    code("DELETE_RUNNING"),
  );

  await sql(
    `UPDATE "User" SET "deleteStopJson" = '{"reason":"unknown_files","files":2}' WHERE id = $1`,
    [id],
  );
  await service.keepAccount(ownerId, id);

  expect(await row("User", id)).toMatchObject({
    deletingAt: null,
    disabledAt: nowText,
  });
});

it("changes your own password only with the current one and keeps this browser", async () => {
  const { id, email } = await person();
  const here = await signIn(email);
  await signIn(email);
  const change = (currentPassword: string) =>
    service.changeOwnPassword(id, here.session.id, {
      currentPassword,
      password: "brand-new-password",
      confirmPassword: "brand-new-password",
    });

  await expect(change("wrong-password-here")).rejects.toMatchObject(
    code("CURRENT_PASSWORD_WRONG"),
  );
  await change(PASSWORD);

  expect(await openSessions(id)).toEqual([here.session.id]);
  expect((await signIn(email, "brand-new-password")).user.id).toBe(id);
});

it("signs out your other devices but never this one or someone else's", async () => {
  const { id, email } = await person();
  const [here, phone, laptop] = [
    (await signIn(email)).session.id,
    (await signIn(email)).session.id,
    (await signIn(email)).session.id,
  ];
  const signOut = (userId: string, sessionId?: string) =>
    service.revokeOwnSessions(
      userId,
      { id: here, deviceSessionId: null },
      sessionId,
    );

  await expect(signOut(id, here)).rejects.toMatchObject(
    code("CURRENT_SESSION_REVOKE_BLOCKED"),
  );
  await signOut((await person()).id, phone);
  expect(await openSessions(id)).toContain(phone);

  await signOut(id, phone);
  expect(await openSessions(id)).toEqual([here, laptop].sort());

  await signOut(id);
  expect(await openSessions(id)).toEqual([here]);
});

it("keeps a key with no end date alive while it is used, and a dated key to its date", async () => {
  const { email } = await person();
  const tomorrow = new Date(now.getTime() + 86_400_000);
  const endOf = async (keyNoEnd: boolean) => {
    const { session, sessionToken } = await signIn(email);
    await sql(
      `UPDATE "Session" SET "keyUse" = 'script', "keyNoEnd" = $2, "expiresAt" = $3, "lastSeenAt" = NULL WHERE id = $1`,
      [session.id, keyNoEnd, tomorrow.toISOString()],
    );
    return (await service.getSession(sessionToken))?.expiresAt;
  };

  expect(await endOf(true)).toEqual(new Date(now.getTime() + 365 * 86_400_000));
  expect(await endOf(false)).toEqual(tomorrow);
});

describe("last seen", () => {
  const day = 86_400_000;
  const at = (ms: number) => new Date(now.getTime() + ms);
  /** Signed in just now; `openAt` is a request that many milliseconds later. */
  const signedIn = async (values: Record<string, unknown> = {}) => {
    const { id, email } = await person();
    const { session, sessionToken } = await signIn(email);
    for (const [name, value] of Object.entries(values)) {
      await sql(`UPDATE "Session" SET "${name}" = $2 WHERE id = $1`, [
        session.id,
        value,
      ]);
    }
    const saved = async (name: string) =>
      new Date((await row("Session", session.id))![name] as string);
    const openAt = (ms: number) =>
      createAuthService({ now: () => at(ms) }).getSession(sessionToken);
    return { id, sessionToken, saved, openAt };
  };

  it("saves it once a minute, not on every request", async () => {
    const { openAt, saved } = await signedIn();

    expect((await openAt(59_999))?.lastSeenAt).toEqual(now);
    expect(await saved("lastSeenAt")).toEqual(now);
    expect((await openAt(60_000))?.lastSeenAt).toEqual(at(60_000));
    await openAt(119_999);
    expect(await saved("lastSeenAt")).toEqual(at(60_000));
    await openAt(120_000);
    expect(await saved("lastSeenAt")).toEqual(at(120_000));
  });

  it.each([
    ["was never saved", null],
    ["is in the future", at(3_600_000).toISOString()],
  ])("saves it at once when it %s", async (_when, lastSeenAt) => {
    const { openAt, saved } = await signedIn({ lastSeenAt });

    expect((await openAt(1))?.lastSeenAt).toEqual(at(1));
    expect(await saved("lastSeenAt")).toEqual(at(1));
  });

  it("keeps a device signed in, and says the end that is saved", async () => {
    const { openAt, saved } = await signedIn({
      deviceName: "Laptop",
      expiresAt: at(day).toISOString(),
    });

    expect((await openAt(1))?.expiresAt).toEqual(at(day));
    const extended = (await openAt(60_000))!.expiresAt;
    expect(extended.getTime()).toBeGreaterThan(at(day).getTime());
    expect((await openAt(60_001))?.expiresAt).toEqual(extended);
    expect(await saved("expiresAt")).toEqual(extended);
  });

  it("ends a session at once when it is signed out, expired or turned off", async () => {
    const out = await signedIn();
    expect(await out.openAt(1)).not.toBeNull();
    await service.revokeSession(out.sessionToken);
    expect(await out.openAt(2)).toBeNull();

    const expired = await signedIn({ expiresAt: at(2).toISOString() });
    expect(await expired.openAt(1)).not.toBeNull();
    expect(await expired.openAt(2)).toBeNull();

    const off = await signedIn();
    expect(await off.openAt(1)).not.toBeNull();
    await sql(`UPDATE "User" SET "disabledAt" = now() WHERE id = $1`, [off.id]);
    expect(await off.openAt(2)).toBeNull();
  });
});

it("lets the owner sign out a session only for the user it belongs to", async () => {
  const { id, email } = await person();
  const { session } = await signIn(email);
  const signOut = (userId: string) =>
    service.revokeUserSession(ownerId, userId, session.id, "owner-session");

  await signOut(ownerId);
  expect(await openSessions(id)).toEqual([session.id]);
  await signOut(id);
  expect(await openSessions(id)).toEqual([]);
});

it("changes a required password while preserving only the current session", async () => {
  const other = await person();
  const otherSession = await signIn(other.email);
  const { id, email } = await person({
    passwordChangeRequiredAt: now,
    temporaryPasswordIssuedAt: now,
    temporaryPasswordIssuedByUserId: ownerId,
  });
  const here = await signIn(email);
  await signIn(email);

  const updated = await service.changeRequiredPassword(id, here.session.id, {
    password: "replacement-pass-1",
    confirmPassword: "replacement-pass-1",
  });

  expect(updated).toMatchObject({
    passwordChangeRequiredAt: null,
    temporaryPasswordIssuedAt: null,
    temporaryPasswordIssuedByUserId: null,
  });
  expect(await openSessions(id)).toEqual([here.session.id]);
  expect(await openSessions(other.id)).toEqual([otherSession.session.id]);
  await expect(signIn(email)).rejects.toMatchObject(
    code("INVALID_CREDENTIALS"),
  );
  expect((await signIn(email, "replacement-pass-1")).user.id).toBe(id);
});

it("leaves the password and sessions alone when no change is required", async () => {
  const { id, email } = await person();
  await signIn(email);
  const { session } = await signIn(email);

  await service.changeRequiredPassword(id, session.id, {
    password: "replacement-pass-1",
    confirmPassword: "replacement-pass-1",
  });

  expect(await openSessions(id)).toHaveLength(2);
  expect((await row("User", id))?.passwordHash).toBe(passwordHash);
});

it("refuses a short or mistyped required password, and an unknown person", async () => {
  const { id } = await person({ passwordChangeRequiredAt: now });
  const change = (userId: string, password: string, confirmPassword: string) =>
    service.changeRequiredPassword(userId, "session", {
      password,
      confirmPassword,
    });

  await expect(change(id, "short", "short")).rejects.toMatchObject({
    name: "ZodError",
  });
  await expect(
    change(id, "replacement-pass-1", "different-pass-12"),
  ).rejects.toMatchObject(code("PASSWORD_CONFIRMATION_MISMATCH"));
  await expect(
    change("missing-user", "replacement-pass-1", "replacement-pass-1"),
  ).rejects.toMatchObject(code("USER_NOT_FOUND"));
  expect(await row("User", id)).toMatchObject({
    passwordHash,
    passwordChangeRequiredAt: nowText,
  });
});

describe("single sign-on", () => {
  const oidc: OidcEnv = {
    issuer: "https://id.example.com",
    clientId: "staaash",
    clientSecret: null,
    providerName: "Pocket ID",
    autoRegister: false,
    defaultStorageLimitBytes: null,
    adminGroup: null,
    passwordLogin: true,
    startUrl: "https://drive.example.com/api/auth/oidc/start",
    callbackUrl: "https://drive.example.com/api/auth/oidc/callback",
  };
  const setup = (config: Partial<OidcEnv> = {}) =>
    createAuthService({ now: () => now, oidc: { ...oidc, ...config } });
  const sso = setup();
  const identity = (subject: string = randomUUID(), overrides = {}) => ({
    issuer: oidc.issuer,
    subject,
    email: `${subject}@provider.test` as string | null,
    name: "Partner",
    groups: [] as string[],
    ...overrides,
  });
  const linked = async (values: Record<string, unknown> = {}) => {
    const subject = randomUUID();
    const user = await person({
      oidcIssuer: oidc.issuer,
      oidcSubject: subject,
      ...values,
    });
    return { ...user, subject };
  };
  const subjectOf = async (id: string) => (await row("User", id))?.oidcSubject;

  it("turns away someone with no account, and never links by email", async () => {
    const { id, email } = await person();

    await expect(
      sso.signInWithOidc(identity("same-email", { email }), null),
    ).rejects.toMatchObject(code("OIDC_CONNECT_FIRST"));
    expect(await subjectOf(id)).toBeNull();
    await expect(sso.signInWithOidc(identity(), null)).rejects.toMatchObject(
      code("OIDC_NOT_INVITED"),
    );
  });

  it("links an invited account once, then signs in by issuer and subject", async () => {
    const { id } = await person({ passwordHash: null });
    const theirs = identity();

    const first = await sso.signInWithOidc(theirs, id);
    expect(first.user).toMatchObject({ id, oidcLinked: true });
    expect(await row("User", id)).toMatchObject({
      oidcIssuer: theirs.issuer,
      oidcSubject: theirs.subject,
    });

    expect((await sso.signInWithOidc(theirs, null)).user.id).toBe(id);
    await expect(sso.signInWithOidc(identity(), id)).rejects.toMatchObject(
      code("OIDC_INVITE_INVALID"),
    );
  });

  it("does not move an identity that is linked to someone else", async () => {
    const { subject } = await linked();
    const { id } = await person({ passwordHash: null });

    await expect(
      sso.signInWithOidc(identity(subject), id),
    ).rejects.toMatchObject(code("OIDC_ALREADY_LINKED"));
    await expect(sso.connectOidc(id, identity(subject))).rejects.toMatchObject(
      code("OIDC_ALREADY_LINKED"),
    );
  });

  it("creates a member on first sign-in when auto create is on", async () => {
    const auto = setup({ autoRegister: true, defaultStorageLimitBytes: 5n });
    const theirs = identity();

    const { user } = await auto.signInWithOidc(theirs, null);

    expect(user).toMatchObject({
      email: theirs.email,
      displayName: "Partner",
      role: "member",
      storageLimitBytes: 5n,
      hasPassword: false,
      oidcLinked: true,
    });
    expect(
      (await stat(getStoragePath(`files/${user.storageId}`))).isDirectory(),
    ).toBe(true);
    await expect(
      auto.signInWithOidc(identity(undefined, { email: null }), null),
    ).rejects.toMatchObject(code("OIDC_EMAIL_REQUIRED"));
  });

  it("follows the admin group on every sign-in, except for the owner", async () => {
    const grouped = setup({ adminGroup: "staaash-admins" });
    const roleAfter = async (subject: string, groups: string[]) =>
      (await grouped.signInWithOidc(identity(subject, { groups }), null)).user
        .role;
    const member = await linked();
    const owner = await linked({ isOwner: true, isAdmin: true });

    expect(await roleAfter(member.subject, ["staaash-admins"])).toBe("admin");
    expect(await roleAfter(member.subject, [])).toBe("member");
    expect(await roleAfter(owner.subject, [])).toBe("owner");
    expect(await rows("User", "id = $1", [owner.id])).toMatchObject([
      { isAdmin: true },
    ]);
  });

  it("keeps an account with no password out of the password form", async () => {
    const { email } = await person({ passwordHash: null });

    await expect(
      sso.signIn({ email, password: "anything-long" }),
    ).rejects.toMatchObject(code("INVALID_CREDENTIALS"));
  });

  it("with passwords off, invites through the provider and refuses password changes", async () => {
    const providerOnly = setup({ passwordLogin: false });
    const { id, email } = await person();
    const off = code("PASSWORD_LOGIN_DISABLED");

    await expect(
      providerOnly.signIn({ email, password: PASSWORD }),
    ).rejects.toMatchObject(off);
    await expect(
      providerOnly.createUser(ownerId, {
        email: "invited@example.com",
        generateTemporaryPassword: true,
      }),
    ).resolves.toMatchObject({
      temporaryPassword: null,
      user: { hasPassword: false, oidcLinked: false },
    });
    await expect(
      providerOnly.resetTemporaryPassword(ownerId, id, {
        generateTemporaryPassword: true,
      }),
    ).rejects.toMatchObject(off);
    await expect(
      providerOnly.changeOwnPassword(id, "session", {
        currentPassword: PASSWORD,
        password: "a-new-long-password",
        confirmPassword: "a-new-long-password",
      }),
    ).rejects.toMatchObject(off);
  });

  it("with passwords off, a leftover temporary password owes no change", async () => {
    const providerOnly = setup({ passwordLogin: false });
    const { id, subject } = await linked({ passwordChangeRequiredAt: now });

    const result = await providerOnly.signInWithOidc(identity(subject), null);
    expect(result.user.passwordChangeRequiredAt).toBeNull();
    await expect(
      providerOnly.getSession(result.sessionToken),
    ).resolves.toMatchObject({ user: { passwordChangeRequiredAt: null } });
    await expect(
      providerOnly.changeRequiredPassword(id, result.session.id, {
        password: "a-new-long-password",
        confirmPassword: "a-new-long-password",
      }),
    ).rejects.toMatchObject(code("PASSWORD_LOGIN_DISABLED"));
  });

  it("does not replace a connected identity with another", async () => {
    const { id, subject } = await linked();

    await expect(sso.connectOidc(id, identity())).rejects.toMatchObject(
      code("OIDC_ALREADY_LINKED"),
    );
    expect(await subjectOf(id)).toBe(subject);
  });

  it("disconnects only while a password still lets you back in", async () => {
    const withoutPassword = await linked({ passwordHash: null });
    const withPassword = await linked();

    await expect(
      sso.disconnectOwnOidc(withoutPassword.id),
    ).rejects.toMatchObject(code("OIDC_LAST_SIGN_IN"));
    await sso.disconnectOwnOidc(withPassword.id);
    expect(await subjectOf(withPassword.id)).toBeNull();
    // The owner can, and a new invite link connects them again.
    await sso.disconnectUserOidc(ownerId, withoutPassword.id);
    expect(await subjectOf(withoutPassword.id)).toBeNull();
    await expect(
      sso.requireOidcInvitable(ownerId, withoutPassword.id),
    ).resolves.toMatchObject({ id: withoutPassword.id });
  });

  it("keeps the owner from disconnecting their own last way in", async () => {
    const owner = await linked({ isOwner: true, isAdmin: true });

    await expect(
      setup({ passwordLogin: false }).disconnectUserOidc(owner.id, owner.id),
    ).rejects.toMatchObject(code("OIDC_LAST_SIGN_IN"));
    expect(await subjectOf(owner.id)).toBe(owner.subject);
  });
});
