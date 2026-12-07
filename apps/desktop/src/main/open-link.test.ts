import { describe, expect, it } from "vite-plus/test";

import { accountFolderName, parseOpenLink, runsCode } from "./open-link";

describe("open links", () => {
  it("reads the server and ticket", () => {
    expect(
      parseOpenLink(
        "staaash://open?server=https%3A%2F%2Fdrive.example.com%2Fx&ticket=abc",
      ),
    ).toEqual({ server: "https://drive.example.com", ticket: "abc" });
  });

  it("refuses other links", () => {
    expect(
      parseOpenLink("staaash://other?server=https://a&ticket=b"),
    ).toBeNull();
    expect(
      parseOpenLink("staaash://open?server=file:///etc&ticket=b"),
    ).toBeNull();
    expect(parseOpenLink("staaash://open?server=https://a")).toBeNull();
    expect(parseOpenLink("https://open?server=https://a&ticket=b")).toBeNull();
  });
});

it("knows program and script types in any letter case", () => {
  for (const name of [
    "setup.EXE",
    "run.sh",
    "macro.xll",
    "x.settingcontent-ms",
  ])
    expect(runsCode(name)).toBe(true);
  for (const name of ["report.docx", "notes", "photo.jpeg"])
    expect(runsCode(name)).toBe(false);
});

it("names an account's folder so Windows can hold it", () => {
  expect(accountFolderName("me@example.com", "https://drive.example.com")).toBe(
    "me@example.com (drive.example.com)",
  );
  expect(accountFolderName('a"b|c@x', "http://nas.local:8443")).toBe(
    "a_b_c@x (nas.local_8443, http)",
  );
});
