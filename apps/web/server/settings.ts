import { randomBytes } from "node:crypto";

import { getDb } from "@staaash/db/client";

// Pre-warm from env var if set (test environments set AUTH_SECRET directly)
const secretFromEnv = () => process.env.AUTH_SECRET?.trim() || null;
let _authSecret = secretFromEnv();

/** Reads it again on the next use, after a restore replaced the database. */
export const forgetAuthSecret = () => {
  _authSecret = secretFromEnv();
};

export const getAuthSecret = async (): Promise<string> => {
  if (_authSecret) return _authSecret;

  const db = getDb();
  const instance = await db
    .selectFrom("Instance")
    .selectAll()
    .where("id", "=", "singleton")
    .executeTakeFirst();

  if (instance?.authSecret) {
    _authSecret = instance.authSecret;
    return _authSecret;
  }

  const secret = randomBytes(32).toString("hex");

  if (instance) {
    await db
      .updateTable("Instance")
      .set({ authSecret: secret })
      .where("id", "=", "singleton")
      .returning("id")
      .executeTakeFirstOrThrow();
  }

  _authSecret = secret;
  return _authSecret;
};

export const getAuthSecretSync = (): string => {
  if (!_authSecret) {
    throw new Error(
      "Auth secret not initialized. Ensure getAuthSecret() is awaited before sync crypto operations.",
    );
  }
  return _authSecret;
};

const findSystemSettings = async () => {
  const settings = await getDb()
    .selectFrom("SystemSettings")
    .selectAll()
    .where("id", "=", "singleton")
    .executeTakeFirst();
  return settings && { ...settings, ocrLanguages: settings.ocrLanguages ?? [] };
};

export const getSystemSettings = async () => {
  const existing = await findSystemSettings();
  if (existing) return existing;
  await getDb()
    .insertInto("SystemSettings")
    .values({ id: "singleton" })
    // Another request may have just made them.
    .onConflict((conflict) => conflict.column("id").doNothing())
    .execute();
  return (await findSystemSettings())!;
};
