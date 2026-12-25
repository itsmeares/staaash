import path from "node:path";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { ensurePathWithinRepo, repoRoot } from "./repo-path.mjs";

// The dev server and the migrations read this file too.
const envFile = path.join(repoRoot, ".env.local");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const toAbsoluteRepoPath = (candidatePath) =>
  path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(repoRoot, candidatePath);

const configuredFilesRoot = process.env.UPLOAD_LOCATION
  ? toAbsoluteRepoPath(process.env.UPLOAD_LOCATION)
  : null;

const resetTargets = new Set(
  [
    configuredFilesRoot,
    path.resolve(repoRoot, ".data/files"),
    path.resolve(repoRoot, "apps/web/.data/files"),
    path.resolve(repoRoot, "apps/worker/.data/files"),
  ].filter(Boolean),
);

for (const targetPath of resetTargets) {
  ensurePathWithinRepo(targetPath);

  if (!existsSync(targetPath)) {
    continue;
  }

  await rm(targetPath, { recursive: true, force: true });
  console.log(`Deleted ${path.relative(repoRoot, targetPath)}`);
}

execFileSync("pnpm", ["db:migrate", "--reset"], {
  cwd: repoRoot,
  stdio: "inherit",
  // On Windows pnpm is a script that only a shell can start.
  shell: process.platform === "win32",
});

console.log("Local data reset complete.");
