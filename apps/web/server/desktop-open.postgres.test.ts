import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";

import { getDb } from "@staaash/db/client";
import { beforeAll, expect, it } from "vite-plus/test";

import { SESSION_COOKIE_NAME } from "./auth/session";
import { authService } from "./auth/service";
import { app } from "./http/app";
import { getStoragePath } from "./storage";

const db = getDb();

beforeAll(async () => {
  await db
    .insertInto("Instance")
    .values({
      id: "singleton",
      name: "Test drive",
      authSecret: "test-only",
      storageProtocolVersion: 2,
    })
    .onConflict((conflict) =>
      conflict.column("id").doUpdateSet({ storageProtocolVersion: 2 }),
    )
    .execute();
});

/** A person with a browser, a desktop app, and notes.txt in Files. */
const drive = async () => {
  const id = randomUUID();
  const user = await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@open.test`,
      storageId: id,
      passwordHash: "test-only",
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  await db
    .insertInto("UserPreference")
    .values({ userId: id, onboardingCompletedAt: new Date() })
    .execute();
  const root = await db
    .insertInto("Folder")
    .values({ ownerUserId: id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  await mkdir(getStoragePath(`files/${id}`), { recursive: true });
  const bytes = Buffer.from("notes");
  await writeFile(getStoragePath(`files/${id}/notes.txt`), bytes);
  const file = await db
    .insertInto("File")
    .values({
      ownerUserId: id,
      folderId: root.id,
      originalName: "notes.txt",
      storageKey: `files/${id}/notes.txt`,
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      contentChecksum: createHash("sha256").update(bytes).digest("hex"),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const browser = (await authService.createSession(id, {})).sessionToken;
  const device = (await authService.createSession(id, { deviceName: "Laptop" }))
    .sessionToken;
  const post = (path: string, body: unknown, headers: Record<string, string>) =>
    app.request(`http://localhost:3000${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const fromBrowser = (path: string, body: unknown) =>
    post(path, body, {
      cookie: `${SESSION_COOKIE_NAME}=${browser}`,
      host: "localhost:3000",
      origin: "http://localhost:3000",
    });
  const fromDevice = (path: string, body: unknown) =>
    post(path, body, {
      authorization: `Bearer ${device}`,
      "x-staaash-client": "2.2.0",
    });
  const ticketFor = async (fileId: string) =>
    fromBrowser("/api/desktop/open-ticket", { fileId });
  return { user, root, file, fromBrowser, fromDevice, ticketFor };
};

it("opens your own file on your own desktop app, and nobody else's", async () => {
  const me = await drive();
  const other = await drive();

  const issued = await me.ticketFor(me.file.id);
  expect(issued.status).toBe(200);
  expect(issued.headers.get("cache-control")).toBe("no-store");
  const { ticket } = (await issued.json()) as { ticket: string };

  // Another account's device can't use it, and doesn't use it up.
  expect((await other.fromDevice("/api/desktop/open", { ticket })).status).toBe(
    403,
  );
  const opened = await me.fromDevice("/api/desktop/open", { ticket });
  expect(opened.status).toBe(200);
  expect(await opened.json()).toEqual({
    file: expect.objectContaining({
      id: me.file.id,
      folderId: me.root.id,
      name: "notes.txt",
      sizeBytes: 5,
      checksum: me.file.contentChecksum,
    }),
  });

  // Used once; a link copied from the browser's history opens nothing.
  expect((await me.fromDevice("/api/desktop/open", { ticket })).status).toBe(
    403,
  );

  // Another account's file, and the wrong side.
  expect((await me.ticketFor(other.file.id)).status).toBe(404);
  expect((await me.fromBrowser("/api/desktop/open", { ticket })).status).toBe(
    403,
  );
  expect(
    (await me.fromDevice("/api/desktop/open-ticket", { fileId: me.file.id }))
      .status,
  ).toBe(403);
});

it("never opens a file in Locked on the desktop", async () => {
  const me = await drive();
  const { ticket } = (await (await me.ticketFor(me.file.id)).json()) as {
    ticket: string;
  };
  expect(
    (await me.fromBrowser("/api/locked/pin", { pin: "482913" })).status,
  ).toBe(200);
  const lockedRoot = await db
    .selectFrom("Folder")
    .selectAll()
    .where("ownerUserId", "=", me.user.id)
    .where("isLockedRoot", "=", true)
    .executeTakeFirstOrThrow();
  await db
    .updateTable("File")
    .set({ folderId: lockedRoot.id })
    .where("id", "=", me.file.id)
    .returning("id")
    .executeTakeFirstOrThrow();

  // Locked is open in this browser, and the ticket still says no.
  // Open or closed, the answer is the same and asks for no PIN.
  for (const close of [false, true]) {
    if (close) await me.fromBrowser("/api/locked/lock", {});
    const refused = await me.ticketFor(me.file.id);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "OPEN_IN_BROWSER" });
  }
  // A ticket from before the move finds nothing.
  expect((await me.fromDevice("/api/desktop/open", { ticket })).status).toBe(
    404,
  );
});
