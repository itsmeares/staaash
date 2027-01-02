import { describe, expect, it } from "vite-plus/test";

import {
  applyClick,
  applyTap,
  boxFromPoints,
  boxesIntersect,
  emptySelection,
  getRenameSelectionEnd,
  moveSelection,
  pruneSelection,
  type SelectionState,
} from "@/components/file-list/list-model";
import { middleCut } from "@staaash/ui/components/middle-name";

const ids = ["a", "b", "c", "d", "e", "f"];
const plain = { toggle: false, range: false };
const state = (selected: string[], last: string | null): SelectionState => ({
  selected: new Set(selected),
  last,
});
const sorted = (s: SelectionState) => [...s.selected].sort();

describe("applyClick", () => {
  it("selects only the clicked item", () => {
    const next = applyClick(state(["a", "b"], "b"), "d", plain, ids);
    expect(sorted(next)).toEqual(["d"]);
    expect(next.last).toBe("d");
  });

  it("toggles with ctrl or cmd", () => {
    const added = applyClick(
      state(["a"], "a"),
      "c",
      { toggle: true, range: false },
      ids,
    );
    expect(sorted(added)).toEqual(["a", "c"]);
    const removed = applyClick(added, "a", { toggle: true, range: false }, ids);
    expect(sorted(removed)).toEqual(["c"]);
  });

  it("selects a range with shift in either direction and keeps the anchor", () => {
    const down = applyClick(
      state(["b"], "b"),
      "e",
      { toggle: false, range: true },
      ids,
    );
    expect(sorted(down)).toEqual(["b", "c", "d", "e"]);
    expect(down).toMatchObject({ last: "e", anchor: "b" });
    const up = applyClick(down, "a", { toggle: false, range: true }, ids);
    expect(sorted(up)).toEqual(["a", "b"]);
  });

  it("treats shift without an anchor as a plain click", () => {
    expect(
      sorted(
        applyClick(emptySelection, "c", { toggle: false, range: true }, ids),
      ),
    ).toEqual(["c"]);
  });
});

describe("applyTap", () => {
  it("adds and removes items", () => {
    const one = applyTap(state(["a"], "a"), "b");
    expect(sorted(one)).toEqual(["a", "b"]);
    expect(sorted(applyTap(one, "a"))).toEqual(["b"]);
  });
});

describe("moveSelection", () => {
  it("Home and End choose the first and last row before anything is selected", () => {
    expect(moveSelection(emptySelection, "Home", ids).last).toBe("a");
    expect(moveSelection(emptySelection, "End", ids).last).toBe("f");
  });

  it("starts at the first or last item", () => {
    expect(sorted(moveSelection(emptySelection, "ArrowDown", ids))).toEqual([
      "a",
    ]);
    expect(sorted(moveSelection(emptySelection, "ArrowUp", ids))).toEqual([
      "f",
    ]);
  });

  it("moves one row in a list and stops at the ends", () => {
    expect(sorted(moveSelection(state(["c"], "c"), "ArrowDown", ids))).toEqual([
      "d",
    ]);
    expect(sorted(moveSelection(state(["f"], "f"), "ArrowDown", ids))).toEqual([
      "f",
    ]);
    expect(moveSelection(state(["c"], "c"), "ArrowRight", ids).last).toBe("c");
  });

  it("jumps a row of columns in a grid", () => {
    expect(
      moveSelection(state(["b"], "b"), "ArrowDown", ids, { columns: 3 }).last,
    ).toBe("e");
    expect(
      moveSelection(state(["e"], "e"), "ArrowLeft", ids, { columns: 3 }).last,
    ).toBe("d");
  });

  it("extends the range with shift", () => {
    const next = moveSelection(state(["b"], "b"), "ArrowDown", ids, {
      extend: true,
    });
    expect(sorted(next)).toEqual(["b", "c"]);
    const back = moveSelection(next, "ArrowUp", ids, { extend: true });
    expect(sorted(back)).toEqual(["b"]);
    const above = moveSelection(back, "ArrowUp", ids, { extend: true });
    expect(sorted(above)).toEqual(["a", "b"]);
  });

  it("goes to the ends with Home and End", () => {
    expect(moveSelection(state(["c"], "c"), "Home", ids).last).toBe("a");
    expect(moveSelection(state(["c"], "c"), "End", ids).last).toBe("f");
  });
});

describe("pruneSelection", () => {
  it("drops items that left the list", () => {
    const next = pruneSelection(state(["a", "z"], "z"), ids);
    expect(sorted(next)).toEqual(["a"]);
    expect(next.last).toBeNull();
  });

  it("keeps where a shift range began when another item leaves", () => {
    const shift = { toggle: false, range: true };
    const range = applyClick(state(["b"], "b"), "e", shift, ids);
    const left = ids.filter((id) => id !== "d");
    const next = applyClick(pruneSelection(range, left), "f", shift, left);
    expect(sorted(next)).toEqual(["b", "c", "e", "f"]);
  });

  it("returns the same state when nothing changed", () => {
    const current = state(["a"], "a");
    expect(pruneSelection(current, ids)).toBe(current);
  });
});

describe("rubber band boxes", () => {
  it("normalizes drag direction and detects overlap", () => {
    const band = boxFromPoints({ x: 50, y: 50 }, { x: 10, y: 10 });
    expect(band).toEqual({ left: 10, top: 10, right: 50, bottom: 50 });
    expect(
      boxesIntersect(band, { left: 40, top: 40, right: 90, bottom: 90 }),
    ).toBe(true);
    expect(
      boxesIntersect(band, { left: 60, top: 0, right: 90, bottom: 90 }),
    ).toBe(false);
  });
});

describe("middleCut", () => {
  const within = (length: number) => (text: string) =>
    Array.from(text).length <= length;

  it("keeps a name that fits", () => {
    expect(middleCut("Lisbon 2026", within(11))).toBe("Lisbon 2026");
  });

  it("keeps the extension and the end that tells similar names apart", () => {
    expect(middleCut("Project status draft.pdf", within(16))).toBe(
      "Proje… draft.pdf",
    );
    expect(middleCut("Project status final.pdf", within(16))).toBe(
      "Proje… final.pdf",
    );
  });

  it("shows one cut, shortening the end only when space is tight", () => {
    expect(middleCut("holiday-photo-from-the-beach.jpeg", within(6))).toBe(
      "….jpeg",
    );
  });

  it("treats a long suffix after a dot as part of the name", () => {
    expect(middleCut("version.1.2.final-final-draft", within(14))).toBe(
      "version…-draft",
    );
  });

  it("never splits an emoji", () => {
    const cut = middleCut("Vacation 👨‍👩‍👧‍👦 abcdef.pdf", within(24));
    expect(cut).toBe("Vacation …abcdef.pdf");
  });
});

describe("getRenameSelectionEnd", () => {
  it("stops before the last extension of files", () => {
    expect(getRenameSelectionEnd("document.pdf", "file")).toBe(8);
    expect(getRenameSelectionEnd("archive.tar.gz", "file")).toBe(11);
    expect(getRenameSelectionEnd("README", "file")).toBe(6);
    expect(getRenameSelectionEnd(".env", "file")).toBe(4);
  });

  it("goes to the end of folder names", () => {
    expect(getRenameSelectionEnd("Projects", "folder")).toBe(8);
  });
});
