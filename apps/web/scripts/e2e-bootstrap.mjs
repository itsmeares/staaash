import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash, randomBytes, scryptSync } from "node:crypto";

import pg from "pg";

const stateFilePath = process.env.STAAASH_E2E_STATE_FILE;

// Tests that run at the same time each sign in as their own owner and
// member, so one test's changes never show up live in another test's lists.
const workers = Number(process.env.STAAASH_E2E_WORKERS ?? 1);
assert(Number.isInteger(workers) && workers > 0);
const perWorker = (kind, fields) =>
  Array.from({ length: workers }, (_, n) => ({
    id: n ? `e2e-${kind}-${n + 1}` : `e2e-${kind}`,
    email: n ? `${kind}-e2e-${n + 1}@staaash.test` : `${kind}-e2e@staaash.test`,
    ...fields,
  }));
const owners = perWorker("owner", {
  displayName: "E2E Owner",
  password: "staaash-owner-pass",
  isOwner: true,
  onboarded: true,
});
const members = perWorker("member", {
  displayName: "E2E Member",
  password: "staaash-member-pass",
  isOwner: false,
  onboarded: true,
});
const onboarding = {
  id: "e2e-onboarding",
  email: "onboarding-e2e@staaash.test",
  displayName: "E2E Onboarding",
  password: "staaash-onboarding-pass",
  isOwner: true,
  onboarded: false,
};
const users = [...owners, ...members, onboarding];
const account = ({ email, password }) => ({ identifier: email, password });
const SHARE_FILE_ID = "e2e-share-file";
const SHARE_LINK_ID = "e2e-share-link";
const SHARE_FILE_NAME = "shared-preview.png";
const SHARE_IMAGE_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwaDjwHwAFBAKAPJ4DgAAAAABJRU5ErkJggg==",
  "base64",
);

const { Client } = pg;

const hashPassword = (password) => {
  const salt = randomBytes(16).toString("base64url");
  const derivedKey = scryptSync(password, salt, 64);
  return `s1:${salt}:${derivedKey.toString("base64url")}`;
};

const hashOpaqueToken = (secret, token) =>
  createHash("sha256")
    .update(secret)
    .update(":")
    .update(token)
    .digest("base64url");

const buildShareToken = (secret, tokenLookupKey) => {
  const signature = createHash("sha256")
    .update(secret)
    .update(":share-token:")
    .update(tokenLookupKey)
    .digest("base64url");

  return `${tokenLookupKey}.${signature}`;
};

const requireIsolatedStorage = async (env) => {
  const filesRoot = env.FILES_ROOT;
  assert(filesRoot, "Run E2E preparation through scripts/ci/stack.mjs.");
  assert(path.isAbsolute(filesRoot));
  assert(stateFilePath);
  assert.equal(path.dirname(stateFilePath), path.dirname(filesRoot));
  assert.match(
    new URL(env.DATABASE_URL).pathname.slice(1),
    /^staaash_test_[a-f0-9]{32}$/,
  );
  assert.match(env.STAAASH_E2E_PROJECT ?? "", /^staaash-test-[a-f0-9]{12}$/);
  assert.equal(
    await readFile(
      path.join(path.dirname(filesRoot), ".staaash-test-root"),
      "utf8",
    ),
    env.STAAASH_E2E_PROJECT,
  );
  return filesRoot;
};

