// Umami runs on stats.staaash.org. The website ID is public: it ships in
// every page.
const host = "https://stats.staaash.org";
const attrs = {
  defer: true,
  "data-website-id": "0c1d81dc-326f-4c8e-816a-a787d8fa4984",
  "data-domains": "staaash.org",
};

/** Starlight head entries that load Umami and its heatmap recorder. */
export const umamiHead = [
  { tag: "script", attrs: { src: `${host}/script.js`, ...attrs } },
  { tag: "script", attrs: { src: `${host}/recorder.js`, ...attrs } },
];
