import type { HttpBindings } from "@hono/node-server";
import { OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context, HonoRequest, MiddlewareHandler } from "hono";
import { contextStorage } from "hono/context-storage";
import { getCookie, setCookie } from "hono/cookie";
import { defineMiddleware } from "hono/handler";
import { HTTPException } from "hono/http-exception";
import { validator } from "hono/validator";
import { ZodError } from "zod";

import { canAccessAdminSurface } from "@/server/access";
import { AuthError } from "@/server/auth/errors";
import { getRequestSession } from "@/server/auth/guards";
import { isKeyToken } from "@/server/auth/keys";
import { SESSION_COOKIE_NAME } from "@/server/auth/session";
import type { SessionKey } from "@/server/auth/types";
import { getBaseUrl } from "@/server/request";
import {
  areFilesMissing,
  FilesDiskMissingError,
  isRestoring,
} from "@/server/startup";
import {
  attachStorageMutationHeader,
  readStorageIdempotencyKey,
} from "@/server/storage-idempotency";

export type Session = NonNullable<
  Awaited<ReturnType<typeof getRequestSession>>
>;

export type AppEnv = {
  /** Set by the Node server; absent when tests call the app directly. */
  Bindings: Partial<HttpBindings>;
  Variables: {
    session: Session;
    idempotencyKey: string;
  };
};

const bearerToken = (request: Request) => {
  const header = request.headers.get("authorization");
  return header?.startsWith("Bearer ") ? header.slice(7).trim() : null;
};

export const MCP_PATH = "/mcp";

/**
 * The oldest desktop app this server still speaks to. Older apps read a move
 * into Locked as a delete, and a backup folder uploads the file again.
 */
const MIN_CLIENT_VERSION = "2.2.0";
const CLIENT_VERSION_HEADER = "x-staaash-client";

const release = (version: string) =>
  /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number) ?? null;

/** A candidate counts as its release, as the desktop app counts it. */
const isSupportedClient = (
  version: string | undefined,
  oldest = MIN_CLIENT_VERSION,
) => {
  const have = release(version ?? "");
  const need = release(oldest);
  if (!have || !need) return false;
  const differs = have.findIndex((part, index) => part !== need[index]);
  return differs === -1 || have[differs] > need[differs];
};

/** Where an API key works at all. Anywhere else a key counts as no sign-in. */
const KEY_ROUTES =
  /^\/(?:mcp$|api\/(?:files|uploads|shares|search|sync)(?:\/|$))/;

/**
 * A desktop device or a key sends its token in a header; browsers send the
 * cookie. A key works only in the header, and only on the routes it is for,
 * so every caller gets the same answer whether it uses requireUser or not.
 */
export const sessionToken = (c: Context) => {
  const header = c.req.header("authorization") !== undefined;
  const token = header
    ? bearerToken(c.req.raw)
    : (getCookie(c, SESSION_COOKIE_NAME) ?? null);
  return isKeyToken(token) && !(header && KEY_ROUTES.test(c.req.path))
    ? null
    : token;
};

// A read-only key may still pack a zip of what it can read.
const READ_ONLY_POST = "/api/files/archives";

/** AI keys work only through MCP, and read-only keys only read. */
const assertKeyAllowed = (key: SessionKey, { path, method }: HonoRequest) => {
  // The MCP tools apply read-only and the folder themselves.
  if (path === MCP_PATH) return;
  if (key.use === "ai") throw new AuthError("KEY_AI_ONLY");
  const reads =
    SAFE_METHODS.has(method) || (method === "POST" && path === READ_ONLY_POST);
  if (key.readOnly && !reads) throw new AuthError("KEY_READ_ONLY");
};

/** Only a browser opens Locked; a desktop device or a key never does. */
export const isLockedOpen = (session: Session, now = new Date()) =>
  !session.deviceName &&
  !session.key &&
  !!session.lockedUntil &&
  session.lockedUntil > now;

export const actorOf = (session: Session) => ({
  actorUserId: session.user.id,
  lockedOpen: isLockedOpen(session),
});

