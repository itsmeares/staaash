import {
  afterEach,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from "vite-plus/test";

import { assertIsolatedPostgresTestTarget } from "../../vitest.postgres.global";

const resetPostgresState = async () => {
  assertIsolatedPostgresTestTarget({
    databaseUrl: inject("postgresDatabaseUrl"),
    databaseName: inject("postgresDatabaseName"),
  });

  const { getDb } = await import("@staaash/db/client");
  const db = getDb();
  await db.deleteFrom("UploadChunk").execute();
  await db.deleteFrom("UploadSession").execute();
  await db.deleteFrom("StorageMutation").execute();
  await db.deleteFrom("FileVersion").execute();
  await db.deleteFrom("File").execute();
  await db.deleteFrom("Folder").execute();
  await db.deleteFrom("Session").execute();
  await db.deleteFrom("User").execute();
  await db.deleteFrom("Instance").execute();
};

describe("bootstrap sessions", () => {
  let originalAuthSecret: string | undefined;

  beforeEach(async () => {
    originalAuthSecret = process.env.AUTH_SECRET;
    delete process.env.AUTH_SECRET;
    vi.resetModules();
    await resetPostgresState();
  });

  afterEach(() => {
    return resetPostgresState().finally(() => {
      if (originalAuthSecret === undefined) delete process.env.AUTH_SECRET;
      else process.env.AUTH_SECRET = originalAuthSecret;
      vi.resetModules();
    });
  });

  it("keeps the bootstrap session valid after startup prewarming and restart", async () => {
    const { getDb } = await import("@staaash/db/client");
    const db = getDb();

    expect(
      await db
        .selectFrom("Instance")
        .selectAll()
        .where("id", "=", "singleton")
        .executeTakeFirst(),
    ).toBeUndefined();

    const { startup } = await import("@/server/startup");
    await startup();

    const { authService } = await import("@/server/auth/service");
    const bootstrap = await authService.bootstrap({
      instanceName: "Test Staaash",
      email: "owner@example.com",
      password: "long-owner-password",
    });

    vi.resetModules();
    const { authService: restartedAuthService } =
      await import("@/server/auth/service");

    await expect(
      restartedAuthService.getSession(bootstrap.sessionToken),
    ).resolves.toMatchObject({ user: { email: "owner@example.com" } });
  });
});
