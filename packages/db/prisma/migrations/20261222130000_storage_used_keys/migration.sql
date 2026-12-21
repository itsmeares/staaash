-- Finished storage changes are deleted after 30 days. The hashed key of each
-- one stays here, so a late repeat of the same request is still refused.
CREATE TABLE "StorageUsedKey" (
  "key" UUID NOT NULL,
  CONSTRAINT "StorageUsedKey_pkey" PRIMARY KEY ("key")
);