/** Checks the JSON body of a route that is not in openapi.json. */
export const jsonInput = <T extends z.ZodType>(
  schema: T,
): MiddlewareHandler<
  AppEnv,
  string,
  { in: { json: z.input<T> }; out: { json: z.output<T> } }
> => validator("json", (value) => schema.parse(value)) as never;

const isPageLoad = (request: Request) =>
  request.method === "GET" &&
  (request.headers.get("accept") ?? "").includes("text/html");

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const httpError = (status: number, code: string, message: string) =>
  new HttpError(status, code, message);

export const isSameOrigin = (request: Request) => {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  // Compare against Host, not the URL the server sees: behind a proxy the
  // server's own URL is its internal address.
  const host = request.headers.get("host");
  try {
    return new URL(origin).host === (host ?? new URL(request.url).host);
  } catch {
    return false;
  }
};

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Cookies ride along on cross-site form posts, so writes must come from this origin. */
const sameOrigin = defineMiddleware(async (c, next) => {
  // A header token is not sent by the browser on its own, so it cannot be forged cross-site.
  if (
    !SAFE_METHODS.has(c.req.method) &&
    !bearerToken(c.req.raw) &&
    !isSameOrigin(c.req.raw)
  ) {
    throw httpError(
      403,
      "CROSS_ORIGIN",
      "Cross-origin requests are not allowed.",
    );
  }
  await next();
});

const securityHeaders = defineMiddleware(async (c, next) => {
  await next();
  // The Lax session cookie stops other sites, but an app on the same domain or
  // IP still counts as same-site. Without this it could frame a signed-in drive
  // and trick the user into clicks.
  c.header("x-frame-options", "SAMEORIGIN");
  // Other sites never learn the drive's address. Not no-referrer: browsers then
  // send "Origin: null" on form posts, and sameOrigin rejects sign-out.
  c.header("referrer-policy", "same-origin");
});

const appTooOld = (oldest: string) =>
  httpError(
    426,
    "APP_TOO_OLD",
    `This server needs Staaash for desktop ${oldest} or newer. Quit and reopen the app to update it.`,
  );

let oldestApp = MIN_CLIENT_VERSION;
/**
 * What /api/version answers. An app that is turned away asks there why, and
 * stops syncing without a word if that answer does not name a newer version.
 */
export const oldestSupportedApp = () => oldestApp;

/**
 * Turns away a desktop app that is too old for one thing the server has to
 * tell it. Other callers of the API get the answer.
 */
export const requireAppVersion = (c: Context<AppEnv>, oldest: string) => {
  const { deviceName, key } = c.var.session;
  if (
    deviceName &&
    !key &&
    !isSupportedClient(c.req.header(CLIENT_VERSION_HEADER), oldest)
  ) {
    oldestApp = oldest;
    throw appTooOld(oldest);
  }
};

// The page asks these while the drive is closed.
const OPEN_WHILE_CLOSED = /^\/api\/(?:health\/|restore(?:\/|$)|views\/entry$)/;

// These only build the page, which then says that the files are missing.
const SHARE_PAGE = /^\/s\/[^/]+(?:\/(?:f|files)\/[^/]+)?\/?$/;

/**
 * During a restore, every other answer would come from tables that are being
 * replaced. Without the files disk, uploads would go to the empty folder in its
 * place, and opening a file would mark it as lost.
 */
const closedDrive = defineMiddleware(async (c, next) => {
  if (!OPEN_WHILE_CLOSED.test(c.req.path)) {
    if (await isRestoring())
      throw httpError(
        503,
        "RESTORING",
        "A backup is being put back. The drive opens when it is done.",
      );
    if (!SHARE_PAGE.test(c.req.path) && (await areFilesMissing()))
      throw new FilesDiskMissingError();
  }
  await next();
});

/**
 * A signed-in, onboarded user. A browser opening a file link while signed out
 * goes to sign-in and comes back; API callers get 401.
 */
