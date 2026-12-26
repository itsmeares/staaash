import { hc, type ClientResponse } from "hono/client";
import type { SuccessStatusCode } from "hono/utils/http-status";

import type { AppType } from "@/server/http/app";

import { reachServer } from "./reach-server";

export const api = hc<AppType>("/");

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly body?: Record<string, unknown> | null,
  ) {
    super(message);
  }
}

/** The JSON a call answers with when it succeeds. */
type Success<R> =
  R extends ClientResponse<infer T, infer S, "json">
    ? S extends SuccessStatusCode
      ? T
      : never
    : never;

const STORAGE_BUSY = new Set([
  "STORAGE_MUTATION_IN_PROGRESS",
  "STORAGE_MUTATION_RECOVERING",
  "STORAGE_RECOVERY_REQUIRED",
]);

/** The item is in the middle of a storage change, or waits for recovery. */
export const isStorageBusy = (error: unknown) =>
  error instanceof ApiError && STORAGE_BUSY.has(error.code ?? "");

/** Fired when the server says Locked is closed, so the page asks for the PIN. */
export const LOCKED_CLOSED_EVENT = "staaash:locked-closed";

/** Fired when the server can't find its files, so the page says so. */
export const FILES_MISSING_EVENT = "staaash:files-missing";

const EVENTS: Record<string, string> = {
  LOCKED: LOCKED_CLOSED_EVENT,
  FILES_DISK_MISSING: FILES_MISSING_EVENT,
};

/** The body of a successful call; anything else throws an `ApiError`. */
export const read = async <R extends ClientResponse<unknown>>(
  call: Promise<R>,
): Promise<Success<R>> => {
  const response = await reachServer(call);
  const body = (await response.json().catch((error: Error) => {
    if (!response.ok || response.status === 204) return null;
    if (error.name === "AbortError") throw error;
    // Cut off on the way. An empty answer would look like a real one.
    throw new Error("The connection was lost. Try again.", { cause: error });
  })) as Record<string, unknown> | null;
  if (response.ok) return body as Success<R>;
  const event = typeof body?.code === "string" && EVENTS[body.code];
  // The desktop app reads replies here too, with no page to show them.
  if (event && typeof window !== "undefined")
    window.dispatchEvent(new Event(event));
  throw new ApiError(
    response.status,
    typeof body?.error === "string"
      ? body.error
      : `Request failed (${response.status}).`,
    typeof body?.code === "string" ? body.code : undefined,
    body,
  );
};
