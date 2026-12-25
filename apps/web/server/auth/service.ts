import { randomInt } from "node:crypto";

import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { z } from "zod";

import { env, type OidcEnv } from "@/lib/env";
import { canAccessAdminSurface } from "@/server/access";
import {
  authCrypto,
  getAuthSecret,
  type AuthCrypto,
} from "@/server/auth/crypto";
import { AuthError } from "@/server/auth/errors";
import type { KnownBrowser } from "@/server/auth/known-browser";
import {
  addPasskey,
  checkPasskey,
  deletePasskey,
  passkeyExists,
  startPasskey,
  type PasskeyHost,
} from "@/server/auth/passkeys";
import {
  checkSignInCode,
  confirmTwoStep,
  renewRecoveryCodes,
  startTwoStep,
  turnOffTwoStep,
} from "@/server/auth/two-step";
import {
  claimTry,
  clearSignInTries,
  clearTries,
  signInTryKey,
} from "@/server/auth/wrong-tries";
import {
  adminCreateUserInputSchema,
  adminUpdateUserInputSchema,
  bootstrapInputSchema,
  requiredPasswordChangeInputSchema,
  signInInputSchema,
  temporaryPasswordInputSchema,
} from "@/server/auth/schema";
import type {
  AdminCreateUserInput,
  AdminUpdateUserInput,
  AuthSession,
  SessionRecord,
  AuthUser,
  BootstrapInput,
  CreatedUserResult,
  OidcIdentity,
  SessionMetadata,
  SetupState,
  SignInInput,
  TemporaryPasswordInput,
  TemporaryPasswordResult,
} from "@/server/auth/types";
import { getSystemSettings } from "@/server/settings";
import {
  ensureUserCommittedStorageDirectories,
  getUserFilesRootStorageKey,
  getUserTrashRootStorageKey,
  getStorageRoot,
} from "@/server/storage";
import { getDb } from "@staaash/db/client";
import {
  assertStorageProtocolReady,
  runDurableStorageMutation,
} from "@/server/durable-storage-mutation";
import {
  assertStorageFilesystemSupported,
  EMPTY_TREE_MANIFEST_DIGEST,
} from "@staaash/db/storage-mutation-executor";

import { KEY_IDLE_DAYS } from "./keys";
import { runOrAwaitProvisioning } from "./provision-wait";
import type { AuthRepository, CreateUserParams } from "./repository";

type AuthResult = {
  session: AuthSession;
  sessionToken: string;
  user: AuthUser;
};

type CreateAuthServiceOptions = {
  repo?: AuthRepository;
  crypto?: AuthCrypto;
  now?: () => Date;
  sessionMaxAgeDays?: number;
  oidc?: OidcEnv | null;
};

const TEMP_PASSWORD_SYMBOLS = "!@#$%?*-_";
const TEMP_PASSWORD_ALPHABET =
  "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789" +
  TEMP_PASSWORD_SYMBOLS;

/** How often "last seen" is saved: a page of thumbnails is one write, not one each. */
const SEEN_EVERY_MS = 60_000;

const addDays = (date: Date, days: number) =>
  new Date(date.getTime() + days * 24 * 60 * 60 * 1000);

const generateTokenFromAlphabet = (length: number, alphabet: string) => {
  let value = "";

  for (let i = 0; i < length; i += 1) {
    value += alphabet[randomInt(alphabet.length)]!;
  }

  return value;
};

const shuffle = (value: string) => {
  const chars = [...value];

  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }

  return chars.join("");
};

const getEmailStorageBase = (email: string) => {
  const localPart = email.split("@")[0] ?? "";
  const sanitized = localPart
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");

  return sanitized.length > 0 ? sanitized : "user";
};

const generateStorageId = (email: string, attempt = 0) => {
  const base = getEmailStorageBase(email);
  return attempt === 0
    ? base
    : `${base}-${generateTokenFromAlphabet(6, "abcdefghijklmnopqrstuvwxyz0123456789")}`;
};

const generateTemporaryPassword = () =>
  shuffle(
    [
      generateTokenFromAlphabet(1, "abcdefghijkmnopqrstuvwxyz"),
      generateTokenFromAlphabet(1, "ABCDEFGHJKLMNPQRSTUVWXYZ"),
      generateTokenFromAlphabet(1, "23456789"),
      generateTokenFromAlphabet(1, TEMP_PASSWORD_SYMBOLS),
      generateTokenFromAlphabet(8, TEMP_PASSWORD_ALPHABET),
    ].join(""),
  );