export const requireUser = defineMiddleware<AppEnv>(async (c, next) => {
  const session = await getRequestSession(sessionToken(c));
  // Only device tokens and keys travel in a header; a browser session token does not.
  const misused = session && bearerToken(c.req.raw) && !session.deviceName;
  if (!session || misused) {
    if (isPageLoad(c.req.raw)) {
      const url = new URL(c.req.url);
      const back = `${url.pathname}${url.search}`;
      return c.redirect(
        new URL(
          `/?next=${encodeURIComponent(back)}`,
          getBaseUrl(c.req.raw.headers),
        ).toString(),
        303,
      );
    }
    throw new AuthError("NOT_SIGNED_IN");
  }
  if (session.key) assertKeyAllowed(session.key, c.req);
  // An app checks the minimum only when it starts, so one left running
  // through a server update is turned away here. Apps before 2.2.0 send no
  // version at all.
  if (
    session.deviceName &&
    !session.key &&
    bearerToken(c.req.raw) &&
    !isSupportedClient(c.req.header(CLIENT_VERSION_HEADER))
  ) {
    throw appTooOld(MIN_CLIENT_VERSION);
  }
  c.set("session", session);
  await next();
});

/** Routes only a desktop device calls, with its device token. */
export const requireDevice = defineMiddleware<AppEnv>(async (c, next) => {
  const { deviceName, key } = c.var.session;
  if (!deviceName || key || !bearerToken(c.req.raw)) {
    throw httpError(
      403,
      "DEVICE_REQUIRED",
      "Only a signed-in device can do this.",
    );
  }
  await next();
});

export const requireAdmin = defineMiddleware<AppEnv>(async (c, next) => {
  if (
    c.var.session.deviceName ||
    !canAccessAdminSurface(c.var.session.user.role)
  ) {
    throw httpError(403, "ADMIN_REQUIRED", "Admin access required.");
  }
  await next();
});

/** The owner, signed in through the browser rather than a device. */
export const isOwnerSession = ({ user, deviceName }: Session) =>
  !deviceName && canAccessAdminSurface(user.role) && user.isOwner;

export const requireOwner = defineMiddleware<AppEnv>(async (c, next) => {
  if (!isOwnerSession(c.var.session)) {
    throw httpError(403, "OWNER_REQUIRED", "Owner access required.");
  }
  await next();
});

/**
 * Storage writes carry an Idempotency-Key so a retry replays instead of
 * repeating. The response names the journal mutation for support and retries.
 */
export const storageMutation = (journalKey = (key: string) => key) =>
  defineMiddleware<AppEnv>(async (c, next) => {
    const key = readStorageIdempotencyKey(c.req.raw);
    c.set("idempotencyKey", key);
    await next();
    c.res = await attachStorageMutationHeader(
      c.res,
      journalKey(key),
      c.var.session.user.id,
      c.error,
    );
  });

const RETRY_AFTER_CODES = new Set([
  "STORAGE_MUTATION_IN_PROGRESS",
  "STORAGE_ADMISSION_BUSY",
  "UPLOAD_ADMISSION_BUSY",
]);

const DISK_FULL_CODES = new Set<string | undefined>(["ENOSPC", "EDQUOT"]);

// One branch per error family the API answers.
// fallow-ignore-next-line complexity
const normalizeError = (error: unknown) => {
  if (error instanceof HTTPException) {
    return {
      status: error.status,
      code: error.status === 400 ? "INVALID_REQUEST" : "HTTP_ERROR",
      message: error.message,
    };
  }
  if (
    error instanceof Error &&
    typeof (error as { status?: unknown }).status === "number" &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    const { status, code } = error as Error & { status: number; code: string };
    return { status, code, message: error.message };
  }
  // Members only need to know saving is down; the chown fix shows in Admin.
  if ((error as NodeJS.ErrnoException | null)?.code === "EACCES") {
    return {
      status: 503,
      code: "STORAGE_NOT_WRITABLE",
      message:
        "Staaash can't save to its files folder. The owner can see the fix in Admin, Overview.",
    };
  }
  if (DISK_FULL_CODES.has((error as NodeJS.ErrnoException | null)?.code)) {
    return {
      status: 507,
      code: "UPLOAD_STORAGE_CAPACITY_EXCEEDED",
      message:
        "The server is out of disk space. The owner needs to free some before anything new can be saved.",
    };
  }
  if (error instanceof ZodError) {
    return {
      status: 400,
      code: "INVALID_REQUEST",
      message: error.issues[0]?.message ?? "Invalid request body.",
    };
  }
  return {
    status: 500,
    code: "INTERNAL_ERROR",
    message: "Unexpected server error.",
  };
};

