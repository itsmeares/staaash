export const normalizeSearchText = (value: string) =>
  value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();

/** A search's loose words and its "quoted phrases", which match in order. */
export const splitSearchWords = (text: string) => ({
  words: text.replace(/"[^"]*"/g, " ").replaceAll('"', " "),
  phrases: [...text.matchAll(/"([^"]*)"/g)]
    .map(([, phrase = ""]) => phrase.trim())
    .filter(Boolean),
});
