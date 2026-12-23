import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";

import { getDb } from "@staaash/db/client";
import { saveFileText } from "@staaash/db/file-text";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { createKey, toKeyViews } from "@/server/auth/keys";
import { createFilesService } from "@/server/files/service";
import { createApp } from "@/server/http/core";
import { mcpRoutes } from "@/server/http/routes/mcp";
import { getStoragePath } from "@/server/storage";
import { countRows } from "./count-rows.test-helper";

const db = getDb();
const files = createFilesService();
const app = createApp().route("/", mcpRoutes);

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

/** A drive with /Trips/plan.md and /Work/secret.txt. */
const drive = async () => {
  const id = randomUUID();
  await db
    .insertInto("User")
    .values({
      id,
      email: `${id}@mcp.test`,
      storageId: id,
      passwordHash: "test-only",
    })
    .execute();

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
  const actor = { actorUserId: id, actorRole: "member" as const };
  const { folders } = await files.ensureFolderPaths({
    ...actor,
    parentId: root.id,
    paths: ["Trips", "Work"],
  });
  const folderId = (name: string) =>
    folders.find((folder) => folder.path === name)!.folderId;
  for (const [folder, name, text] of [
    ["Trips", "plan.md", "Day 1: the coast"],
    ["Work", "secret.txt", "trips budget"],
  ] as const) {
    await files.uploadFiles({
      ...actor,
      folderId: folderId(folder),
      idempotencyKey: randomUUID(),
      items: [
        {
          clientKey: name,
          originalName: name,
          conflictStrategy: "fail",
          file: new File([text], name, { type: "text/plain" }),
        },
      ],
    });
  }
  return { id, trips: folderId("Trips"), work: folderId("Work") };
};

type ToolResult = {
  isError?: boolean;
  content: { type: string; text?: string }[];
};

let requestId = 0;
const rpc = async (token: string, method: string, params: object) => {
  const response = await app.request("http://localhost/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++requestId,
      method,
      params,
    }),
  });
  expect(response.status).toBe(200);
  // Older clients get the answer as one server-sent event.
  const body = await response.text();
  const data = body.startsWith("{")
    ? body
    : body
        .split("\n")
        .find((line) => line.startsWith("data: "))!
        .slice(6);
  return (JSON.parse(data) as { result: unknown }).result;
};

const tool = async (token: string, name: string, args: object = {}) => {
  const result = (await rpc(token, "tools/call", {
    name,
    arguments: args,
  })) as ToolResult;
  const text = result.content.map((part) => part.text ?? "").join("\n");
  return { error: result.isError ? text : null, text };
};

const json = (text: string) => JSON.parse(text) as Record<string, unknown>;

const key = async (
  userId: string,
  options: { readOnly?: boolean; folderId?: string | null } = {},
) =>
  (
    await createKey(userId, {
      name: "Test",
      use: "ai",
      readOnly: options.readOnly ?? false,
      folderId: options.folderId ?? null,
      endsInDays: 30,
    })
  ).token;

