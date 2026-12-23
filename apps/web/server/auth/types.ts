import type { AccountDeleteStop } from "@staaash/db/account-deletion";

import type { UserRole } from "@/server/types";

export type UserPreferences = {
  theme: string;
  timeZone: string;
  showUpdateNotifications: boolean;
  showFolderPreviews: boolean;
  showPinsInSidebar: boolean;
  showLockedInSidebar: boolean;
  startPage: string;
  defaultView: string;
  clockFormat: string;
  onboardingCompletedAt: Date | null;
};

export type AuthUser = {
  id: string;
  email: string;
  storageId: string;
  displayName: string | null;
  avatarUrl: string | null;
  isOwner: boolean;
  isAdmin: boolean;
  role: UserRole;
  passwordChangeRequiredAt: Date | null;
  temporaryPasswordIssuedAt: Date | null;
  temporaryPasswordIssuedByUserId: string | null;
  storageLimitBytes: bigint | null;
  /** False for an account that only signs in through the OIDC provider. */
  hasPassword: boolean;
  oidcLinked: boolean;
  /** Signing in with the password also takes a code from an app. */
  twoStepOn: boolean;
  recoveryCodesLeft: number;
  /** Turned off by the owner: no sign-in, no session, no share link. */
  disabledAt: Date | null;
  /** The owner confirmed Delete; the worker is removing the account. */
  deletingAt: Date | null;
  /** Why the delete waits for the owner; null while it runs. */
  deleteStop: AccountDeleteStop | null;
  preferences: UserPreferences | null;
  createdAt: Date;
  updatedAt: Date;
};

export type StoredAuthUser = AuthUser & {
  passwordHash: string | null;
};

/** Who the OIDC provider says signed in. `issuer` + `subject` is the identity. */
export type OidcIdentity = {
  issuer: string;
  subject: string;
  email: string | null;
  name: string | null;
  groups: string[];
};

/** What an API key may do. */
export type SessionKey = {
  /** "ai" works only through MCP; "script" works on the API too. */
  use: "ai" | "script";
  readOnly: boolean;
  /** An AI key held to this folder; null reaches the whole drive. */
  folderId: string | null;
  /** No end date: valid while it is used at least once a year. */
  noEnd: boolean;
};

/** A session as the database keeps it. */
export type SessionRecord = {
  id: string;
  expiresAt: Date;
  userAgent: string | null;
  ipAddress: string | null;
  lastSeenAt: Date | null;
  /** Set for a desktop device signed in with a device token, and an API key's name. */
  deviceName: string | null;
  /** Set for an app window's browser session, opened by that device. */
  deviceSessionId: string | null;
  /** Set for an API key made in Settings. */
  key: SessionKey | null;
  /** Until when this browser may open Locked. */
  lockedUntil?: Date | null;
  /** Signed in through the OIDC provider, which does its own second step. */
  viaOidc: boolean;
  createdAt: Date;
  updatedAt: Date;
  user: AuthUser;
};

export type AuthSession = SessionRecord & {
  /** The owner wants two-step sign-in, and this account has not set it up. */
  twoStepDue: boolean;
};

export type StoredAuthSession = SessionRecord & {
  tokenHash: string;
  revokedAt: Date | null;
};

export type SessionMetadata = {
  userAgent?: string | null;
  ipAddress?: string | null;
  deviceName?: string | null;
  deviceSessionId?: string | null;
  viaOidc?: boolean;
};

export type SetupState = {
  isBootstrapped: boolean;
  instanceName: string | null;
};

export type BootstrapInput = {
  instanceName: string;
  email: string;
  displayName?: string;
  password: string;
};

export type SignInInput = {
  email: string;
  password: string;
  code?: string;
};

export type AdminCreateUserInput = {
  email: string;
  /** "oidc": no password; they connect through a one-time sign-in link. */
  signInWith?: "password" | "oidc";
  temporaryPassword?: string;
  confirmTemporaryPassword?: string;
  generateTemporaryPassword?: boolean;
  storageLimitBytes?: bigint | null;
  isAdmin?: boolean;
  requirePasswordChange?: boolean;
};

export type AdminUpdateUserInput = {
  email?: string;
  displayName?: string | null;
  storageLimitBytes?: bigint | null;
  isAdmin?: boolean;
};

export type TemporaryPasswordInput = {
  temporaryPassword?: string;
  confirmTemporaryPassword?: string;
  generateTemporaryPassword?: boolean;
  requirePasswordChange?: boolean;
};

export type TemporaryPasswordResult = {
  user: AuthUser;
  temporaryPassword: string;
};

export type CreatedUserResult = {
  user: AuthUser;
  temporaryPassword: string | null;
};
