import { afterEach, describe, expect, it } from "vite-plus/test";

import { assertIsolatedPostgresTestTarget } from "../../vitest.postgres.global";

import { getDb } from "@staaash/db/client";

// Other test files share this database, so only remove what this file made.
const emails = [
  "repo-test-pat@one.example",
  "repo-test-a@example.com",
  "repo-test-b@example.com",
];

const reset = async () => {
  assertIsolatedPostgresTestTarget({
    databaseUrl: process.env.DATABASE_URL!,
    databaseName: process.env.POSTGRES_TEST_DATABASE_NAME!,
  });
  await getDb().deleteFrom("User").where("email", "in", emails).execute();
};

const newUser = {
  passwordHash: null,
  isAdmin: false,
  storageLimitBytes: null,
  passwordChangeRequiredAt: null,
  temporaryPasswordIssuedAt: null,
  temporaryPasswordIssuedByUserId: null,
};

describe("auth repository unique checks", () => {
  afterEach(reset);

  it("tells a taken storage folder from a taken email", async () => {
    const { authRepository } = await import("@/server/auth/repository");
    await authRepository.createUser({
      ...newUser,
      email: "repo-test-pat@one.example",
      storageId: "repo-test-pat",
    });

    // The service retries with another folder name on this error.
    await expect(
      authRepository.createUser({
        ...newUser,
        email: "repo-test-pat@two.example",
        storageId: "repo-test-pat",
      }),
    ).rejects.toMatchObject({ code: "STORAGE_ID_COLLISION" });
    await expect(
      authRepository.createUser({
        ...newUser,
        email: "repo-test-pat@one.example",
        storageId: "repo-test-pat-2",
      }),
    ).rejects.toMatchObject({ code: "USER_ALREADY_EXISTS" });
  });

  it("lets one single sign-on identity belong to one account only", async () => {
    const { authRepository } = await import("@/server/auth/repository");
    const identity = { issuer: "https://id.example.com", subject: "sub-1" };
    await authRepository.createUser({
      ...newUser,
      email: "repo-test-a@example.com",
      storageId: "repo-test-a",
      oidc: identity,
    });
    const b = await authRepository.createUser({
      ...newUser,
      email: "repo-test-b@example.com",
      storageId: "repo-test-b",
    });

    await expect(
      authRepository.setOidcLink(b.id, identity),
    ).rejects.toMatchObject({ code: "OIDC_ALREADY_LINKED" });
    await authRepository.setOidcLink(b.id, {
      ...identity,
      subject: "sub-2",
    });
    // A second link never replaces the first, even when it races a check.
    await expect(
      authRepository.setOidcLink(b.id, { ...identity, subject: "sub-3" }),
    ).rejects.toMatchObject({ code: "OIDC_ALREADY_LINKED" });
    await expect(
      authRepository.setOidcLink("missing", {
        ...identity,
        subject: "sub-4",
      }),
    ).rejects.toMatchObject({ code: "USER_NOT_FOUND" });
    expect(await authRepository.findUserByOidc(identity)).toMatchObject({
      email: "repo-test-a@example.com",
      hasPassword: false,
      oidcLinked: true,
    });
  });
});

describe("auth repository session lookup", () => {
  afterEach(reset);

  it("reads a session with its own user, and sees a sign-out at once", async () => {
    const { authRepository } = await import("@/server/auth/repository");
    const user = await authRepository.createUser({
      ...newUser,
      email: "repo-test-a@example.com",
      storageId: "repo-test-a",
    });
    await authRepository.savePreferences({ userId: user.id, theme: "dark" });
    const seenAt = new Date("2026-06-16T10:00:00.000Z");
    const created = await authRepository.createSession({
      userId: user.id,
      tokenHash: "repo-test-token",
      expiresAt: new Date("2027-06-16T10:00:00.000Z"),
      metadata: { deviceName: "Laptop", viaOidc: true },
      now: seenAt,
    });
    // Apart from the user's own dates, so a mix-up shows.
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const updatedAt = new Date("2026-02-01T00:00:00.000Z");
    await getDb()
      .updateTable("Session")
      .set({
        createdAt,
        updatedAt,
        keyUse: "script",
        keyReadOnly: true,
        keyNoEnd: true,
        lockedUntil: seenAt,
      })
      .where("id", "=", created.id)
      .execute();

    const found =
      await authRepository.findSessionByTokenHash("repo-test-token");
    expect(found).toEqual({
      ...created,
      key: { use: "script", readOnly: true, folderId: null, noEnd: true },
      lockedUntil: seenAt,
      createdAt,
      updatedAt,
      user: await authRepository.findUserById(user.id),
      tokenHash: "repo-test-token",
      revokedAt: null,
    });
    expect(found?.user.preferences?.theme).toBe("dark");

    await authRepository.revokeSessionById(created.id, seenAt);
    expect(
      (await authRepository.findSessionByTokenHash("repo-test-token"))
        ?.revokedAt,
    ).toEqual(seenAt);
    expect(
      await authRepository.findSessionByTokenHash("repo-test-other"),
    ).toBeNull();
  });

  it("saves last seen once when many requests arrive together, and never after a sign-out", async () => {
    const { authRepository } = await import("@/server/auth/repository");
    const user = await authRepository.createUser({
      ...newUser,
      email: "repo-test-a@example.com",
      storageId: "repo-test-a",
    });
    const readAt = new Date("2026-06-16T10:00:00.000Z");
    const { id } = await authRepository.createSession({
      userId: user.id,
      tokenHash: "repo-test-token",
      expiresAt: new Date("2027-06-16T10:00:00.000Z"),
      now: readAt,
    });
    const saved = async () =>
      (await authRepository.findSessionByTokenHash("repo-test-token"))
        ?.lastSeenAt;
    const first = new Date("2026-06-16T10:01:00.000Z");
    const later = new Date("2026-06-16T10:01:00.005Z");

    await authRepository.touchSessionLastSeen(id, readAt, first);
    await authRepository.touchSessionLastSeen(id, readAt, later);
    expect(await saved()).toEqual(first);

    // A key that was never used has no time yet.
    await getDb()
      .updateTable("Session")
      .set({ lastSeenAt: null })
      .where("id", "=", id)
      .execute();
    await authRepository.touchSessionLastSeen(id, null, later);
    expect(await saved()).toEqual(later);

    await authRepository.revokeSessionById(id, later);
    await authRepository.touchSessionLastSeen(id, later, first);
    expect(await saved()).toEqual(later);
  });
});
