import { describe, expect, it } from "vite-plus/test";

import { normalizeSearchText, splitSearchWords } from "@/server/search";
import { matchedWords, startNearMatch } from "@/lib/matched-words";

describe("search normalization", () => {
  it("is case-insensitive", () => {
    expect(normalizeSearchText("Quarterly Report")).toBe("quarterly report");
  });

  it("is accent-insensitive", () => {
    expect(normalizeSearchText("Résumé")).toBe("resume");
  });
});

describe("splitSearchWords", () => {
  it("keeps quoted phrases apart from loose words", () => {
    expect(splitSearchWords('invoice "due friday" 2024 "open')).toEqual({
      words: "invoice   2024  open",
      phrases: ["due friday"],
    });
    expect(splitSearchWords('""').phrases).toEqual([]);
  });
});

describe("matchedWords", () => {
  it("marks words that start with each searched word, ignoring case and accents", () => {
    const text = "Çağrı paid the INVOICE; invoiced again. Kicağrı not.";
    expect(
      matchedWords(text, 'cagri "invoice" x').map(([start, end]) =>
        text.slice(start, end),
      ),
    ).toEqual(["Çağrı", "INVOICE", "invoice"]);
  });

  it("maps marks back through characters that fold to several", () => {
    const text = "ﬁle ﬁnal";
    expect(
      matchedWords(text, "final").map(([start, end]) => text.slice(start, end)),
    ).toEqual(["ﬁnal"]);
  });

  it("marks a Greek word whatever form its last sigma takes", () => {
    const text = "ΣΟΦΟΣ ήρθε";
    expect(
      matchedWords(text, "ΣΟΦΟΣ").map(([start, end]) => text.slice(start, end)),
    ).toEqual(["ΣΟΦΟΣ"]);
  });

  it("marks the right words after characters that take two UTF-16 units", () => {
    const text = "😀 Meet at the lighthouse";
    expect(
      matchedWords(text, "lighthouse").map(([start, end]) =>
        text.slice(start, end),
      ),
    ).toEqual(["lighthouse"]);
  });

  it("starts a long snippet three words before its first match", () => {
    expect(
      startNearMatch(
        "Pack the camera and a spare battery. Meet at the lighthouse.",
        "lighthouse",
      ),
    ).toBe("…Meet at the lighthouse.");
    expect(startNearMatch("Meet at the lighthouse.", "lighthouse")).toBe(
      "Meet at the lighthouse.",
    );
  });
});
