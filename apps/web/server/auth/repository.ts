import { refuseWhileRestoring } from "@staaash/db/restores";
import {
  type Database,
  type Db,
  getDb,
  type InferResult,
  type Insertable,
  type Selectable,
  sql,
  type Updateable,
} from "@staaash/db/client";

import { AUTO_TIME_ZONE } from "@staaash/config/time-zone";
import {
  enqueueAccountDelete,
  readAccountDeleteStop,
} from "@staaash/db/account-deletion";
import { holdStorageAdmission } from "@staaash/db/storage-mutations";
import { storageSqlState } from "@staaash/db/storage-transactions";

import { AuthError } from "@/server/auth/errors";
import type {
  SessionRecord,
  AuthUser,
  OidcIdentity,
  SessionMetadata,
  SetupState,
  StoredAuthSession,
  StoredAuthUser,
  UserPreferences,
} from "@/server/auth/types";

type CreateBootstrapParams = {
  instanceName: string;
  email: string;
  storageId: string;
  displayName?: string;
  passwordHash: string;
  authSecret: string;
  createdAt: Date;
};

export type CreateUserParams = {
  email: string;
  storageId: string;
  displayName?: string | null;
  passwordHash: string | null;
  isAdmin: boolean;
  storageLimitBytes: bigint | null;
  passwordChangeRequiredAt: Date | null;
  temporaryPasswordIssuedAt: Date | null;
  temporaryPasswordIssuedByUserId: string | null;
  oidc?: OidcLink;
};

type OidcLink = Pick<OidcIdentity, "issuer" | "subject">;

type UpdateUserParams = {
  userId: string;
  email?: string;
  displayName?: string | null;
  storageLimitBytes?: bigint | null;
  isAdmin?: boolean;
};

type CreateSessionParams = {
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  metadata?: SessionMetadata;
  now: Date;
};

type SetTemporaryPasswordParams = {
  userId: string;
  issuedByUserId: string;
  passwordHash: string;
  requirePasswordChange: boolean;
  deletePasskeys: boolean;
  now: Date;
};

type ChangeRequiredPasswordParams = {
  userId: string;
  currentSessionId: string;
  passwordHash: string;
  now: Date;
};

type SavePreferencesParams = {
  userId: string;
  theme?: string;
  timeZone?: string;
  showUpdateNotifications?: boolean;
  showFolderPreviews?: boolean;
  showPinsInSidebar?: boolean;
  showLockedInSidebar?: boolean;
  startPage?: string;
  defaultView?: string;
  clockFormat?: string;
  onboardingCompletedAt?: Date;
  displayName?: string | null;
  avatarUrl?: string | null;
};

export type AuthRepository = {
  getSetupState(): Promise<SetupState>;
  createBootstrap(params: CreateBootstrapParams): Promise<AuthUser>;
  createUser(params: CreateUserParams): Promise<AuthUser>;
  updateUser(params: UpdateUserParams): Promise<AuthUser | null>;
  findUserByEmail(email: string): Promise<StoredAuthUser | null>;
  findUserById(id: string): Promise<AuthUser | null>;
  findUserByOidc(link: OidcLink): Promise<AuthUser | null>;
  /** Null unlinks. Throws OIDC_ALREADY_LINKED when another account has it. */
  setOidcLink(userId: string, link: OidcLink | null): Promise<AuthUser>;
  listUsers(): Promise<AuthUser[]>;
  setTemporaryPassword(params: SetTemporaryPasswordParams): Promise<AuthUser>;
  changeRequiredPassword(
    params: ChangeRequiredPasswordParams,
  ): Promise<AuthUser | null>;
  createSession(params: CreateSessionParams): Promise<SessionRecord>;
  findSessionByTokenHash(tokenHash: string): Promise<StoredAuthSession | null>;
  listUserSessions(userId: string): Promise<SessionRecord[]>;
  revokeSessionById(id: string, revokedAt: Date): Promise<void>;
  revokeUserSessions(userId: string, revokedAt: Date): Promise<void>;
  /** Does nothing when another request saved it after `lastSeenAt` was read. */
  touchSessionLastSeen(
    id: string,
    lastSeenAt: Date | null,
    seenAt: Date,
    expiresAt?: Date,
  ): Promise<void>;
  savePreferences(params: SavePreferencesParams): Promise<UserPreferences>;
  /** Turns the account off and ends every session, key and invite. */
  turnOffUser(userId: string, now: Date): Promise<void>;
  /** False when the account is being deleted. */
  turnOnUser(userId: string, now: Date): Promise<boolean>;
  /** Marks a turned-off account for deletion and queues the job. */
  startDelete(userId: string, now: Date): Promise<boolean>;
  /** Clears a stopped delete and queues the job again. */
  resumeDelete(userId: string, includeUnknown: boolean): Promise<boolean>;
  /** Ends a delete that stopped on unknown files; the account stays off. */
  keepAccount(userId: string): Promise<boolean>;
};