// Each branch is one way an admin can supply a temporary password.
// fallow-ignore-next-line complexity
const normalizeTemporaryPasswordInput = (
  input: TemporaryPasswordInput,
): { password: string; requirePasswordChange: boolean } => {
  const parsed = temporaryPasswordInputSchema.parse(input);
  const password = parsed.generateTemporaryPassword
    ? generateTemporaryPassword()
    : (parsed.temporaryPassword ?? "");

  if (password.length < 12 || password.length > 128) {
    throw new AuthError(
      "PASSWORD_INVALID",
      "Temporary password must be 12-128 characters.",
    );
  }

  if (
    !parsed.generateTemporaryPassword &&
    password !== parsed.confirmTemporaryPassword
  ) {
    throw new AuthError("PASSWORD_CONFIRMATION_MISMATCH");
  }

  return {
    password,
    requirePasswordChange: parsed.requirePasswordChange ?? true,
  };
};

const PASSWORD_FRESH_MS = 10 * 60_000;

// Exported for its unit tests.
// fallow-ignore-next-line unused-export
export const createAuthService = ({
  repo,
  crypto = authCrypto,
  now = () => new Date(),
  sessionMaxAgeDays,
  oidc = env.oidc,
}: CreateAuthServiceOptions = {}) => {
  const passwordLogin = oidc?.passwordLogin ?? true;

  const requirePasswordLogin = () => {
    if (!passwordLogin) throw new AuthError("PASSWORD_LOGIN_DISABLED");
  };

  // With passwords off, a leftover temporary password signs no one in, so
  // nobody owes a change to it.
  const sessionUser = (user: AuthUser): AuthUser =>
    passwordLogin ? user : { ...user, passwordChangeRequiredAt: null };

  const requireAnotherSignIn = (user: AuthUser) => {
    if (!user.hasPassword || !passwordLogin) {
      throw new AuthError("OIDC_LAST_SIGN_IN");
    }
  };

  const requireOidc = () => {
    if (!oidc) throw new AuthError("OIDC_DISABLED");
    return oidc;
  };

  const resolveRepo = async (): Promise<AuthRepository> =>
    repo ?? (await import("./repository")).authRepository;

  const resolveSettings = async () => {
    const s = await getSystemSettings();
    return {
      sessionMaxAgeDays: sessionMaxAgeDays ?? s.sessionMaxAgeDays,
    };
  };

  // A device stays signed in while it keeps syncing, and a key with no end
  // date while it is used. A browser or a dated key keeps its end.
  const extendOnUse = async (session: SessionRecord, seenAt: Date) => {
    if (session.key) {
      return session.key.noEnd ? addDays(seenAt, KEY_IDLE_DAYS) : undefined;
    }
    return session.deviceName
      ? addDays(seenAt, (await resolveSettings()).sessionMaxAgeDays)
      : undefined;
  };

  /**
   * The owner's "everyone" switch counts for a browser where someone signed in
   * with a password. A desktop app or a key was let in from such a browser, and
   * keeps working meanwhile.
   */
  const owesTwoStep = async (session: SessionRecord) =>
    passwordLogin &&
    session.user.hasPassword &&
    !session.user.twoStepOn &&
    !session.viaOidc &&
    !session.deviceName &&
    !session.deviceSessionId &&
    (await getSystemSettings()).requireTwoStep;

  /** Two-step sign-in and passkeys are for a browser of someone with a password. */
  const requirePasswordUser = (session: AuthSession) => {
    if (session.deviceName || session.key) throw new AuthError("ACCESS_DENIED");
    if (!passwordLogin || !session.user.hasPassword) {
      throw new AuthError("NO_PASSWORD");
    }
  };

  /** Someone who signed in here a moment ago is not asked for the password again. */
  const justSignedIn = (session: AuthSession) =>
    !session.viaOidc &&
    !session.deviceSessionId &&
    now().getTime() - session.createdAt.getTime() < PASSWORD_FRESH_MS;

  /** A counted password check for something only its owner may do. */
  const confirmPassword = async (
    userId: string,
    password: string,
    knownBrowser: KnownBrowser | null | undefined,
  ) => {
    const activeRepo = await resolveRepo();
    const user = await activeRepo.findUserById(userId);
    const stored = user ? await activeRepo.findUserByEmail(user.email) : null;
    if (!stored?.passwordHash) throw new AuthError("CURRENT_PASSWORD_WRONG");
    // Counted like sign-in. New sessions come without the password, from a
    // desktop app or the provider, so a count per session would let one
    // guess on without end.
    const tryKey = signInTryKey(userId, knownBrowser);
    await claimTry(tryKey, now());
    if (!(await crypto.verifyPassword(password, stored.passwordHash))) {
      throw new AuthError("CURRENT_PASSWORD_WRONG");
    }
    await clearTries(tryKey);
  };

  /** For what can change how an account is opened: the password, unless it is fresh. */
  const confirmUser = async (
    session: AuthSession,
    password: string | undefined,
    knownBrowser: KnownBrowser | null,
  ) => {
    requirePasswordUser(session);
    if (password) {
      await confirmPassword(session.user.id, password, knownBrowser);
    } else if (!justSignedIn(session)) {
      throw new AuthError("PASSWORD_NEEDED");
    }
  };

  const readInstanceName = async () =>
    (await (await resolveRepo()).getSetupState()).instanceName?.trim() ||
    "Staaash";

  const provisionUserStorage = async (user: AuthUser) => {
    if (repo) {
      await ensureUserCommittedStorageDirectories(user.storageId);
      return;
    }
    const filesRoot = await getDb()
      .selectFrom("Folder")
      .select(["id", "storageRevision"])
      .where("ownerUserId", "=", user.id)
      .where("isFilesRoot", "=", true)
      .executeTakeFirstOrThrow();
    const idempotencyKey = `user-storage-provision:${user.id}`;
    await runOrAwaitProvisioning(idempotencyKey, () =>
      runDurableStorageMutation({
        kind: "folder_create",
        ownerUserId: user.id,
        idempotencyKey,
        requestHashPayload: {
          kind: "user_storage_provision",
          userId: user.id,
          storageId: user.storageId,
        },
        metadataOperations: [],
        steps: [
          {
            action: "mkdir",
            targetKey: getUserFilesRootStorageKey(user.storageId),
            expectedNodeType: "directory",
            treeManifestDigest: EMPTY_TREE_MANIFEST_DIGEST,
          },
          {
            action: "mkdir",
            targetKey: getUserTrashRootStorageKey(user.storageId),
            expectedNodeType: "directory",
            treeManifestDigest: EMPTY_TREE_MANIFEST_DIGEST,
          },
        ],
        entities: [
          {
            entityType: "folder",
            entityId: filesRoot.id,
            preRevision: filesRoot.storageRevision,
            postRevision: filesRoot.storageRevision,
            beforeJson: null,
            afterJson: null,
          },
        ],
        resultJson: { filesRootId: filesRoot.id },
      }),
    );
  };

  const assertUserStorageProvisioningReady = async () => {
    if (repo) return;
    const instance = await getDb()
      .selectFrom("Instance")
      .select("storageProtocolVersion")
      .where("id", "=", "singleton")
      .executeTakeFirst();
    if (instance) {
      await assertStorageProtocolReady();
    }
    await assertStorageFilesystemSupported(getStorageRoot());
  };

  const requireAdmin = async (actorUserId: string) => {
    const activeRepo = await resolveRepo();
    const actor = await activeRepo.findUserById(actorUserId);

    if (!actor || !canAccessAdminSurface(actor.role)) {
      throw new AuthError("ACCESS_DENIED");
    }

    return actor;
  };

  /** An admin looking up someone; missing people are an error. */
  const requireUser = async (actorUserId: string, targetUserId: string) => {
    await requireAdmin(actorUserId);
    const user = await (await resolveRepo()).findUserById(targetUserId);
    if (!user) throw new AuthError("USER_NOT_FOUND");
    return user;
  };

  const requireOwner = async (actorUserId: string) => {
    const actor = await requireAdmin(actorUserId);

    if (!actor.isOwner) {
      throw new AuthError("ACCESS_DENIED", "Owner access required.");
    }

    return actor;
  };

  /** Someone the owner may turn off or delete: anyone but the owner. */
  const requireRemovableUser = async (
    actorUserId: string,
    targetUserId: string,
  ) => {
    await requireOwner(actorUserId);
    const user = await requireUser(actorUserId, targetUserId);
    if (user.isOwner) throw new AuthError("USER_IS_OWNER");
    return user;
  };

  const createSessionForUser = async (
    user: AuthUser,
    metadata?: SessionMetadata,
  ): Promise<AuthResult> => {
    // Every way in ends here: password, provider, device code, setup.
    if (user.disabledAt) throw new AuthError("ACCOUNT_DISABLED");
    const issuedAt = now();
    await getAuthSecret();
    const tokenPair = crypto.issueOpaqueToken();
    const activeRepo = await resolveRepo();
    const { sessionMaxAgeDays: maxDays } = await resolveSettings();
    const session = await activeRepo.createSession({
      userId: user.id,
      tokenHash: tokenPair.tokenHash,
      expiresAt: addDays(issuedAt, maxDays),
      metadata,
      now: issuedAt,
    });

    return {
      session: {
        ...session,
        twoStepDue: await owesTwoStep(session),
        user: sessionUser(session.user),
      },
      sessionToken: tokenPair.token,
      user: sessionUser(session.user),
    };
  };

  // Retries on storage id collisions; each branch is one outcome.
  // fallow-ignore-next-line complexity
  const createUserWithStorageId = async (
    params: Omit<CreateUserParams, "storageId">,
  ) => {
    const activeRepo = await resolveRepo();
    let lastError: unknown = null;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await activeRepo.createUser({
          ...params,
          storageId: generateStorageId(params.email, attempt),
        });
      } catch (error) {
        if (
          error instanceof AuthError &&
          error.code === "STORAGE_ID_COLLISION"
        ) {
          lastError = error;
          continue;
        }

        throw error;
      }
    }

    throw lastError ?? new AuthError("STORAGE_ID_COLLISION");
  };

  /** A first sign-in with no account yet, when OIDC_AUTO_REGISTER allows it. */
  const registerFromOidc = async (config: OidcEnv, identity: OidcIdentity) => {
    const activeRepo = await resolveRepo();
    const email = z
      .string()
      .trim()
      .toLowerCase()
      .email()
      .safeParse(identity.email ?? "");
    if (email.success && (await activeRepo.findUserByEmail(email.data))) {
      throw new AuthError("OIDC_CONNECT_FIRST");
    }
    if (!config.autoRegister) throw new AuthError("OIDC_NOT_INVITED");
    if (!email.success) throw new AuthError("OIDC_EMAIL_REQUIRED");

    await assertUserStorageProvisioningReady();
    const user = await createUserWithStorageId({
      email: email.data,
      displayName: identity.name?.trim().slice(0, 80) || null,
      passwordHash: null,
      isAdmin: false,
      storageLimitBytes: config.defaultStorageLimitBytes,
      passwordChangeRequiredAt: null,
      temporaryPasswordIssuedAt: null,
      temporaryPasswordIssuedByUserId: null,
      oidc: identity,
    });
    await provisionUserStorage(user);
    return user;
  };

  return {
    async getSetupState(): Promise<SetupState> {
      return (await resolveRepo()).getSetupState();
    },

    async bootstrap(
      input: BootstrapInput,
      metadata?: SessionMetadata,
    ): Promise<AuthResult> {
      const parsed = bootstrapInputSchema.parse(input);
      const activeRepo = await resolveRepo();
      const setupState = await activeRepo.getSetupState();

      // Comes first, so only a new owner sees the storage error and its command.
      if (setupState.isBootstrapped) {
        throw new AuthError("SETUP_ALREADY_COMPLETED");
      }
      await assertUserStorageProvisioningReady();

      const createdAt = now();
      const passwordHash = await crypto.hashPassword(parsed.password);
      const authSecret = await getAuthSecret();
      const user = await activeRepo.createBootstrap({
        instanceName: parsed.instanceName,
        email: parsed.email,
        storageId: generateStorageId(parsed.email),
        displayName: parsed.displayName,
        passwordHash,
        authSecret,
        createdAt,
      });

      await provisionUserStorage(user);
      return createSessionForUser(user, metadata);
    },

    /** A session for a user who already proved who they are, such as a device. */
    async createSession(userId: string, metadata: SessionMetadata) {
      const user = await (await resolveRepo()).findUserById(userId);
      if (!user) throw new AuthError("NOT_SIGNED_IN");
      return createSessionForUser(user, metadata);
    },

    async signIn(
      input: SignInInput,
      metadata?: SessionMetadata,
      knownBrowser?: KnownBrowser | null,
    ): Promise<AuthResult> {
      requirePasswordLogin();
      const parsed = signInInputSchema.parse(input);
      const activeRepo = await resolveRepo();
      const setupState = await activeRepo.getSetupState();

      if (!setupState.isBootstrapped) {
        throw new AuthError("SETUP_REQUIRED");
      }

      const user = await activeRepo.findUserByEmail(parsed.email);

      if (!user?.passwordHash) {
        throw new AuthError("INVALID_CREDENTIALS");
      }
      const tryKey = signInTryKey(user.id, knownBrowser);
      await claimTry(tryKey, now());
      if (!(await crypto.verifyPassword(parsed.password, user.passwordHash))) {
        throw new AuthError("INVALID_CREDENTIALS");
      }
      await clearTries(tryKey);
      if (user.twoStepOn) {
        await checkSignInCode(user.id, parsed.code, knownBrowser, now());
      }

      const result = await createSessionForUser(user, metadata);
      // Turned on since the account was read, so nobody asked for the code.
      if (result.user.twoStepOn && !user.twoStepOn) {
        await activeRepo.revokeSessionById(result.session.id, now());
        throw new AuthError("CODE_REQUIRED");
      }
      return result;
    },

    // Expired, revoked, and device sessions each need their own handling.
    // fallow-ignore-next-line complexity
    async getSession(rawToken: string | null | undefined) {
      if (!rawToken) {
        return null;
      }

      await getAuthSecret();
      const tokenHash = crypto.hashOpaqueToken(rawToken);
      const activeRepo = await resolveRepo();
      const session = await activeRepo.findSessionByTokenHash(tokenHash);

      if (!session) {
        return null;
      }

      const seenAt = now();

      if (
        session.revokedAt ||
        session.expiresAt <= seenAt ||
        session.user.disabledAt
      ) {
        if (!session.revokedAt) {
          await activeRepo.revokeSessionById(session.id, seenAt);
        }

        return null;
      }

      let { expiresAt, lastSeenAt } = session;
      // A time in the future is from a clock that was wrong, so it is replaced.
      if (
        !lastSeenAt ||
        lastSeenAt > seenAt ||
        seenAt.getTime() - lastSeenAt.getTime() >= SEEN_EVERY_MS
      ) {
        const extendedTo = await extendOnUse(session, seenAt);
        await activeRepo.touchSessionLastSeen(
          session.id,
          lastSeenAt,
          seenAt,
          extendedTo,
        );
        lastSeenAt = seenAt;
        expiresAt = extendedTo ?? expiresAt;
      }

      return {
        id: session.id,
        expiresAt,
        userAgent: session.userAgent,
        ipAddress: session.ipAddress,
        lastSeenAt,
        deviceName: session.deviceName,
        deviceSessionId: session.deviceSessionId,
        key: session.key,
        lockedUntil: session.lockedUntil ?? null,
        viaOidc: session.viaOidc,
        twoStepDue: await owesTwoStep(session),
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        user: sessionUser(session.user),
      };
    },

    async revokeSession(rawToken: string | null | undefined) {
      if (!rawToken) {
        return;
      }

      const tokenHash = crypto.hashOpaqueToken(rawToken);
      const activeRepo = await resolveRepo();
      const session = await activeRepo.findSessionByTokenHash(tokenHash);

      if (session && !session.revokedAt) {
        await activeRepo.revokeSessionById(session.id, now());
      }
    },

    async listUsers(actorUserId: string) {
      await requireAdmin(actorUserId);
      return (await resolveRepo()).listUsers();
    },

    getUser: requireUser,

    async listUserSessions(actorUserId: string, targetUserId: string) {
      await requireUser(actorUserId, targetUserId);
      return (await resolveRepo()).listUserSessions(targetUserId);
    },

    async createUser(
      actorUserId: string,
      input: AdminCreateUserInput,
    ): Promise<CreatedUserResult> {
      await requireOwner(actorUserId);
      await assertUserStorageProvisioningReady();
      const parsed = adminCreateUserInputSchema.parse(input);
      // With passwords off, everyone joins through the provider.
      const viaOidc = parsed.signInWith === "oidc" || !passwordLogin;
      if (viaOidc) requireOidc();

      if (await (await resolveRepo()).findUserByEmail(parsed.email)) {
        throw new AuthError("USER_ALREADY_EXISTS");
      }

      const base = {
        email: parsed.email,
        isAdmin: parsed.isAdmin ?? false,
        storageLimitBytes: parsed.storageLimitBytes,
      };
      if (viaOidc) {
        const user = await createUserWithStorageId({
          ...base,
          passwordHash: null,
          passwordChangeRequiredAt: null,
          temporaryPasswordIssuedAt: null,
          temporaryPasswordIssuedByUserId: null,
        });
        await provisionUserStorage(user);
        return { user, temporaryPassword: null };
      }

      const { password, requirePasswordChange } =
        normalizeTemporaryPasswordInput(parsed);
      const issuedAt = now();
      const user = await createUserWithStorageId({
        ...base,
        passwordHash: await crypto.hashPassword(password),
        temporaryPasswordIssuedAt: issuedAt,
        temporaryPasswordIssuedByUserId: actorUserId,
        passwordChangeRequiredAt: requirePasswordChange ? issuedAt : null,
      });

      await provisionUserStorage(user);

      return {
        user,
        temporaryPassword: password,
      };
    },

    async updateUser(
      actorUserId: string,
      targetUserId: string,
      input: AdminUpdateUserInput,
    ) {
      await requireOwner(actorUserId);
      const activeRepo = await resolveRepo();
      const existing = await activeRepo.findUserById(targetUserId);

      if (!existing) {
        throw new AuthError("USER_NOT_FOUND");
      }

      const parsed = adminUpdateUserInputSchema.parse(input);
      const user = await activeRepo.updateUser({
        userId: targetUserId,
        email: parsed.email,
        displayName: parsed.displayName,
        storageLimitBytes: parsed.storageLimitBytes,
        isAdmin: existing.isOwner ? true : parsed.isAdmin,
      });

      if (!user) {
        throw new AuthError("USER_NOT_FOUND");
      }

      return user;
    },

    async resetTemporaryPassword(
      actorUserId: string,
      targetUserId: string,
      input: TemporaryPasswordInput & { deletePasskeys?: boolean },
    ): Promise<TemporaryPasswordResult> {
      await requireOwner(actorUserId);
      requirePasswordLogin();
      const activeRepo = await resolveRepo();
      const existing = await activeRepo.findUserById(targetUserId);

      if (!existing) {
        throw new AuthError("USER_NOT_FOUND");
      }

      const { password, requirePasswordChange } =
        normalizeTemporaryPasswordInput(input);
      const passwordHash = await crypto.hashPassword(password);
      const user = await activeRepo.setTemporaryPassword({
        userId: targetUserId,
        issuedByUserId: actorUserId,
        passwordHash,
        requirePasswordChange,
        deletePasskeys: input.deletePasskeys ?? false,
        now: now(),
      });
      await clearSignInTries(targetUserId);

      return {
        user,
        temporaryPassword: password,
      };
    },

    async changeRequiredPassword(
      userId: string,
      currentSessionId: string,
      input: { password: string; confirmPassword: string },
    ) {
      requirePasswordLogin();
      const parsed = requiredPasswordChangeInputSchema.parse(input);

      if (parsed.password !== parsed.confirmPassword) {
        throw new AuthError("PASSWORD_CONFIRMATION_MISMATCH");
      }

      const activeRepo = await resolveRepo();
      const user = await activeRepo.findUserById(userId);

      if (!user) {
        throw new AuthError("USER_NOT_FOUND");
      }

      if (!user.passwordChangeRequiredAt) {
        return user;
      }

      const passwordHash = await crypto.hashPassword(parsed.password);
      const updated = await activeRepo.changeRequiredPassword({
        userId,
        currentSessionId,
        passwordHash,
        now: now(),
      });

      if (!updated) {
        throw new AuthError("USER_NOT_FOUND");
      }

      return updated;
    },

    async revokeUserSession(
      actorUserId: string,
      targetUserId: string,
      sessionId: string,
      currentSessionId: string,
    ) {
      await requireOwner(actorUserId);

      if (sessionId === currentSessionId) {
        throw new AuthError("CURRENT_SESSION_REVOKE_BLOCKED");
      }

      const activeRepo = await resolveRepo();
      const user = await activeRepo.findUserById(targetUserId);

      if (!user) {
        throw new AuthError("USER_NOT_FOUND");
      }

      // Only a session of the selected user, never someone else's.
      const sessions = await activeRepo.listUserSessions(targetUserId);
      if (sessions.some((session) => session.id === sessionId)) {
        await activeRepo.revokeSessionById(sessionId, now());
      }
    },

    async revokeAllUserSessions(
      actorUserId: string,
      targetUserId: string,
      currentSessionId: string,
    ) {
      await requireOwner(actorUserId);
      const activeRepo = await resolveRepo();
      const sessions = await activeRepo.listUserSessions(targetUserId);

      if (sessions.some((session) => session.id === currentSessionId)) {
        throw new AuthError("CURRENT_SESSION_REVOKE_BLOCKED");
      }

      await activeRepo.revokeUserSessions(targetUserId, now());
    },

    async savePreferences(
      userId: string,
      prefs: {
        theme?: string;
        timeZone?: string;
        showUpdateNotifications?: boolean;
        showFolderPreviews?: boolean;
        showPinsInSidebar?: boolean;
        showLockedInSidebar?: boolean;
        startPage?: string;
        defaultView?: string;
        clockFormat?: string;
        displayName?: string | null;
        avatarUrl?: string | null;
      },
    ) {
      return (await resolveRepo()).savePreferences({
        userId,
        ...prefs,
        onboardingCompletedAt: new Date(),
      });
    },

    /**
     * A voluntary password change from Settings. The current password must
     * match; every other signed-in device is signed out, as after a reset.
     */
    async changeOwnPassword(
      userId: string,
      currentSessionId: string,
      input: {
        currentPassword: string;
        password: string;
        confirmPassword: string;
      },
      knownBrowser?: KnownBrowser | null,
    ) {
      requirePasswordLogin();
      await confirmPassword(userId, input.currentPassword, knownBrowser);
      const parsed = requiredPasswordChangeInputSchema.parse(input);
      if (parsed.password !== parsed.confirmPassword) {
        throw new AuthError("PASSWORD_CONFIRMATION_MISMATCH");
      }
      await (
        await resolveRepo()
      ).changeRequiredPassword({
        userId,
        currentSessionId,
        passwordHash: await crypto.hashPassword(parsed.password),
        now: now(),
      });
    },

    /** A QR code for an authenticator app. Nothing changes until it is confirmed. */
    async startTwoStep(
      session: AuthSession,
      password: string | undefined,
      knownBrowser: KnownBrowser | null,
    ) {
      await confirmUser(session, password, knownBrowser);
      return startTwoStep(session.user, await readInstanceName(), now());
    },

    async confirmTwoStep(session: AuthSession, setup: string, code: string) {
      requirePasswordUser(session);
      return confirmTwoStep(session.user.id, setup, code, now());
    },

    async renewRecoveryCodes(
      session: AuthSession,
      password: string,
      knownBrowser: KnownBrowser | null,
    ) {
      requirePasswordUser(session);
      await confirmPassword(session.user.id, password, knownBrowser);
      return renewRecoveryCodes(session.user.id);
    },

    async turnOffOwnTwoStep(
      session: AuthSession,
      password: string,
      knownBrowser: KnownBrowser | null,
    ) {
      requirePasswordUser(session);
      if ((await getSystemSettings()).requireTwoStep) {
        throw new AuthError("TWO_STEP_REQUIRED");
      }
      await confirmPassword(session.user.id, password, knownBrowser);
      await turnOffTwoStep(session.user.id);
    },

    async startPasskey(
      session: AuthSession,
      password: string | undefined,
      knownBrowser: KnownBrowser | null,
      host: PasskeyHost,
    ) {
      await confirmUser(session, password, knownBrowser);
      return startPasskey(session.user, await readInstanceName(), host, now());
    },

    async addPasskey(
      session: AuthSession,
      response: RegistrationResponseJSON,
      host: PasskeyHost,
      name: string,
    ) {
      requirePasswordUser(session);
      await addPasskey(session, response, host, name, now());
    },

    async deletePasskey(session: AuthSession, passkeyId: string) {
      requirePasswordUser(session);
      await deletePasskey(session.user.id, passkeyId);
    },

    /** In place of the password and the code. */
    async signInWithPasskey(
      response: AuthenticationResponseJSON,
      host: PasskeyHost,
      metadata?: SessionMetadata,
    ): Promise<AuthResult> {
      requirePasswordLogin();
      const activeRepo = await resolveRepo();
      const passkey = await checkPasskey(response, host, now());
      const user = await activeRepo.findUserById(passkey.userId);
      if (!user) throw new AuthError("PASSKEY_WRONG");
      const result = await createSessionForUser(user, metadata);
      // Deleted meanwhile, by its person or by a reset of the password.
      if (!(await passkeyExists(passkey.id))) {
        await activeRepo.revokeSessionById(result.session.id, now());
        throw new AuthError("PASSKEY_WRONG");
      }
      return result;
    },

    /** For someone who lost both their phone and their recovery codes. */
    async turnOffUserTwoStep(actorUserId: string, targetUserId: string) {
      await requireOwner(actorUserId);
      // Your own goes through Settings, which asks for the password.
      if (actorUserId === targetUserId) throw new AuthError("ACCESS_DENIED");
      const user = await requireUser(actorUserId, targetUserId);
      await turnOffTwoStep(user.id);
      await clearSignInTries(user.id);
    },

    /**
     * Someone came back from the OIDC provider. Matched by issuer and subject,
     * never by email: an invite link, an existing link, or a new account when
     * OIDC_AUTO_REGISTER is on. Everyone else is turned away.
     */
    async signInWithOidc(
      identity: OidcIdentity,
      invitedUserId: string | null,
      metadata?: SessionMetadata,
    ): Promise<AuthResult> {
      const config = requireOidc();
      const activeRepo = await resolveRepo();
      if (!(await activeRepo.getSetupState()).isBootstrapped) {
        throw new AuthError("SETUP_REQUIRED");
      }

      let user = await activeRepo.findUserByOidc(identity);
      if (invitedUserId && user?.id !== invitedUserId) {
        if (user) throw new AuthError("OIDC_ALREADY_LINKED");
        const invited = await activeRepo.findUserById(invitedUserId);
        if (!invited || invited.oidcLinked) {
          throw new AuthError("OIDC_INVITE_INVALID");
        }
        user = await activeRepo.setOidcLink(invited.id, identity);
      }
      user ??= await registerFromOidc(config, identity);

      // The group decides on every sign-in, so removing someone from it works.
      const isAdmin = config.adminGroup
        ? identity.groups.includes(config.adminGroup)
        : user.isAdmin;
      if (!user.isOwner && isAdmin !== user.isAdmin) {
        user =
          (await activeRepo.updateUser({ userId: user.id, isAdmin })) ?? user;
      }

      return createSessionForUser(user, { ...metadata, viaOidc: true });
    },

    /** Links the signed-in account to the identity it just proved. */
    async connectOidc(userId: string, identity: OidcIdentity) {
      requireOidc();
      return (await resolveRepo()).setOidcLink(userId, identity);
    },

    /** Only while a password still lets you back in. */
    async disconnectOwnOidc(userId: string) {
      const activeRepo = await resolveRepo();
      const user = await activeRepo.findUserById(userId);
      if (!user) throw new AuthError("USER_NOT_FOUND");
      requireAnotherSignIn(user);
      return activeRepo.setOidcLink(userId, null);
    },

    /** The owner can unlink anyone; a new invite link connects them again. */
    async disconnectUserOidc(actorUserId: string, targetUserId: string) {
      await requireOwner(actorUserId);
      const user = await requireUser(actorUserId, targetUserId);
      if (actorUserId === targetUserId) requireAnotherSignIn(user);
      return (await resolveRepo()).setOidcLink(targetUserId, null);
    },

    /** An invite link is only for an account that is not linked yet. */
    async requireOidcInvitable(actorUserId: string, targetUserId: string) {
      requireOidc();
      await requireOwner(actorUserId);
      const user = await requireUser(actorUserId, targetUserId);
      if (user.oidcLinked) throw new AuthError("OIDC_ALREADY_LINKED");
      if (user.disabledAt) throw new AuthError("ACCOUNT_DISABLED");
      return user;
    },

    /** Locks someone out at once; their files stay until a delete. */
    async turnOffUser(actorUserId: string, targetUserId: string) {
      const user = await requireRemovableUser(actorUserId, targetUserId);
      if (user.disabledAt) return;
      await (await resolveRepo()).turnOffUser(targetUserId, now());
    },

    /** Lets them sign in again. Old devices and keys stay signed out. */
    async turnOnUser(actorUserId: string, targetUserId: string) {
      await requireRemovableUser(actorUserId, targetUserId);
      if (!(await (await resolveRepo()).turnOnUser(targetUserId, now()))) {
        throw new AuthError("ACCOUNT_DELETING");
      }
    },

    /** Starts removing a turned-off account; `email` must be theirs. */
    async deleteUser(actorUserId: string, targetUserId: string, email: string) {
      const user = await requireRemovableUser(actorUserId, targetUserId);
      if (user.deletingAt) throw new AuthError("ACCOUNT_DELETING");
      if (!user.disabledAt) throw new AuthError("TURN_OFF_FIRST");
      if (email.trim().toLowerCase() !== user.email.toLowerCase()) {
        throw new AuthError("DELETE_CONFIRM_MISMATCH");
      }
      if (!(await (await resolveRepo()).startDelete(targetUserId, now()))) {
        throw new AuthError("ACCOUNT_DELETING");
      }
    },

    /** Runs a stopped or stuck delete again. */
    async resumeDelete(
      actorUserId: string,
      targetUserId: string,
      { includeUnknown }: { includeUnknown: boolean },
    ) {
      await requireRemovableUser(actorUserId, targetUserId);
      if (
        !(await (
          await resolveRepo()
        ).resumeDelete(targetUserId, includeUnknown))
      ) {
        throw new AuthError("USER_NOT_FOUND");
      }
    },

    /** Stops a delete that waits on unknown files; the account stays off. */
    async keepAccount(actorUserId: string, targetUserId: string) {
      await requireRemovableUser(actorUserId, targetUserId);
      if (!(await (await resolveRepo()).keepAccount(targetUserId))) {
        throw new AuthError("DELETE_RUNNING");
      }
    },

    /** The browsers signed in to your own account. */
    async listOwnSessions(userId: string) {
      return (await resolveRepo()).listUserSessions(userId);
    },

    /** Signs one of your own other devices out, or all of them. */
    async revokeOwnSessions(
      userId: string,
      current: { id: string; deviceSessionId: string | null },
      sessionId?: string,
    ) {
      // An app window's own device counts as the current session.
      const currentIds = [current.id, current.deviceSessionId];
      if (sessionId && currentIds.includes(sessionId)) {
        throw new AuthError("CURRENT_SESSION_REVOKE_BLOCKED");
      }
      const activeRepo = await resolveRepo();
      const sessions = await activeRepo.listUserSessions(userId);
      const targets = sessions.filter((session) =>
        sessionId ? session.id === sessionId : !currentIds.includes(session.id),
      );
      for (const session of targets) {
        await activeRepo.revokeSessionById(session.id, now());
      }
    },
  };
};

export const authService = createAuthService();