const errorBody = (error: unknown) => {
  const { status, code, message } = normalizeError(error);
  const { mutationId, details } = (error ?? {}) as {
    mutationId?: unknown;
    details?: unknown;
  };
  return {
    status,
    body: { error: message, code, ...(details ? { details } : {}) },
    headers: {
      ...(RETRY_AFTER_CODES.has(code) ? { "Retry-After": "1" } : {}),
      ...(typeof mutationId === "string"
        ? { "X-Storage-Mutation-Id": mutationId }
        : {}),
    },
  };
};

export const jsonError = (error: unknown) => {
  const { status, body, headers } = errorBody(error);
  return Response.json(body, { status, headers });
};

// A key or device never opens Locked, so a Locked item reads to it as missing.
const LOCKED_CODES = new Set([
  "LOCKED",
  "LOCKED_NOT_ALLOWED",
  "LOCKED_ROOT_IMMUTABLE",
]);

const onError = (error: Error, c: Context<AppEnv>) => {
  const session = c.get("session") as Session | undefined;
  const code = (error as { code?: unknown }).code;
  const response =
    (session?.deviceName || session?.key) &&
    typeof code === "string" &&
    LOCKED_CODES.has(code)
      ? Response.json(
          { error: "Not found.", code: "NOT_FOUND" },
          { status: 404 },
        )
      : jsonError(error);
  if (response.status >= 500) console.error("[http]", error);
  return response;
};

/** A route group whose invalid input answers like every other error. */
export const router = () =>
  new OpenAPIHono<AppEnv>({
    defaultHook: (result) => {
      if (!result.success) throw result.error;
    },
  });

const ErrorSchema = z
  .object({
    error: z.string(),
    code: z.string().optional(),
    details: z.unknown().optional(),
  })
  .openapi("Error");

const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: ErrorSchema } },
});

/** The error statuses every signed-in route can answer with. */
export const errorResponses = {
  400: errorResponse("The request is invalid."),
  401: errorResponse("Not signed in."),
  403: errorResponse("Not allowed."),
  404: errorResponse("Not found or inaccessible."),
  409: errorResponse("Conflicts with the current state."),
  503: errorResponse("Busy or recovering. Retry after the Retry-After delay."),
} as const;

/** Routes that check a password and wait after too many wrong ones. */
export const waitResponse = {
  429: errorResponse(
    "Too many wrong tries. `details.retryAt` says when the next try may come.",
  ),
} as const;

type CookieSpec = { name: string; value: string } & Parameters<
  typeof setCookie
>[3];

export const applyCookie = (
  c: Context,
  { name, value, ...options }: CookieSpec,
) => setCookie(c, name, value, options);

/** The app shell every route group mounts into: one error format, one origin check. */
export const createApp = () => {
  const app = router();
  app.onError(onError);
  // Lets the journal tag changes with the device that asked for them.
  app.use(contextStorage());
  app.use(securityHeaders);
  app.notFound(() =>
    Response.json({ error: "Not found.", code: "NOT_FOUND" }, { status: 404 }),
  );
  app.use("/api/*", sameOrigin);
  app.use("/s/*", sameOrigin);
  app.use("/api/*", closedDrive);
  app.use("/s/*", closedDrive);
  app.use(MCP_PATH, closedDrive);
  return app;
};