type UserRow = Selectable<Database["User"]>;
type SessionRow = Selectable<Database["Session"]>;
type PreferenceRow = Selectable<Database["UserPreference"]>;

const PREFERENCES = [
  "theme",
  "timeZone",
  "showUpdateNotifications",
  "showFolderPreviews",
  "showPinsInSidebar",
  "showLockedInSidebar",
  "startPage",
  "defaultView",
  "clockFormat",
] as const;

const selectUsers = (db: Db) =>
  db
    .selectFrom("User")
    .leftJoin("UserPreference as saved", "saved.userId", "User.id")
    .selectAll("User")
    .select([
      "saved.userId as preferencesOf",
      "saved.theme",
      "saved.timeZone",
      "saved.showUpdateNotifications",
      "saved.showFolderPreviews",
      "saved.showPinsInSidebar",
      "saved.showLockedInSidebar",
      "saved.startPage",
      "saved.defaultView",
      "saved.clockFormat",
      "saved.onboardingCompletedAt",
    ]);

type UserWithPreferences = InferResult<ReturnType<typeof selectUsers>>[number];

const findUser = async (db: Db, id: string) => {
  const user = await selectUsers(db)
    .where("User.id", "=", id)
    .executeTakeFirst();
  return user ? readUser(user) : null;
};

/** Null when there is no such user. */
const updateUserRow = async (
  db: Db,
  userId: string,
  data: Updateable<Database["User"]>,
) => {
  await db
    .updateTable("User")
    .set({ updatedAt: new Date(), ...data })
    .where("id", "=", userId)
    .execute();
  return findUser(db, userId);
};

/**
 * A new password and every other session signed out, in one transaction,
 * so a stolen session can't outlive the password it was opened with.
 */
const replacePassword = (
  userId: string,
  now: Date,
  data: Updateable<Database["User"]>,
  {
    keepSessionId,
    deletePasskeys = false,
  }: { keepSessionId?: string; deletePasskeys?: boolean },
) =>
  getDb()
    .transaction()
    .execute(async (tx) => {
      const user = await updateUserRow(tx, userId, data);
      // Before the sessions: a passkey that is still there after it signed
      // someone in means that session is found below.
      if (deletePasskeys)
        await tx.deleteFrom("Passkey").where("userId", "=", userId).execute();
      let others = tx
        .updateTable("Session")
        .set({ revokedAt: now })
        .where("userId", "=", userId)
        .where("revokedAt", "is", null);
      if (keepSessionId) others = others.where("id", "!=", keepSessionId);
      await others.execute();
      return user;
    });

const toUserRole = (user: Pick<UserRow, "isOwner" | "isAdmin">) =>
  user.isOwner ? "owner" : user.isAdmin ? "admin" : "member";

const toPreferences = (row: PreferenceRow): UserPreferences => ({
  theme: row.theme,
  timeZone: row.timeZone,
  showUpdateNotifications: row.showUpdateNotifications,
  showFolderPreviews: row.showFolderPreviews,
  showPinsInSidebar: row.showPinsInSidebar,
  showLockedInSidebar: row.showLockedInSidebar,
  startPage: row.startPage,
  defaultView: row.defaultView,
  clockFormat: row.clockFormat,
  onboardingCompletedAt: row.onboardingCompletedAt,
});