const seedE2EData = async ({ filesRoot, authSecret, databaseUrl }) => {
  const client = new Client({
    connectionString: databaseUrl,
  });

  try {
    await client.connect();
  } catch (error) {
    throw new Error(
      `E2E bootstrap could not connect to PostgreSQL. Start database and retry. ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    // The upgrade test also runs this on the last release, where the folder
    // date is still called updatedAt.
    const {
      rows: [folderDate],
    } = await client.query(
      `SELECT "column_name" AS "column" FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'Folder'
         AND column_name IN ('modifiedAt', 'updatedAt')`,
    );
    await client.query(
      `INSERT INTO "Instance" ("id", "name", "setupCompletedAt", "createdAt", "updatedAt")
       VALUES ($1, $2, NOW(), NOW(), NOW())`,
      ["singleton", "Staaash E2E"],
    );

    for (const user of users) {
      await client.query(
        `INSERT INTO "User" ("id", "email", "storageId", "displayName", "passwordHash", "isOwner", "isAdmin", "createdAt", "updatedAt")
         VALUES ($1, $2, $1, $3, $4, $5, $5, NOW(), NOW())`,
        [
          user.id,
          user.email,
          user.displayName,
          hashPassword(user.password),
          user.isOwner,
        ],
      );
      await client.query(
        `INSERT INTO "UserPreference" ("id", "userId", "timeZone", "onboardingCompletedAt", "createdAt", "updatedAt")
         VALUES ($1, $2, 'UTC', $3, NOW(), NOW())`,
        [`${user.id}-preferences`, user.id, user.onboarded ? new Date() : null],
      );
      await client.query(
        `INSERT INTO "Folder" ("id", "ownerUserId", "parentId", "name", "isFilesRoot", "deletedAt", "createdAt", "${folderDate.column}")
         VALUES ($1, $2, NULL, 'Files', TRUE, NULL, NOW(), NOW())`,
        [`${user.id}-root`, user.id],
      );
    }

    // Every owner starts with the same sample image and a link sharing it.
    // Tests that open a link anonymously use the first owner's.
    const shareUrls = [];
    for (const [n, owner] of owners.entries()) {
      const suffix = n ? `-${n + 1}` : "";
      const storageKey = `files/${owner.id}/${SHARE_FILE_NAME}`;
      const absolutePath = path.join(filesRoot, ...storageKey.split("/"));
      await mkdir(path.dirname(absolutePath), { recursive: true });
      await writeFile(absolutePath, SHARE_IMAGE_BYTES);
      await client.query(
        `INSERT INTO "File" ("id", "ownerUserId", "folderId", "originalName", "storageKey", "mimeType", "sizeBytes", "contentChecksum", "deletedAt", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL, NOW(), NOW())`,
        [
          `${SHARE_FILE_ID}${suffix}`,
          owner.id,
          `${owner.id}-root`,
          SHARE_FILE_NAME,
          storageKey,
          "image/png",
          SHARE_IMAGE_BYTES.length,
        ],
      );

      const tokenLookupKey = randomBytes(24).toString("base64url");
      const shareToken = buildShareToken(authSecret, tokenLookupKey);
      await client.query(
        `INSERT INTO "ShareLink" ("id", "createdByUserId", "targetType", "fileId", "folderId", "tokenLookupKey", "tokenHash", "passwordHash", "downloadDisabled", "expiresAt", "revokedAt", "createdAt", "updatedAt")
         VALUES ($1, $2, $3::"ShareTargetType", $4, NULL, $5, $6, NULL, TRUE, $7, NULL, NOW(), NOW())`,
        [
          `${SHARE_LINK_ID}${suffix}`,
          owner.id,
          "file",
          `${SHARE_FILE_ID}${suffix}`,
          tokenLookupKey,
          hashOpaqueToken(authSecret, shareToken),
          new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        ],
      );
      shareUrls.push(`/s/${encodeURIComponent(shareToken)}`);
    }

    await mkdir(path.dirname(stateFilePath), { recursive: true });
    await writeFile(
      stateFilePath,
      JSON.stringify(
        {
          owners: owners.map(account),
          members: members.map(account),
          onboarding: account(onboarding),
          shareUrl: shareUrls[0],
        },
        null,
        2,
      ),
      "utf8",
    );
  } finally {
    await client.end();
  }
};

const main = async () => {
  const env = process.env;
  const authSecret = env.AUTH_SECRET;

  if (!authSecret) {
    throw new Error("AUTH_SECRET is required for E2E bootstrap.");
  }

  if (!env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required for E2E bootstrap.");
  }

  const filesRoot = await requireIsolatedStorage(env);
  await seedE2EData({
    filesRoot,
    authSecret,
    databaseUrl: env.DATABASE_URL,
  });

  console.log(`E2E bootstrap complete. State written to ${stateFilePath}`);
};

await main();
