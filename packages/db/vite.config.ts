import { sourceCoverage } from "../../test-coverage";
import { defineConfig } from "vite-plus";

import { shippedMigrationsDefine as define } from "./shipped-migrations";

export default defineConfig({
  define,
  test: { coverage: sourceCoverage(["src/**/*.ts"]) },
  run: {
    tasks: {
      test: {
        command: "vp test run --passWithNoTests",
        dependsOn: [{ task: "build", from: "dependencies" }],
        cache: false,
      },
    },
  },
  pack: {
    entry: {
      "active-names": "src/active-names.ts",
      client: "src/client.ts",
      "fake-pool": "src/fake-pool.ts",
      "database-url": "src/database-url.ts",
      jobs: "src/jobs.ts",
      backups: "src/backups.ts",
      restores: "src/restores.ts",
      "files-folder": "src/files-folder.ts",
      health: "src/health.ts",
      migrate: "src/migrate.ts",
      instance: "src/instance.ts",
      admin: "src/admin.ts",
      reconciliation: "src/reconciliation.ts",
      "file-change-plan": "src/file-change-plan.ts",
      "folder-change-plan": "src/folder-change-plan.ts",
      "folder-tree-change": "src/folder-tree-change.ts",
      "folder-tree": "src/folder-tree.ts",
      "media-derivatives": "src/media-derivatives.ts",
      "file-versions": "src/file-versions.ts",
      "trash-purge": "src/trash-purge.ts",
      "archive-selection": "src/archive-selection.ts",
      "zip-archives": "src/zip-archives.ts",
      "file-text": "src/file-text.ts",
      notifications: "src/notifications.ts",
      "account-deletion": "src/account-deletion.ts",
      "upload-sessions": "src/upload-sessions.ts",
      "storage-transactions": "src/storage-transactions.ts",
      "storage-changes": "src/storage-changes.ts",
      "storage-mutations": "src/storage-mutations.ts",
      "storage-review": "src/storage-review.ts",
      "storage-mutation-executor": "src/storage-mutation-executor.ts",
    },
    format: ["esm"],
    platform: "node",
    define,
    outDir: "dist",
    dts: true,
    fixedExtension: false,
    clean: true,
    target: false,
  },
});
