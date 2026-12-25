import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { createStack, destroyStack } from "./stack.mjs";
import { ensurePathWithinRepo, repoRoot } from "../repo-path.mjs";

await test("local cleanup refuses the checkout, its code and anything outside", () => {
  for (const target of [".", "apps", "apps/web/server", ".."]) {
    assert.throws(
      () => ensurePathWithinRepo(path.resolve(repoRoot, target)),
      /Refusing to delete/u,
      target,
    );
  }
  ensurePathWithinRepo(path.resolve(repoRoot, ".data/files"));
});

await test("cleanup removes the owned stack and files after earlier commands fail", async () => {
  const commands = await mkdtemp(path.join(os.tmpdir(), "staaash-cleanup-"));
  const previousPath = process.env.PATH;
  const state = await createStack("test-only-image");
  const log = path.join(commands, "commands.jsonl");
  await writeFile(
    path.join(commands, "docker"),
    `#!${process.execPath}\nimport {appendFileSync} from 'node:fs';
const args=process.argv.slice(2);
appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n');
if(args.includes('stop')) process.exit(9);
`,
    { mode: 0o700 },
  );
  process.env.PATH = commands + path.delimiter + previousPath;
  try {
    const available = await Promise.all(
      [state.webPort, state.databasePort].map(
        (port) =>
          new Promise((resolve, reject) => {
            const server = net.createServer();
            server.once("error", (error) =>
              error.code === "EADDRINUSE" ? resolve(false) : reject(error),
            );
            server.listen(port, "127.0.0.1", () =>
              server.close((error) => (error ? reject(error) : resolve(true))),
            );
          }),
      ),
    );
    await assert.rejects(destroyStack(state), (error) => {
      assert(error instanceof AggregateError);
      assert.equal(error.errors.length, 1);
      return true;
    });
    await assert.rejects(stat(state.root), { code: "ENOENT" });
    assert.deepEqual(
      available,
      [false, false],
      "Pending stacks reserve their ports.",
    );
    const calls = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert(
      calls.some((args) => args.includes("down") && args.includes("--volumes")),
    );
    assert(calls.every((args) => args.includes(state.project)));
  } finally {
    process.env.PATH = previousPath;
    await rm(state.root, { recursive: true, force: true });
    await rm(commands, { recursive: true, force: true });
  }
});
