import { validator } from "hono/validator";
import { z } from "zod";

import { startClearTrash } from "@/server/files/clear-trash";
import { filesService } from "@/server/files/service";
import { actorOf, requireUser, router } from "@/server/http/core";
import { lockedService } from "@/server/locked/service";
import { readStorageIdempotencyKey } from "@/server/storage-idempotency";

// Browser-only routes for the bundled web UI; keys and devices never open
// Locked, so these stay out of openapi.json.

const json = <T extends z.ZodType>(schema: T) =>
  validator("json", (value) => schema.parse(value) as z.output<T>);

const ok = { ok: true as const };

const locked = router().basePath("/api/locked");
locked.use("*", requireUser);

export const lockedRoutes = locked
  .get("/", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await lockedService.state(c.var.session));
  })
  .post("/pin", json(z.object({ pin: z.string() })), async (c) => {
    await lockedService.setPin(c.var.session, c.req.valid("json").pin);
    return c.json(ok);
  })
  .post("/unlock", json(z.object({ pin: z.string() })), async (c) => {
    await lockedService.unlock(c.var.session, c.req.valid("json").pin);
    return c.json(ok);
  })
  .post("/lock", async (c) => {
    await lockedService.lock(c.var.session);
    return c.json(ok);
  })
  .post("/touch", async (c) =>
    c.json({ closesInMs: await lockedService.touch(c.var.session) }),
  )
  .post(
    "/pin/change",
    json(z.object({ currentPin: z.string(), newPin: z.string() })),
    async (c) => {
      const { currentPin, newPin } = c.req.valid("json");
      await lockedService.changePin(c.var.session, currentPin, newPin);
      return c.json(ok);
    },
  )
  // Locked's folders, for the move picker inside Locked.
  .get("/tree", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({
      instanceName: "Locked",
      folders: await filesService.listFolderTree(actorOf(c.var.session), {
        locked: true,
      }),
    });
  })
  // Empties only Locked's trash; the status polls the usual Empty trash route.
  .post("/trash/clear", async (c) => {
    const operation = await startClearTrash(
      actorOf(c.var.session),
      readStorageIdempotencyKey(c.req.raw),
      { locked: true },
    );
    c.header("X-Storage-Mutation-Id", operation.operationId);
    return c.json(operation, 202);
  })
  .post(
    "/pin/reset",
    // No password after signing in again with the provider on Forgot PIN.
    json(z.object({ password: z.string().optional(), newPin: z.string() })),
    async (c) => {
      const { password, newPin } = c.req.valid("json");
      await lockedService.resetPin(c.var.session, password, newPin);
      return c.json(ok);
    },
  );
