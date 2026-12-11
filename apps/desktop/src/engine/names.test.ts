import { expect, it } from "vite-plus/test";

import { serverNameReason } from "./names";

it("names what the server would refuse or change", () => {
  expect(serverNameReason(" notes.txt", false)).toBe(
    "Server doesn't allow a space at the start or end",
  );
  expect(serverNameReason('say "hi".txt', true)).toBe(
    `Server doesn't allow '"'`,
  );
  expect(serverNameReason("notes.", true)).toBe(
    "Server doesn't allow a dot at the end",
  );
  expect(serverNameReason(".staaash-locked", false)).toBe(
    "Server reserves this name",
  );
});

it("lets a server that keeps any name take what Windows refuses", () => {
  for (const name of ["a:b.txt", "aux.js", "notes.", 'say "hi".txt']) {
    expect(serverNameReason(name, false)).toBeNull();
  }
});