const toAuthUser = (
  user: UserRow,
  preferences: UserPreferences | null = null,
): AuthUser => ({
  id: user.id,
  email: user.email,
  storageId: user.storageId,
  displayName: user.displayName,
  avatarUrl: user.avatarUrl,
  isOwner: user.isOwner,
  isAdmin: user.isAdmin,
  role: toUserRole(user),
  passwordChangeRequiredAt: user.passwordChangeRequiredAt,
  temporaryPasswordIssuedAt: user.temporaryPasswordIssuedAt,
  temporaryPasswordIssuedByUserId: user.temporaryPasswordIssuedByUserId,
  storageLimitBytes: user.storageLimitBytes,
  hasPassword: user.passwordHash !== null,
  oidcLinked: user.oidcSubject !== null,
  twoStepOn: user.twoStepSecret !== null,
  recoveryCodesLeft: user.recoveryCodeHashes.length,
  disabledAt: user.disabledAt,
  deletingAt: user.deletingAt,
  deleteStop: readAccountDeleteStop(user.deleteStopJson),
  preferences,
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
});

const readUser = (user: UserWithPreferences) =>
  toAuthUser(
    user,
    // The join leaves every one of them empty, or none.
    user.preferencesOf ? toPreferences(user as unknown as PreferenceRow) : null,
  );

const toAuthSession = (
  session: Omit<SessionRow, "userId" | "lockedResetUntil">,
  user: AuthUser,
): SessionRecord => ({
  id: session.id,
  expiresAt: session.expiresAt,
  userAgent: session.userAgent,
  ipAddress: session.ipAddress,
  lastSeenAt: session.lastSeenAt,
  deviceName: session.deviceName,
  deviceSessionId: session.deviceSessionId,
  key: session.keyUse
    ? {
        // An unknown use gets the narrower one.
        use: session.keyUse === "script" ? "script" : "ai",
        readOnly: session.keyReadOnly,
        folderId: session.keyFolderId,
        noEnd: session.keyNoEnd,
      }
    : null,
  lockedUntil: session.lockedUntil,
  viaOidc: session.viaOidc,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  user,
});

const uniqueConstraintOf = (error: unknown) =>
  storageSqlState(error) === "23505"
    ? ((error as { constraint?: string }).constraint ?? "")
    : null;

const mapUniqueError = (error: unknown) => {
  const constraint = uniqueConstraintOf(error);
  if (constraint === null) return null;
  // PostgreSQL names the index, such as User_storageId_key.
  if (constraint.includes("_storageId_"))
    return new AuthError("STORAGE_ID_COLLISION");
  if (constraint.includes("_oidcSubject_"))
    return new AuthError("OIDC_ALREADY_LINKED");
  return new AuthError("USER_ALREADY_EXISTS");
};

/**
 * An earlier attempt still finishing would swallow this one and never read
 * the owner's choice, so the owner tries again once it ends.
 */
const queueDeleteAttempt = async (
  tx: Db,
  userId: string,
  includeUnknown: boolean,
) => {
  const { created } = await enqueueAccountDelete({
    userId,
    includeUnknown,
    transaction: tx,
  });
  if (!created) throw new AuthError("DELETE_RUNNING");
};

/** Every account starts with its Files folder. */
const insertUser = async (tx: Db, values: Insertable<Database["User"]>) => {
  const user = await tx
    .insertInto("User")
    .values(values)
    .returningAll()
    .executeTakeFirstOrThrow();
  await tx
    .insertInto("Folder")
    .values({ ownerUserId: user.id, name: "Files", isFilesRoot: true })
    .execute();
  return toAuthUser(user);
};

