import { validator } from "hono/validator";
import { z } from "zod";

import { router } from "@/server/http/core";
import {
  lookForBackups,
  retryRestore,
  startRestore,
  stopRestore,
} from "@/server/restores";

const wanted = z.object({ drive: z.string(), backup: z.string() });

/**
 * Open to anyone, like setup: they only do something on a Staaash that nobody
 * uses yet.
 */
export const restoreRoutes = router()
  .post(
    "/api/restore",
    validator("json", (value) => wanted.parse(value)),
    async (c) => {
      await startRestore(c.req.valid("json"));
      return c.json({ ok: true as const });
    },
  )
  .post("/api/restore/look", async (c) => {
    await lookForBackups();
    return c.json({ ok: true as const });
  })
  .post("/api/restore/retry", async (c) => {
    await retryRestore();
    return c.json({ ok: true as const });
  })
  .post("/api/restore/stop", async (c) => {
    await stopRestore();
    return c.json({ ok: true as const });
  });
