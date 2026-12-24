-- Passkeys: signing in with a fingerprint, a face or a screen lock.
CREATE TABLE "Passkey" (
  "id" TEXT PRIMARY KEY DEFAULT uuidv7()::text,
  "userId" TEXT NOT NULL REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  -- The device's own name for it.
  "credentialId" TEXT NOT NULL,
  "publicKey" TEXT NOT NULL,
  -- How often it was used, from devices that count. A lower number means a copy.
  "counter" BIGINT NOT NULL,
  "transports" TEXT[] NOT NULL,
  -- The address it was made at. It never works at another one.
  "host" TEXT NOT NULL,
  -- "Chrome on Windows".
  "name" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastUsedAt" TIMESTAMPTZ(3)
);

CREATE UNIQUE INDEX "Passkey_credentialId_key" ON "Passkey" ("credentialId");
CREATE INDEX "Passkey_userId_idx" ON "Passkey" ("userId");
