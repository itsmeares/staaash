import type { Hono } from "hono";
import { z } from "zod";

import { jsonBody } from "./request";
import {
  type Folder,
  type PreviewEnv,
  type State,
  PreviewError,
  isDeleted,
  password,
  pathOf,
  publicFolder,
  requireUser,
  rootOf,
} from "./state";

const pinSchema = z.string().regex(/^\d{6,32}$/, "Use 6 to 32 digits.");

const lockedOf = (state: State) => {
  const user = requireUser(state);
  let locked = state.locked.get(user.id);
  if (!locked) {
    locked = { pin: null, open: false, failures: 0, retryAt: 0 };
    state.locked.set(user.id, locked);
  }
  return locked;
};

const signInOnly = (state: State) => state.scenario === "locked-sign-in";

const WAIT_MINUTES = [1, 5, 15, 60];

/** The server's waits: 5 free wrong tries, then 1, 5, 15 and 60 minutes. */
const countTry = (
  locked: ReturnType<typeof lockedOf>,
  right: boolean,
  wrong: [message: string, code: string],
) => {
  const now = Date.now();
  if (locked.retryAt > now) {
    throw new PreviewError(
      429,
      "Too many wrong tries. Wait, then try again.",
      "LOCKED_WAIT",
      { retryAt: new Date(locked.retryAt).toISOString() },
    );
  }
  if (right) {
    locked.failures = 0;
    return;
  }
  locked.failures += 1;
  const step = locked.failures - 5;
  locked.retryAt =
    step < 0 ? 0 : now + WAIT_MINUTES[Math.min(step, 3)]! * 60_000;
  throw new PreviewError(
    401,
    ...wrong,
    locked.retryAt
      ? { retryAt: new Date(locked.retryAt).toISOString() }
      : undefined,
  );
};
const WRONG_PIN: [string, string] = ["That PIN is wrong.", "LOCKED_PIN_WRONG"];

/** Locked's top folder, made with the first PIN like on the server. */
export const lockedRootOf = (state: State): Folder => {
  const root = rootOf(state);
  const existing = state.folders.find(
    (f) => f.ownerUserId === root.ownerUserId && f.isLockedRoot,
  );
  if (existing) return existing;
  const folder: Folder = {
    ...root,
    id: `${root.ownerUserId}-locked`,
    name: ".staaash-locked",
    parentId: root.id,
    isFilesRoot: false,
    isLockedRoot: true,
    locked: true,
    favorite: false,
    pinned: false,
  };
  state.folders.push(folder);
  return folder;
};

export const assertLockedOpen = (state: State, item: { locked?: boolean }) => {
  if (item.locked && !lockedOf(state).open)
    throw new PreviewError(
      403,
      "Locked is closed. Enter your PIN to open it.",
      "LOCKED",
    );
};

const ok = { ok: true as const };

export function mountLocked(app: Hono<PreviewEnv>) {
  app.get("/api/locked", (c) => {
    const locked = lockedOf(c.var.state);
    return c.json({
      hasPin: locked.pin !== null,
      open: locked.open,
      // The preview keeps Locked open until Lock or a reset.
      openUntil: locked.open ? "2099-01-01T00:00:00.000Z" : null,
      retryAt:
        locked.retryAt > Date.now()
          ? new Date(locked.retryAt).toISOString()
          : null,
      clearedAt: null,
      resetWith: signInOnly(c.var.state) ? "sign-in" : "password",
      providerName: signInOnly(c.var.state) ? "Sample ID" : null,
      resetReady: locked.resetReady ?? false,
      rootId: locked.pin ? lockedRootOf(c.var.state).id : null,
    });
  });
  app.post("/api/locked/pin", async (c) => {
    const locked = lockedOf(c.var.state);
    if (locked.pin) throw new PreviewError(409, "Locked already has a PIN.");
    locked.pin = pinSchema.parse((await jsonBody(c.req.raw)).pin);
    lockedRootOf(c.var.state);
    locked.open = true;
    return c.json(ok);
  });
  app.post("/api/locked/unlock", async (c) => {
    const locked = lockedOf(c.var.state);
    countTry(locked, (await jsonBody(c.req.raw)).pin === locked.pin, WRONG_PIN);
    locked.open = true;
    return c.json(ok);
  });
  app.post("/api/locked/lock", (c) => {
    lockedOf(c.var.state).open = false;
    return c.json(ok);
  });
  app.post("/api/locked/touch", (c) =>
    c.json({
      openUntil: lockedOf(c.var.state).open ? "2099-01-01T00:00:00.000Z" : null,
    }),
  );
  app.post("/api/locked/pin/change", async (c) => {
    const body = await jsonBody(c.req.raw);
    const locked = lockedOf(c.var.state);
    countTry(locked, body.currentPin === locked.pin, WRONG_PIN);
    locked.pin = pinSchema.parse(body.newPin);
    return c.json(ok);
  });
  // The sample provider says yes at once and sends the browser back.
  app.post("/api/auth/oidc/locked-reset", (c) => {
    lockedOf(c.var.state).resetReady = true;
    return c.redirect("/locked", 303);
  });
  app.post("/api/locked/pin/reset", async (c) => {
    const body = await jsonBody(c.req.raw);
    const locked = lockedOf(c.var.state);
    if (body.password === undefined) {
      if (!locked.resetReady) {
        throw new PreviewError(
          403,
          "Sign in again on Forgot PIN, then pick a new PIN.",
        );
      }
    } else {
      countTry(locked, body.password === password, [
        "Use the sample password shown on the preview controls page.",
        "LOCKED_PASSWORD_WRONG",
      ]);
    }
    locked.pin = pinSchema.parse(body.newPin);
    locked.open = true;
    locked.resetReady = false;
    return c.json(ok);
  });
  app.get("/api/locked/tree", (c) => {
    const state = c.var.state;
    assertLockedOpen(state, { locked: true });
    return c.json({
      instanceName: "Locked",
      folders: state.folders
        .filter(
          (f) =>
            f.ownerUserId === state.userId && f.locked && !isDeleted(state, f),
        )
        .map((f) => ({
          ...publicFolder(f),
          isFilesRoot: f.isLockedRoot ?? false,
          name: f.isLockedRoot ? "Locked" : f.name,
          pathLabel: pathOf(state, f.id),
          color: f.color ?? null,
        })),
    });
  });
  app.post("/api/locked/trash/clear", (c) => {
    const state = c.var.state;
    assertLockedOpen(state, { locked: true });
    const trashed = [...state.files, ...state.folders].filter(
      (i) => i.ownerUserId === state.userId && i.locked && i.deletedAt,
    );
    const ids = new Set(trashed.map((i) => i.id));
    state.files = state.files.filter(
      (f) => !ids.has(f.id) && !(f.folderId && ids.has(f.folderId)),
    );
    state.folders = state.folders.filter((f) => !ids.has(f.id));
    // The preview has no worker, so the run has already finished.
    return c.json(
      {
        operationId: crypto.randomUUID(),
        status: "succeeded",
        totalCount: ids.size,
        doneCount: ids.size,
        response: {
          deletedFileCount: trashed.filter((i) => "mimeType" in i).length,
          deletedFolderCount: trashed.filter((i) => !("mimeType" in i)).length,
        },
      },
      202,
    );
  });
}
