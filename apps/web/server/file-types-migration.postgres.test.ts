import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { expect, inject, it } from "vite-plus/test";
import { getDb } from "@staaash/db/client";

const migrationPath = new URL(
  "../../../packages/db/prisma/migrations/20261106000000_file_types_from_names/migration.sql",
  import.meta.url,
);

it("gives generic uploads their type from the name and keeps folder dates", async () => {
  const db = getDb();
  const user = await db
    .insertInto("User")
    .values({
      email: `${randomUUID()}@types.test`,
      storageId: randomUUID(),
      passwordHash: "fake",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const folder = await db
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
    .returningAll()
    .executeTakeFirstOrThrow();
  const entries = [
    ["Photo.PNG", "application/octet-stream", "image/png"],
    ["clip.mp4", " Application/Octet-Stream; charset=binary", "video/mp4"],
    ["song.mp3", "", "audio/mpeg"],
    ["declared.mp4", "video/webm", "video/webm"],
    ["page.html", "application/octet-stream", "application/octet-stream"],
    ["archive.png.zip", "application/octet-stream", "application/octet-stream"],
    ["png", "application/octet-stream", "application/octet-stream"],
  ] as const;
  const files = [];
  for (const [name, mimeType] of entries) {
    files.push(
      await db
        .insertInto("File")
        .values({
          ownerUserId: user.id,
          folderId: folder.id,
          originalName: name,
          mimeType,
          storageKey: `${user.storageId}/${name}`,
          sizeBytes: 10n,
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
  }
  const folderDate = new Date("2026-01-01T00:00:00Z");
  await db
    .updateTable("Folder")
    .set({ modifiedAt: folderDate })
    .where("id", "=", folder.id)
    .execute();

  const client = new Client({
    connectionString: inject("postgresDatabaseUrl"),
  });
  await client.connect();
  try {
    await client.query(await readFile(migrationPath, "utf8"));
  } finally {
    await client.end();
  }

  const stored = await db
    .selectFrom("File")
    .select(["originalName", "mimeType"])
    .where(
      "id",
      "in",
      files.map((file) => file.id),
    )
    .execute();
  expect(
    Object.fromEntries(
      stored.map((file) => [file.originalName, file.mimeType]),
    ),
  ).toEqual(
    Object.fromEntries(entries.map(([name, , after]) => [name, after])),
  );
  expect(
    (
      await db
        .selectFrom("Folder")
        .selectAll()
        .where("id", "=", folder.id)
        .executeTakeFirstOrThrow()
    ).modifiedAt,
  ).toEqual(folderDate);
});
