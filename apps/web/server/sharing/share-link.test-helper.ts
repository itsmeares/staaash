import type { StoredShareLink } from "./types";

/** A saved link to a file. */
export const makeShare = (
  overrides: Partial<StoredShareLink> = {},
): StoredShareLink => ({
  id: "share-1",
  createdByUserId: "user-1",
  targetType: "file",
  fileId: "file-1",
  folderId: null,
  tokenLookupKey: "lookup-key",
  tokenHash: "token-hash",
  passwordHash: "password-hash",
  downloadDisabled: false,
  access: "view",
  label: null,
  uploadTitle: null,
  uploadNote: null,
  senderName: "optional",
  uploadLimitBytes: null,
  receivedFiles: 0,
  receivedBytes: 0n,
  lastReceivedAt: null,
  expiresAt: new Date("2099-08-01T12:00:00.000Z"),
  revokedAt: null,
  createdAt: new Date("2026-07-01T12:00:00.000Z"),
  updatedAt: new Date("2026-07-01T12:00:00.000Z"),
  ...overrides,
});
