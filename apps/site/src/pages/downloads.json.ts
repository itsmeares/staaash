import type { APIRoute } from "astro";

import { findDownload, systems } from "../downloads";

// The newest files when the site was built, for clicks GitHub turns away.
export const GET: APIRoute = async () =>
  Response.json(
    Object.fromEntries(
      await Promise.all(
        systems.map(async (system) => [system, await findDownload(system)]),
      ),
    ),
  );