describe("MCP", () => {
  it("shows a folder key only what is inside its folder", async () => {
    const { id, trips } = await drive();
    const token = await key(id, { folderId: trips });

    const listing = json(
      (await tool(token, "list_folder", { path: "/" })).text,
    );
    expect(listing.entries).toEqual([
      expect.objectContaining({ path: "/plan.md", kind: "file" }),
    ]);
    // "Work" is outside, and "trips budget" only matches by its text.
    const found = json((await tool(token, "search", { query: "trips" })).text);
    expect(found.results).toEqual([]);
    expect(
      json((await tool(token, "search", { query: "plan" })).text).results,
    ).toEqual([expect.objectContaining({ path: "/plan.md" })]);
    expect((await tool(token, "read_file", { path: "/plan.md" })).text).toBe(
      "Day 1: the coast",
    );
    expect((await tool(token, "get_info", { path: "/../Work" })).error).toMatch(
      /without "\." or "\.\."/,
    );
    expect(
      (await tool(token, "read_file", { path: "/Work/secret.txt" })).error,
    ).toBe("Nothing is at /Work/secret.txt.");
  });

  it("reads a PDF by its pages, waiting for the worker to read it first", async () => {
    const { id } = await drive();
    const token = await key(id);
    const root = await db
      .selectFrom("Folder")
      .selectAll()
      .where("ownerUserId", "=", id)
      .where("isFilesRoot", "=", true)
      .executeTakeFirstOrThrow();
    await files.uploadFiles({
      actorUserId: id,
      actorRole: "member",
      folderId: root.id,
      idempotencyKey: randomUUID(),
      items: [
        {
          clientKey: "bill.pdf",
          originalName: "bill.pdf",
          conflictStrategy: "fail",
          file: new File(["%PDF-1.7"], "bill.pdf", { type: "application/pdf" }),
        },
      ],
    });
    const pdf = await db
      .selectFrom("File")
      .selectAll()
      .where("ownerUserId", "=", id)
      .where("originalName", "=", "bill.pdf")
      .executeTakeFirstOrThrow();

    const started = Date.now();
    const reading = tool(token, "read_file", { path: "/bill.pdf" });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await saveFileText(pdf, {
      status: "ready",
      source: "pdf",
      text: "Electricity bill\fTotal due Friday",
      finished: true,
    });
    expect((await reading).text).toBe(
      "[Page 1]\nElectricity bill\n\n[Page 2]\nTotal due Friday",
    );
    // The worker's notice wakes the wait; without it, the next look is 5 s away.
    expect(Date.now() - started).toBeLessThan(4_000);

    expect(
      json((await tool(token, "search", { query: "electricity" })).text)
        .results,
    ).toEqual([
      expect.objectContaining({
        path: "/bill.pdf",
        match: "text",
        snippet: "Electricity bill Total due Friday",
      }),
    ]);
  });

  it("finds a folder key's recent files behind many newer ones elsewhere", async () => {
    const { id, trips, work } = await drive();
    const token = await key(id, { folderId: trips });
    const plan = await db
      .selectFrom("File")
      .selectAll()
      .where("ownerUserId", "=", id)
      .where("folderId", "=", trips)
      .executeTakeFirstOrThrow();
    const elsewhere = Array.from({ length: 520 }, (_, index) => ({
      id: randomUUID(),
      ownerUserId: id,
      folderId: work,
      originalName: `log-${index}.txt`,
      storageKey: randomUUID(),
      mimeType: "text/plain",
      sizeBytes: 1,
    }));
    await db.insertInto("File").values(elsewhere).execute();
    const now = Date.now();
    await db
      .insertInto("RecentFile")
      .values([
        {
          userId: id,
          fileId: plan.id,
          lastInteractedAt: new Date(now - 60_000_000),
        },
        ...elsewhere.map((file, index) => ({
          userId: id,
          fileId: file.id,
          lastInteractedAt: new Date(now - index * 1000),
        })),
      ])
      .execute();

    const recent = json((await tool(token, "search")).text);
    expect(recent.results).toEqual([
      expect.objectContaining({ path: "/plan.md" }),
    ]);
  });

  it("leaves Locked out of recent items, even ones opened while it was open", async () => {
    const { id, trips } = await drive();
    const token = await key(id);
    const filesRoot = await db
      .selectFrom("Folder")
      .selectAll()
      .where("ownerUserId", "=", id)
      .where("isFilesRoot", "=", true)
      .executeTakeFirstOrThrow();
    const lockedRoot = await db
      .insertInto("Folder")
      .values({
        ownerUserId: id,
        name: ".staaash-locked",
        parentId: filesRoot.id,
        isLockedRoot: true,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const hidden = await db
      .insertInto("Folder")
      .values({ ownerUserId: id, name: "Hidden", parentId: lockedRoot.id })
      .returningAll()
      .executeTakeFirstOrThrow();
    const diary = await db
      .insertInto("File")
      .values({
        ownerUserId: id,
        folderId: hidden.id,
        originalName: "diary.txt",
        storageKey: randomUUID(),
        mimeType: "text/plain",
        sizeBytes: 1,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const plan = await db
      .selectFrom("File")
      .selectAll()
      .where("ownerUserId", "=", id)
      .where("folderId", "=", trips)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("RecentFile")
      .values([
        { userId: id, fileId: plan.id, lastInteractedAt: new Date() },
        { userId: id, fileId: diary.id, lastInteractedAt: new Date() },
      ])
      .execute();
    await db
      .insertInto("RecentFolder")
      .values(
        [lockedRoot, hidden].map((folder) => ({
          userId: id,
          folderId: folder.id,
          lastInteractedAt: new Date(),
        })),
      )
      .execute();

    const recent = json((await tool(token, "search")).text);
    expect(recent.results).toEqual([
      expect.objectContaining({ path: "/Trips/plan.md" }),
    ]);
  });

  it("lists a big folder a page at a time", async () => {
    const { id, work } = await drive();
    const token = await key(id);
    await db
      .insertInto("File")
      .values(
        Array.from({ length: 201 }, (_, index) => ({
          ownerUserId: id,
          folderId: work,
          originalName: `log-${String(index).padStart(3, "0")}.txt`,
          storageKey: randomUUID(),
          mimeType: "text/plain",
          sizeBytes: 1,
        })),
      )
      .execute();
    const first = json(
      (await tool(token, "list_folder", { path: "/Work" })).text,
    );
    expect(first).toMatchObject({ total: 202, nextOffset: 200 });
    expect(first.entries).toHaveLength(200);
    const last = json(
      (await tool(token, "list_folder", { path: "/Work", offset: 200 })).text,
    );
    expect(last.nextOffset).toBeUndefined();
    expect(last.entries).toEqual([
      expect.objectContaining({ path: "/Work/log-200.txt" }),
      expect.objectContaining({ path: "/Work/secret.txt" }),
    ]);
  });

  it("renames first when the old name is taken where it goes", async () => {
    const { id } = await drive();
    const token = await key(id);
    await tool(token, "write_file", { path: "/Work/plan.md", content: "B" });

    const moved = await tool(token, "move", {
      from: "/Trips/plan.md",
      to: "/Work/day-one.md",
    });
    expect(moved.error).toBeNull();
    expect(json(moved.text).to).toBe("/Work/day-one.md");
    expect(
      (await tool(token, "read_file", { path: "/Work/day-one.md" })).text,
    ).toBe("Day 1: the coast");
    expect(
      (await tool(token, "read_file", { path: "/Work/plan.md" })).text,
    ).toBe("B");
  });

  it("copies a file or folder into a folder", async () => {
    const { id } = await drive();
    const token = await key(id);

    const copied = await tool(token, "copy", {
      from: "/Trips/plan.md",
      to: "/Trips",
    });
    expect(copied.error).toBeNull();
    expect(json(copied.text).to).toBe("/Trips/plan (1).md");
    const folder = json(
      (await tool(token, "copy", { from: "/Trips", to: "/Work" })).text,
    );
    expect(folder.to).toBe("/Work/Trips");
    expect(
      (await tool(token, "read_file", { path: "/Work/Trips/plan (1).md" }))
        .text,
    ).toBe("Day 1: the coast");
    expect((await tool(token, "copy", { from: "/", to: "/Work" })).error).toBe(
      "The top folder can't be copied.",
    );
  });

  it("refuses a move it can't finish before changing anything", async () => {
    const { id } = await drive();
    const token = await key(id);
    await tool(token, "write_file", { path: "/Work/plan.md", content: "B" });
    await tool(token, "write_file", { path: "/Trips/new.md", content: "A" });

    expect(
      (
        await tool(token, "move", {
          from: "/Trips/plan.md",
          to: "/Work/secret.txt",
        })
      ).error,
    ).toBe("/Work/secret.txt already exists.");
    expect(
      (
        await tool(token, "move", {
          from: "/Trips/plan.md",
          to: "/Work/new.md",
        })
      ).error,
    ).toMatch(/can't move and take its new name in one step/);
    // "Trips" is taken where it would go, so a rename would run first.
    await tool(token, "create_folder", { path: "/Trips/Inner/Trips" });
    expect(
      (await tool(token, "move", { from: "/Trips", to: "/Trips/Inner/Away" }))
        .error,
    ).toBe("A folder can't move into itself.");
    expect(
      (await tool(token, "read_file", { path: "/Trips/plan.md" })).text,
    ).toBe("Day 1: the coast");
    expect(
      (await tool(token, "get_info", { path: "/Work/new.md" })).error,
    ).toBe("Nothing is at /Work/new.md.");
  });

  it("says when a file has lost its content", async () => {
    const { id } = await drive();
    const token = await key(id);
    const info = async () =>
      json((await tool(token, "get_info", { path: "/Work/secret.txt" })).text);
    expect(await info()).not.toHaveProperty("contentMissing");
    await db
      .updateTable("File")
      .set({ storageStatus: "missing", storageMissingAt: new Date() })
      .where("ownerUserId", "=", id)
      .where("originalName", "=", "secret.txt")
      .execute();
    expect(await info()).toMatchObject({ contentMissing: true });

    // A PDF's text comes from the worker, which would never answer.
    await db
      .updateTable("File")
      .set({ originalName: "secret.pdf", mimeType: "application/pdf" })
      .where("ownerUserId", "=", id)
      .where("originalName", "=", "secret.txt")
      .execute();
    expect(
      (await tool(token, "read_file", { path: "/Work/secret.pdf" })).error,
    ).toMatch(/content is missing from storage/);
  });

  it("sees the whole drive without a folder", async () => {
    const { id } = await drive();
    const token = await key(id);
    const found = json((await tool(token, "search", { query: "secret" })).text);
    expect(found.results).toEqual([
      expect.objectContaining({ path: "/Work/secret.txt" }),
    ]);
  });

  it("keeps the old content as a version when write_file replaces a file", async () => {
    const { id, trips } = await drive();
    const token = await key(id, { folderId: trips });

    expect(
      (await tool(token, "write_file", { path: "/plan.md", content: "new" }))
        .error,
    ).toMatch(/already exists/);
    const replaced = await tool(token, "write_file", {
      path: "/plan.md",
      content: "Day 1: the hills",
      replace: true,
    });
    expect(replaced.error).toBeNull();
    expect((await tool(token, "read_file", { path: "/plan.md" })).text).toBe(
      "Day 1: the hills",
    );
    const plans = await db
      .selectFrom("File")
      .select(["id", "originalName"])
      .where("ownerUserId", "=", id)
      .where("folderId", "=", trips)
      .execute();
    expect(plans).toEqual([
      expect.objectContaining({ originalName: "plan.md" }),
    ]);
    expect(
      await countRows(
        db.selectFrom("FileVersion").where("fileId", "=", plans[0]!.id),
      ),
    ).toBe(1);
  });

  it("makes folders, moves, renames, and trashes inside the folder", async () => {
    const { id, trips } = await drive();
    const token = await key(id, { folderId: trips });

    expect(
      (await tool(token, "create_folder", { path: "/Days/One" })).error,
    ).toBeNull();
    expect(
      (await tool(token, "move", { from: "/plan.md", to: "/Days/One/day.md" }))
        .error,
    ).toBeNull();
    expect(
      (await tool(token, "move", { from: "/Days", to: "/Itinerary" })).error,
    ).toBeNull();
    expect(
      (await tool(token, "read_file", { path: "/Itinerary/One/day.md" })).text,
    ).toBe("Day 1: the coast");
    expect(
      (await tool(token, "trash", { path: "/Itinerary" })).error,
    ).toBeNull();
    expect(
      json((await tool(token, "list_folder", { path: "/" })).text).entries,
    ).toEqual([]);
    expect((await tool(token, "trash", { path: "/" })).error).toBe(
      "The top folder can't go to the Trash.",
    );
  });

  it("gives a read-only key no tools that change anything", async () => {
    const { id } = await drive();
    const token = await key(id, { readOnly: true });
    const { tools } = (await rpc(token, "tools/list", {})) as {
      tools: { name: string }[];
    };
    expect(tools.map((entry) => entry.name).sort()).toEqual([
      "get_info",
      "list_folder",
      "read_file",
      "search",
    ]);
  });

  it("refuses a key whose folder went to the Trash", async () => {
    const { id, trips } = await drive();
    const token = await key(id, { folderId: trips });
    await files.trashFolder({
      actorUserId: id,
      actorRole: "member",
      folderId: trips,
      idempotencyKey: randomUUID(),
    });
    expect((await tool(token, "list_folder")).error).toMatch(
      /folder is gone or in the trash/,
    );
  });

  it("holds only AI keys to a folder, and only to one of yours", async () => {
    const mine = await drive();
    const theirs = await drive();
    const make = (use: "ai" | "script", folderId: string) =>
      createKey(mine.id, {
        name: "Test",
        use,
        readOnly: true,
        folderId,
        endsInDays: null,
      });
    await expect(make("script", mine.trips)).rejects.toMatchObject({
      code: "KEY_FOLDER_INVALID",
    });
    await expect(make("ai", theirs.trips)).rejects.toMatchObject({
      code: "KEY_FOLDER_INVALID",
    });
    const { key: made } = await make("ai", mine.trips);
    expect(made).toMatchObject({
      use: "ai",
      readOnly: true,
      folder: { id: mine.trips, name: "Trips" },
      expiresAt: null,
      lastUsedAt: null,
    });

    // Once in Locked, the folder can't take a key and its name never shows.
    const lockedRoot = await db
      .insertInto("Folder")
      .values({
        ownerUserId: mine.id,
        parentId: (
          await db
            .selectFrom("Folder")
            .selectAll()
            .where("ownerUserId", "=", mine.id)
            .where("isFilesRoot", "=", true)
            .executeTakeFirstOrThrow()
        ).id,
        name: ".staaash-locked",
        isLockedRoot: true,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await db
      .updateTable("Folder")
      .set({ parentId: lockedRoot.id })
      .where("id", "=", mine.trips)
      .returning("id")
      .executeTakeFirstOrThrow();
    await expect(make("ai", mine.trips)).rejects.toMatchObject({
      code: "KEY_FOLDER_INVALID",
    });
    const [listed] = await toKeyViews([
      {
        id: made.id,
        deviceName: "Test",
        key: { use: "ai", readOnly: true, folderId: mine.trips, noEnd: true },
        lastSeenAt: null,
        expiresAt: new Date(),
        createdAt: new Date(),
      },
    ]);
    expect(listed!.folder).toEqual({ id: mine.trips, name: null });
  });
});
