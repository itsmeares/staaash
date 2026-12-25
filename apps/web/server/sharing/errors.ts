import { ZodError } from "zod";

const shareErrors = {
  SHARE_ACCESS_DENIED: [
    403,
    "That shared item is not available from this location.",
  ],
  SHARE_CHANGED: [
    409,
    "This link was just changed. Reload the page and try again.",
  ],
  SHARE_DOWNLOAD_DISABLED: [
    403,
    "Downloads are disabled for this shared link.",
  ],
  SHARE_EXPIRED: [410, "That shared link has expired."],
  SHARE_INVALID: [404, "That shared link is not valid."],
  SHARE_NOT_FOUND: [404, "That shared link could not be found."],
  SHARE_PASSWORD_INVALID: [401, "That password isn't right."],
  SHARE_PASSWORD_REQUIRED: [401, "That shared link requires a password."],
  SHARE_SENDER_NAME_REQUIRED: [400, "Add your name to send files."],
  SHARE_STORAGE_UNAVAILABLE: [
    503,
    "That shared item is temporarily unavailable while storage recovery finishes.",
  ],
  SHARE_TARGET_UNAVAILABLE: [410, "That shared item is currently unavailable."],
} satisfies Record<string, [status: number, message: string]>;
export type ShareErrorCode = keyof typeof shareErrors;

export class ShareError extends Error {
  readonly code: ShareErrorCode;
  readonly status: number;

  constructor(code: ShareErrorCode, message = shareErrors[code][1]) {
    super(message);
    this.name = "ShareError";
    this.code = code;
    this.status = shareErrors[code][0];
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
