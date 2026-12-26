import type { AddressInfo } from "node:net";

import { serve } from "@hono/node-server";
import { getDb, sql } from "@staaash/db/client";
import { UPDATE_STATE_CHANGED_CHANNEL } from "@staaash/db/instance";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { WebSocketServer } from "ws";

import { SESSION_COOKIE_NAME } from "./auth/session";
import { authService } from "./auth/service";
import { createFilesService } from "./files/service";
import { app } from "./http/app";
import { createInstance, createOnboardedOwner } from "./plain-sql.test-helper";

const db = getDb();
const service = createFilesService();
let server: ReturnType<typeof serve>;
let base = "";

beforeAll(async () => {
  await createInstance();
  server = serve({
    fetch: app.fetch,
    port: 0,
    hostname: "127.0.0.1",
    websocket: { server: new WebSocketServer({ noServer: true }) },
  });
  await new Promise((resolve) => server.once("listening", resolve));
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

const createUser = async (owner = false) => {
  const { id, rootId } = await createOnboardedOwner({ isOwner: owner });
  const { sessionToken } = await authService.createSession(id, {});
  return {
    id,
    rootId,
    token: sessionToken,
    actor: { actorUserId: id },
  };
};

type Message = { type: string; data?: unknown };

/** A page's socket, with every message and how it closed. */
const connect = async (
  token: string | null,
  origin = `http://${base}`,
): Promise<{
  socket: WebSocket;
  messages: Message[];
  next: (type: string) => Promise<Message>;
  closed: Promise<number>;
}> => {
  const headers: Record<string, string> = { origin };
  if (token) headers.cookie = `${SESSION_COOKIE_NAME}=${token}`;
  // Node's WebSocket takes headers; a browser sends the cookie on its own.
  const socket = new WebSocket(`ws://${base}/api/live`, {
    headers,
  } as never);
  const messages: Message[] = [];
  const waiting: Array<{ type: string; resolve: (m: Message) => void }> = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as Message;
    messages.push(message);
    for (const wait of waiting.splice(0))
      if (wait.type === message.type) wait.resolve(message);
      else waiting.push(wait);
  });
  const closed = new Promise<number>((resolve) =>
    socket.addEventListener("close", (event) => resolve(event.code)),
  );
  const next = (type: string) =>
    new Promise<Message>((resolve, reject) => {
      waiting.push({ type, resolve });
      setTimeout(() => reject(new Error(`No ${type} message`)), 5000);
    });
  return { socket, messages, next, closed };
};

it("tells a member about their own file changes, with no names", async () => {
  const member = await createUser();
  const other = await createUser();
  const page = await connect(member.token);
  const first = await page.next("changes");
  expect(typeof first.data).toBe("string");

  const mine = page.next("changes");
  await service.createFolder({
    ...member.actor,
    parentId: member.rootId,
    name: "Taxes",
  });
  const message = await mine;
  expect(BigInt(message.data as string)).toBeGreaterThan(
    BigInt(first.data as string),
  );
  expect(JSON.stringify(message)).not.toContain("Taxes");

  const count = page.messages.length;
  await service.createFolder({
    ...other.actor,
    parentId: other.rootId,
    name: "Not yours",
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(page.messages.length).toBe(count);
  page.socket.close();
});

it("never sends a member update news or job state, even when asked", async () => {
  const member = await createUser();
  const page = await connect(member.token);
  await page.next("changes");
  page.socket.send(JSON.stringify({ type: "jobs", on: true }));
  await sql
    .raw(`SELECT pg_notify('${UPDATE_STATE_CHANGED_CHANNEL}', '')`)
    .execute(db);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(page.messages.map((message) => message.type)).toEqual(["changes"]);
  page.socket.close();
});

it("sends the owner update news, and job state once the Jobs page asks", async () => {
  const owner = await createUser(true);
  const page = await connect(owner.token);
  await page.next("update");
  expect(page.messages.some((message) => message.type === "state")).toBe(false);
  const state = page.next("state");
  page.socket.send(JSON.stringify({ type: "jobs", on: true }));
  expect((await state).data).toHaveProperty("summary");
  page.socket.close();
});

it("refuses a socket that is signed out, a device, or from another site", async () => {
  const member = await createUser();
  const device = await authService.createSession(member.id, {
    deviceName: "Laptop",
  });
  for (const page of [
    await connect(null),
    await connect(device.sessionToken),
    await connect(member.token, "https://elsewhere.example"),
  ]) {
    // The upgrade is answered with an error status, so it never opens.
    expect(await page.closed).toBe(1006);
    expect(page.messages).toEqual([]);
  }
});

it("closes a socket once its session is signed out", async () => {
  const member = await createUser();
  const page = await connect(member.token);
  await page.next("changes");
  await authService.revokeSession(member.token);
  await service.createFolder({
    ...member.actor,
    parentId: member.rootId,
    name: "After sign-out",
  });
  expect(await page.closed).toBe(4401);
  expect(JSON.stringify(page.messages)).not.toContain("After sign-out");
});
