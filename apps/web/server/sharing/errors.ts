import { ZodError } from "zod";

export type ShareErrorCode =
  | "SHARE_ACCESS_DENIED"
  | "SHARE_CHANGED"
  | "SHARE_DOWNLOAD_DISABLED"
  | "SHARE_EXPIRED"
  | "SHARE_INVALID"
  | "SHARE_NOT_FOUND"
  | "SHARE_PASSWORD_INVALID"
  | "SHARE_PASSWORD_REQUIRED"
  | "SHARE_SENDER_NAME_REQUIRED"
  | "SHARE_STORAGE_UNAVAILABLE"
  | "SHARE_TARGET_UNAVAILABLE";

const shareErrorMessages: Record<ShareErrorCode, string> = {
  SHARE_ACCESS_DENIED: "That shared item is not available from this location.",
  SHARE_CHANGED: "This link was just changed. Reload the page and try again.",
  SHARE_DOWNLOAD_DISABLED: "Downloads are disabled for this shared link.",
  SHARE_EXPIRED: "That shared link has expired.",
  SHARE_INVALID: "That shared link is not valid.",
  SHARE_NOT_FOUND: "That shared link could not be found.",
  SHARE_PASSWORD_INVALID: "That password isn't right.",
  SHARE_PASSWORD_REQUIRED: "That shared link requires a password.",
  SHARE_SENDER_NAME_REQUIRED: "Add your name to send files.",
  SHARE_STORAGE_UNAVAILABLE:
    "That shared item is temporarily unavailable while storage recovery finishes.",
  SHARE_TARGET_UNAVAILABLE: "That shared item is currently unavailable.",
};

const shareErrorStatuses: Record<ShareErrorCode, number> = {
  SHARE_ACCESS_DENIED: 403,
  SHARE_CHANGED: 409,
  SHARE_DOWNLOAD_DISABLED: 403,
  SHARE_EXPIRED: 410,
  SHARE_INVALID: 404,
  SHARE_NOT_FOUND: 404,
  SHARE_PASSWORD_INVALID: 401,
  SHARE_PASSWORD_REQUIRED: 401,
  SHARE_SENDER_NAME_REQUIRED: 400,
  SHARE_STORAGE_UNAVAILABLE: 503,
  SHARE_TARGET_UNAVAILABLE: 410,
};

export class ShareError extends Error {
  readonly code: ShareErrorCode;
  readonly status: number;

  constructor(code: ShareErrorCode, message = shareErrorMessages[code]) {
    super(message);
    this.name = "ShareError";
    this.code = code;
    this.status = shareErrorStatuses[code];
  }
}

export const isShareError = (error: unknown): error is ShareError =>
  error instanceof ShareError;

/** The server failed, which says nothing about the link itself. */
export const isServerFault = (error: unknown) => {
  if (error instanceof ZodError) return false;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status !== "number" || status >= 500;
};