const createAuthRepository = (): AuthRepository => {
  return {
    async getSetupState() {
      const [instance, owner] = await Promise.all([
        getDb()
          .selectFrom("Instance")
          .selectAll()
          .where("id", "=", "singleton")
          .executeTakeFirst(),
        getDb()
          .selectFrom("User")
          .select("id")
          .where("isOwner", "=", true)
          .limit(1)
          .executeTakeFirst(),
      ]);

      return {
        isBootstrapped: Boolean(instance || owner),
        instanceName: instance?.name ?? null,
      };
    },

    async createBootstrap(params) {
      try {
        return await getDb()
          .transaction()
          .execute(async (tx) => {
            await tx
              .insertInto("Instance")
              .values({
                id: "singleton",
                name: params.instanceName,
                authSecret: params.authSecret,
                setupCompletedAt: params.createdAt,
              })
              .execute();
            await refuseWhileRestoring(
              tx,
              () => new AuthError("SETUP_ALREADY_COMPLETED"),
            );

            return insertUser(tx, {
              email: params.email,
              storageId: params.storageId,
              displayName: params.displayName ?? null,
              passwordHash: params.passwordHash,
              isOwner: true,
              isAdmin: true,
            });
          });
      } catch (error) {
        if (uniqueConstraintOf(error) !== null) {
          throw new AuthError("SETUP_ALREADY_COMPLETED");
        }

        throw error;
      }
    },

    async createUser(params) {
      try {
        return await getDb()
          .transaction()
          .execute(async (tx) => {
            return insertUser(tx, {
              email: params.email,
              storageId: params.storageId,
              displayName: params.displayName ?? null,
              passwordHash: params.passwordHash,
              oidcIssuer: params.oidc?.issuer ?? null,
              oidcSubject: params.oidc?.subject ?? null,
              isAdmin: params.isAdmin,
              storageLimitBytes: params.storageLimitBytes,
              passwordChangeRequiredAt: params.passwordChangeRequiredAt,
              temporaryPasswordIssuedAt: params.temporaryPasswordIssuedAt,
              temporaryPasswordIssuedByUserId:
                params.temporaryPasswordIssuedByUserId,
            });
          });
      } catch (error) {
        const authError = mapUniqueError(error);
        if (authError) throw authError;
        throw error;
      }
    },

    async updateUser({ userId, displayName, ...data }) {
      try {
        return await updateUserRow(getDb(), userId, {
          ...data,
          displayName:
            displayName === undefined ? undefined : displayName || null,
        });
      } catch (error) {
        throw mapUniqueError(error) ?? error;
      }
    },

    async findUserByEmail(email) {
      const user = await selectUsers(getDb())
        .where("User.email", "=", email)
        .executeTakeFirst();

      return user
        ? { ...readUser(user), passwordHash: user.passwordHash }
        : null;
    },

    findUserById: (id) => findUser(getDb(), id),

    async findUserByOidc({ issuer, subject }) {
      const user = await selectUsers(getDb())
        .where("User.oidcIssuer", "=", issuer)
        .where("User.oidcSubject", "=", subject)
        .executeTakeFirst();

      return user ? readUser(user) : null;
    },

    async setOidcLink(userId, link) {
      try {
        return await getDb()
          .transaction()
          .execute(async (tx) => {
            let slot = tx
              .updateTable("User")
              .set({
                oidcIssuer: link?.issuer ?? null,
                oidcSubject: link?.subject ?? null,
              })
              .where("id", "=", userId);
            // A link only fills an empty slot, so a race never replaces one.
            if (link) slot = slot.where("oidcSubject", "is", null);
            const { numUpdatedRows } = await slot.executeTakeFirst();
            const user = await findUser(tx, userId);
            if (!user) throw new AuthError("USER_NOT_FOUND");
            if (!numUpdatedRows) throw new AuthError("OIDC_ALREADY_LINKED");
            // Any link change ends invites still out, so an old one cannot
            // reconnect the account after a Disconnect.
            await tx
              .updateTable("DeviceAuthCode")
              .set({ usedAt: new Date() })
              .where("userId", "=", userId)
              .where("kind", "=", "invite")
              .where("usedAt", "is", null)
              .execute();
            return user;
          });
      } catch (error) {
        throw mapUniqueError(error) ?? error;
      }
    },

    async listUsers() {
      const users = await selectUsers(getDb())
        .orderBy("User.isOwner", "desc")
        .orderBy("User.createdAt")
        .execute();

      return users.map(readUser);
    },

    async setTemporaryPassword(params) {
      const user = await replacePassword(
        params.userId,
        params.now,
        {
          passwordHash: params.passwordHash,
          passwordChangeRequiredAt: params.requirePasswordChange
            ? params.now
            : null,
          temporaryPasswordIssuedAt: params.now,
          temporaryPasswordIssuedByUserId: params.issuedByUserId,
        },
        { deletePasskeys: params.deletePasskeys },
      );
      if (!user) throw new AuthError("USER_NOT_FOUND");
      return user;
    },

    changeRequiredPassword: (params) =>
      replacePassword(
        params.userId,
        params.now,
        {
          passwordHash: params.passwordHash,
          passwordChangeRequiredAt: null,
          temporaryPasswordIssuedAt: null,
          temporaryPasswordIssuedByUserId: null,
          updatedAt: params.now,
        },
        { keepSessionId: params.currentSessionId },
      ),

    async createSession(params) {
      const session = await getDb()
        .insertInto("Session")
        .values({
          userId: params.userId,
          tokenHash: params.tokenHash,
          expiresAt: params.expiresAt,
          ...params.metadata,
          lastSeenAt: params.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const user = await findUser(getDb(), params.userId);
      if (!user) throw new AuthError("USER_NOT_FOUND");

      return toAuthSession(session, user);
    },

    async findSessionByTokenHash(tokenHash) {
      const row = await selectUsers(getDb())
        .innerJoin("Session as session", "session.userId", "User.id")
        .select([
          "session.id as sessionId",
          "session.createdAt as sessionCreatedAt",
          "session.updatedAt as sessionUpdatedAt",
          "session.tokenHash",
          "session.expiresAt",
          "session.revokedAt",
          "session.userAgent",
          "session.ipAddress",
          "session.lastSeenAt",
          "session.deviceName",
          "session.deviceSessionId",
          "session.keyUse",
          "session.keyReadOnly",
          "session.keyFolderId",
          "session.keyNoEnd",
          "session.lockedUntil",
          "session.viaOidc",
        ])
        .where("session.tokenHash", "=", tokenHash)
        .executeTakeFirst();
      if (!row) return null;

      // The plain id, createdAt and updatedAt are the user's.
      const session = {
        ...row,
        id: row.sessionId,
        createdAt: row.sessionCreatedAt,
        updatedAt: row.sessionUpdatedAt,
      };
      return {
        ...toAuthSession(session, readUser(row)),
        tokenHash: row.tokenHash,
        revokedAt: row.revokedAt,
      };
    },

    async listUserSessions(userId) {
      const user = await findUser(getDb(), userId);
      if (!user) return [];
      const sessions = await getDb()
        .selectFrom("Session")
        .selectAll()
        .where("userId", "=", userId)
        .where("revokedAt", "is", null)
        // An app window's session is part of its device, not a row of its own.
        .where("deviceSessionId", "is", null)
        .where("expiresAt", ">", new Date())
        .orderBy("lastSeenAt", "desc")
        .execute();

      return sessions.map((session) => toAuthSession(session, user));
    },

    async revokeSessionById(id, revokedAt) {
      // Signing a device out also closes its app window's session.
      await getDb()
        .updateTable("Session")
        .set({ revokedAt })
        .where((eb) =>
          eb.or([eb("id", "=", id), eb("deviceSessionId", "=", id)]),
        )
        .where("revokedAt", "is", null)
        .execute();
    },

    async revokeUserSessions(userId, revokedAt) {
      await getDb()
        .updateTable("Session")
        .set({ revokedAt })
        .where("userId", "=", userId)
        .where("revokedAt", "is", null)
        .execute();
    },

    async touchSessionLastSeen(id, lastSeenAt, seenAt, expiresAt) {
      await getDb()
        .updateTable("Session")
        .set({ lastSeenAt: seenAt, ...(expiresAt ? { expiresAt } : {}) })
        .where("id", "=", id)
        .where("lastSeenAt", "is not distinct from", lastSeenAt)
        .where("revokedAt", "is", null)
        .execute();
    },

    async turnOffUser(userId, now) {
      await getDb()
        .transaction()
        .execute(async (tx) => {
          await tx
            .updateTable("User")
            .set({ disabledAt: now })
            .where("id", "=", userId)
            .returning("id")
            .executeTakeFirstOrThrow();
          await tx
            .updateTable("Session")
            .set({ revokedAt: now })
            .where("userId", "=", userId)
            .where("revokedAt", "is", null)
            .execute();
          // An invite link still out would let them back in.
          await tx
            .updateTable("DeviceAuthCode")
            .set({ usedAt: now })
            .where("userId", "=", userId)
            .where("usedAt", "is", null)
            .execute();
        });
    },

    async turnOnUser(userId, now) {
      return getDb()
        .transaction()
        .execute(async (tx) => {
          const { numUpdatedRows: count } = await tx
            .updateTable("User")
            .set({ disabledAt: null })
            .where("id", "=", userId)
            .where("deletingAt", "is", null)
            .where("disabledAt", "is not", null)
            .executeTakeFirst();
          if (count === 0n) {
            // Already on: leave the sessions made since then alone.
            return (
              Number(
                (
                  await tx
                    .selectFrom("User")
                    .select((eb) => eb.fn.countAll().as("count"))
                    .where("id", "=", userId)
                    .where("deletingAt", "is", null)
                    .executeTakeFirstOrThrow()
                ).count,
              ) > 0
            );
          }
          // A sign-in that raced the turn-off may have left a session behind.
          await tx
            .updateTable("Session")
            .set({ revokedAt: now })
            .where("userId", "=", userId)
            .where("revokedAt", "is", null)
            .execute();
          return true;
        });
    },

    async startDelete(userId, now) {
      return getDb()
        .transaction()
        .execute(async (tx) => {
          await holdStorageAdmission(tx);
          const { numUpdatedRows: count } = await tx
            .updateTable("User")
            .set({ deletingAt: now, deleteStopJson: null })
            .where("id", "=", userId)
            .where("disabledAt", "is not", null)
            .where("deletingAt", "is", null)
            .executeTakeFirst();
          if (count > 0n) await queueDeleteAttempt(tx, userId, false);
          return count > 0n;
        });
    },

    async resumeDelete(userId, includeUnknown) {
      return getDb()
        .transaction()
        .execute(async (tx) => {
          const { numUpdatedRows: count } = await tx
            .updateTable("User")
            .set({ deleteStopJson: null })
            .where("id", "=", userId)
            .where("deletingAt", "is not", null)
            .executeTakeFirst();
          if (count > 0n) await queueDeleteAttempt(tx, userId, includeUnknown);
          return count > 0n;
        });
    },

    async keepAccount(userId) {
      // Only a stop on unknown files: nothing was deleted before it.
      const { numUpdatedRows } = await getDb()
        .updateTable("User")
        .set({ deletingAt: null, deleteStopJson: null })
        .where("id", "=", userId)
        .where("deletingAt", "is not", null)
        .where(sql<boolean>`"deleteStopJson"->>'reason' = 'unknown_files'`)
        .executeTakeFirst();
      return numUpdatedRows > 0n;
    },

    // One optional branch per saved preference.
    // fallow-ignore-next-line complexity
    async savePreferences(
      params: SavePreferencesParams,
    ): Promise<UserPreferences> {
      if (params.displayName !== undefined || params.avatarUrl !== undefined) {
        await getDb()
          .updateTable("User")
          .set({
            ...(params.displayName !== undefined
              ? { displayName: params.displayName || null }
              : {}),
            ...(params.avatarUrl !== undefined
              ? { avatarUrl: params.avatarUrl }
              : {}),
          })
          .where("id", "=", params.userId)
          .returning("id")
          .executeTakeFirstOrThrow();
      }

      // Only the ones a caller sends; the rest keep their stored value.
      const prefs = Object.fromEntries(
        PREFERENCES.filter((key) => params[key] !== undefined).map((key) => [
          key,
          params[key],
        ]),
      );
      const pref = await getDb()
        .insertInto("UserPreference")
        .values({
          userId: params.userId,
          // The column default is UTC; a new account follows its browser.
          timeZone: AUTO_TIME_ZONE,
          ...prefs,
          onboardingCompletedAt: params.onboardingCompletedAt ?? new Date(),
        })
        .onConflict((conflict) =>
          conflict.column("userId").doUpdateSet({
            ...prefs,
            ...(params.onboardingCompletedAt !== undefined
              ? { onboardingCompletedAt: params.onboardingCompletedAt }
              : {}),
          }),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      return toPreferences(pref);
    },
  };
};

export const authRepository = createAuthRepository();
